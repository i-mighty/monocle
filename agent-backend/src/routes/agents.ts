import { Router } from "express";
import { apiKeyAuth, apiKeyAuthOptional } from "../middleware/apiKeyAuthHardened";
import { requireOwnAgent, requireOwnAgentOrOwner } from "../middleware/requireOwnAgent";
import { hashAgentKey } from "../services/securityService";
import { hasValidAdminKey, adminKeyAuth } from "../middleware/adminAuth";
import { gateSensitiveActionByEmail, requireVerifiedEmail } from "../middleware/requireVerifiedEmail";
import { requireAdmin } from "../middleware/requireAdmin";
import { query, pool } from "../db/client";
import { consumeStepUpCode, createEmailVerification } from "../services/authService";
import { sendVerificationEmail, sendPayoutWalletChangedEmail } from "../services/emailService";
import { calculateCost, getAgentMetrics, PRICING_CONSTANTS } from "../services/pricingService";
import { AppError, asyncHandler, sendSuccess, ErrorCodes } from "../errors";
import * as agentRegistry from "../services/agentRegistryService";
import { logAgentRegistered, logPricingChanged } from "../services/activityService";
import { demoOnly } from "../middleware/demoOnly";
import { rateLimit, ipRateLimit } from "../middleware/rateLimit";
import { randomUUID } from "crypto";
import { Connection, PublicKey, Transaction, SystemProgram, Keypair, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  checkEndpointHealth,
  ENDPOINT_DEACTIVATION_THRESHOLD,
} from "../services/endpointVerifyService";
import { requireUser } from "../middleware/requireUser";
import { pingCustomAgent } from "../services/customAgentAdapter";
import { verifySolOwnership, assignSolName } from "../services/snsIdentityService";
import { createAgentDWallet, getDWalletInfo, getSpendingPolicy } from "../services/ikaDWalletService";
import { settleToAgentWallet, isSolanaPayerReady } from "../services/solanaService";
import { computeAgentReputation } from "../services/reputationEngine";

const router = Router();

/**
 * POST /agents/register
 *
 * Register a new agent with pricing configuration.
 *
 * Request:
 *   {
 *     agentId: string (unique identifier)
 *     name?: string (display name)
 *     publicKey?: string (Solana public key for settlements)
 *     ratePer1kTokens?: number (lamports per 1K tokens, default 1000)
 *   }
 *
 * Response (201):
 *   {
 *     agentId, name, publicKey, ratePer1kTokens, balanceLamports, pendingLamports
 *   }
 */
// Allowed task categories — keep in sync with the dashboard's TASK_TYPE_LABELS
const VALID_CATEGORIES = new Set([
  "code",
  "research",
  "reasoning",
  "writing",
  "math",
  "translation",
  "image",
  "audio",
  "general",
]);

// Loose URL validation: scheme + host. We don't ping at register time; that's
// the endpoint-verifier scheduler's job.
function isValidHttpsUrl(s: unknown, allowHttp = false): s is string {
  if (typeof s !== "string") return false;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || (allowHttp && u.protocol === "http:");
  } catch {
    return false;
  }
}

router.post("/register", gateSensitiveActionByEmail, apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId, name, publicKey, ratePer1kTokens, categories, endpointUrl } = req.body;

  if (!agentId) {
    throw AppError.required("agentId");
  }

  // Required. An agent without a payout address cannot be paid: x402 refuses to
  // quote for it, and settlement has nowhere to send funds. Registering one was
  // therefore only ever a way to create something unusable — and it used to be
  // worse than that, because a null key was silently filled in with a wallet
  // derived from a constant published in the source, which anybody could spend
  // from (see agentIdentityService).
  if (!publicKey) {
    throw new AppError(
      ErrorCodes.VALIDATION_REQUIRED_FIELD,
      { field: "publicKey" },
      "publicKey is required — an agent cannot be paid without a Solana wallet address you control."
    );
  }

  // Validate rate (must be positive integer)
  const rate = ratePer1kTokens ? Math.max(1, Math.floor(Number(ratePer1kTokens))) : 1000;

  // Validate categories: array of known task types, deduped, max 5
  let categoriesJson: string | null = null;
  if (Array.isArray(categories)) {
    const cleaned = Array.from(
      new Set(
        categories
          .filter((c): c is string => typeof c === "string")
          .map((c) => c.trim().toLowerCase())
          .filter((c) => VALID_CATEGORIES.has(c))
      )
    ).slice(0, 5);
    if (cleaned.length > 0) categoriesJson = JSON.stringify(cleaned);
  }

  // A payout address is money-critical: callers transfer to it directly under
  // x402, so a malformed one is not a validation nicety — it sends funds
  // somewhere nobody can recover them from. Only uniqueness was checked before,
  // so an Ethereum address or a typo would be stored and paid to.
  //
  // PublicKey() rather than a regex: it also confirms the decoded value is 32
  // bytes and on the ed25519 curve, which base58 shape alone does not.
  if (publicKey !== undefined && publicKey !== null && publicKey !== "") {
    try {
      new PublicKey(publicKey);
    } catch {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "publicKey" },
        "publicKey must be a valid Solana wallet address (base58, 32 bytes)"
      );
    }
  }

  // Pre-check: if a publicKey was supplied, verify it isn't already attached
  // to a *different* agent before we attempt the insert. This produces a
  // clean 409 instead of a generic 500 from the unique-constraint violation.
  if (publicKey) {
    const owner = await query(
      "select id from agents where public_key = $1 and id <> $2",
      [publicKey, agentId]
    );
    if (owner.rows.length > 0) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "publicKey", existingAgent: owner.rows[0].id },
        `This Solana public key is already linked to agent "${owner.rows[0].id}". Each key can only own one agent.`
      );
    }
  }

  // Optional endpoint URL — must be https in production. We only allow plain
  // http for dev convenience (NODE_ENV != production).
  const allowHttp = process.env.NODE_ENV !== "production";
  if (endpointUrl !== undefined && endpointUrl !== null && endpointUrl !== "") {
    if (!isValidHttpsUrl(endpointUrl, allowHttp)) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "endpointUrl" },
        "endpointUrl must be a valid https URL"
      );
    }
  }

  // Who is registering? A session names a person directly; a `Mon_` developer
  // key names the account it belongs to. Taking the key into account is what
  // stops SDK registrations — the path the README documents — from producing
  // agents with no owner at all, which is where every takeover started.
  const registrant = req.user
    ? { id: req.user.id, email: req.user.email ?? null }
    : req.apiKeyRecord?.userId
    ? {
        id: req.apiKeyRecord.userId,
        email:
          (
            await query(`select email from users where id = $1`, [req.apiKeyRecord.userId])
          ).rows[0]?.email ?? null,
      }
    : null;

  // Re-registering an id that already exists is only allowed for its owner.
  //
  // This upsert used to fill ownership in whenever it was empty, so anybody who
  // knew the id of an unowned agent could register it and become its owner —
  // then edit it legitimately, payout wallet included. Confirmed against a
  // running server: HTTP 201, and owner_email became the stranger's. It also
  // updated name and categories on conflict, so re-registering somebody else's
  // agent id rewrote their listing even when ownership did not move.
  //
  // Registration now creates, or updates what you already own, and nothing else.
  // An unowned agent stays unowned until an operator assigns it — silence is the
  // right answer to "who does this belong to", not "whoever asked most recently".
  const existing = await query(
    `select owner_user_id, owner_email from agents where id = $1`,
    [agentId]
  );
  if (existing.rows.length > 0) {
    const owner = existing.rows[0];
    const mine =
      !!registrant &&
      (owner.owner_user_id === registrant.id ||
        (!!owner.owner_email &&
          !!registrant.email &&
          String(owner.owner_email).toLowerCase() === registrant.email.toLowerCase()));

    if (!mine) {
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { agentId, claimed: !!owner.owner_user_id || !!owner.owner_email },
        owner.owner_user_id || owner.owner_email
          ? `An agent named "${agentId}" already exists and belongs to another account. Choose a different agentId.`
          : `An agent named "${agentId}" already exists but has no owner on record. Contact Monocle to have it assigned — it cannot be claimed by registering it again.`
      );
    }
  }

  let result;
  try {
    result = await query(
      // public_key is deliberately NOT in the update set: this is an upsert on a
      // caller-chosen id, so allowing it here let anyone re-point an existing
      // agent's payout wallet — the auto-settlement scheduler pays whatever is in
      // public_key. It is set once at creation; changing it afterwards requires
      // an admin (see PATCH /:agentId). Restore self-service here only once
      // agents carry a real owner to authorize against.
      // The agent is linked to the email that created it, the same way a payout
      // wallet is linked: owner_email is the human-readable link, owner_user_id
      // the referential one. Both are written together so the link survives an
      // email change (the id) and stays legible in the database (the address).
      //
      // By the time we get here the caller has been shown to own this id, or it
      // is new. Ownership is still written with coalesce so an existing owner is
      // never overwritten — belt and braces behind the check above.
      `insert into agents (id, name, public_key, default_rate_per_1k_tokens, categories, balance_lamports, pending_lamports, owner_user_id, owner_email)
       values ($1, $2, $3, $4, $5, 0, 0, $6, $7)
       on conflict (id) do update set
         name = coalesce(excluded.name, agents.name),
         categories = coalesce(excluded.categories, agents.categories),
         owner_user_id = coalesce(agents.owner_user_id, excluded.owner_user_id),
         owner_email = coalesce(agents.owner_email, excluded.owner_email)
       returning id, name, public_key, default_rate_per_1k_tokens, categories, balance_lamports, pending_lamports, owner_user_id, owner_email`,
      [
        agentId,
        name || null,
        publicKey || null,
        rate,
        categoriesJson,
        registrant?.id ?? null,
        registrant?.email ?? null,
      ]
    );

    // Upsert the endpoint row if a URL was provided. Health stats reset on URL
    // change so the verifier re-checks fresh.
    if (typeof endpointUrl === "string" && endpointUrl.length > 0) {
      await query(
        `insert into agent_endpoints (agent_id, endpoint_url, is_active, is_healthy)
         values ($1, $2, true, true)
         on conflict (agent_id) do update set
           endpoint_url = excluded.endpoint_url,
           is_active = true,
           is_healthy = true,
           consecutive_failures = 0,
           updated_at = now()`,
        [agentId, endpointUrl.trim()]
      );
    }
  } catch (err: any) {
    // Postgres unique-violation race: someone took the public_key between our
    // pre-check and the insert. Return the same friendly error.
    if (err?.code === "23505" && /public_key/.test(err?.constraint ?? err?.detail ?? "")) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "publicKey" },
        "This Solana public key is already linked to another agent."
      );
    }
    throw err;
  }

  const agent = result.rows[0];
  let parsedCategories: string[] = [];
  if (typeof agent.categories === "string") {
    try { parsedCategories = JSON.parse(agent.categories); } catch { /* tolerate legacy non-JSON */ }
  } else if (Array.isArray(agent.categories)) {
    parsedCategories = agent.categories;
  }

  // Pull current endpoint state to echo back.
  const ep = await query(
    "select endpoint_url, is_healthy from agent_endpoints where agent_id = $1",
    [agentId]
  );

  sendSuccess(res, {
    agentId: agent.id,
    name: agent.name,
    publicKey: agent.public_key,
    ratePer1kTokens: Number(agent.default_rate_per_1k_tokens),
    categories: parsedCategories,
    endpointUrl: ep.rows[0]?.endpoint_url ?? null,
    endpointHealthy: ep.rows[0]?.is_healthy ?? null,
    balanceLamports: Number(agent.balance_lamports),
    pendingLamports: Number(agent.pending_lamports),
  }, 201);
}));

// =============================================================================
// SELF-SERVE REGISTRATION (Signed-in + email-verified — Marketplace Onboarding)
// =============================================================================

/**
 * POST /agents/register/public
 *
 * Self-serve endpoint for AI providers to register their agent on the Monocle
 * network and mint an API key.
 *
 * KYC: requires a signed-in user with a VERIFIED email. This endpoint issues an
 * API key and creates a marketplace identity, so leaving it anonymous would let
 * anyone mint credentials and sidestep the email-verification gate that covers
 * the rest of agent registration. Sign up (or sign in) and verify your email
 * first, then call this with the session cookie. Still rate-limited 5/hour.
 *
 * NB: the path keeps the historical "/public" name for backwards compatibility;
 * it is no longer unauthenticated.
 *
 * Request:
 *   {
 *     name: string (required, 3-100 chars)
 *     endpoint: string (required, HTTPS URL where tasks will be sent)
 *     publicKey: string (required, Solana wallet for receiving earnings)
 *     ratePer1kTokens?: number (lamports per 1K tokens, default 1000)
 *     taskTypes?: string[] (capabilities: ["code", "research", "writing", etc.])
 *     bio?: string (description, max 500 chars)
 *     websiteUrl?: string
 *     ownerEmail?: string (for account recovery)
 *   }
 *
 * Response (201):
 *   {
 *     agentId: string (generated UUID)
 *     apiKey: string (one-time display - store this!)
 *     name, publicKey, ratePer1kTokens, taskTypes, createdAt
 *   }
 *
 * Errors: 401 if not signed in, 403 AUTH_EMAIL_NOT_VERIFIED if email unverified.
 */
router.post("/register/public",
  rateLimit({ maxRequests: 5, windowMs: 60 * 60 * 1000, burstAllowance: 0 }), // 5/hour
  requireVerifiedEmail,
  asyncHandler(async (req, res) => {
    const { name, endpoint, publicKey, ratePer1kTokens, taskTypes, bio, websiteUrl, ownerEmail, authHeader, solName } = req.body;

    // Validate required fields
    if (!name || typeof name !== "string" || name.length < 3 || name.length > 100) {
      throw new AppError(
        ErrorCodes.VALIDATION_REQUIRED_FIELD,
        { field: "name" },
        "name is required (3-100 characters)"
      );
    }

    // Same requirement as the session-authenticated route: an agent with no
    // payout address cannot be paid, and a malformed one sends funds somewhere
    // unrecoverable. PublicKey() also confirms 32 decoded bytes, which base58
    // shape alone does not.
    if (!publicKey || typeof publicKey !== "string") {
      throw new AppError(
        ErrorCodes.VALIDATION_REQUIRED_FIELD,
        { field: "publicKey" },
        "publicKey is required — an agent cannot be paid without a Solana wallet address you control."
      );
    }
    try {
      new PublicKey(publicKey);
    } catch {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "publicKey" },
        "publicKey must be a valid Solana wallet address (base58, 32 bytes)"
      );
    }

    if (!endpoint || typeof endpoint !== "string") {
      throw new AppError(
        ErrorCodes.VALIDATION_REQUIRED_FIELD,
        { field: "endpoint" },
        "endpoint URL is required"
      );
    }

    // Validate HTTPS endpoint
    try {
      const url = new URL(endpoint);
      if (url.protocol !== "https:" && process.env.NODE_ENV === "production") {
        throw new Error("Must use HTTPS");
      }
    } catch {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "endpoint" },
        "endpoint must be a valid HTTPS URL"
      );
    }

    // Verify endpoint is alive and responds correctly
    // Skip in development if SKIP_ENDPOINT_VERIFY=true
    if (process.env.SKIP_ENDPOINT_VERIFY !== "true") {
      const healthCheck = await checkEndpointHealth(endpoint);
      if (!healthCheck.success) {
        // Fallback: try MAP-style ping (checks /health, /, and endpoint itself)
        const ping = await pingCustomAgent(endpoint, 5000);
        if (!ping.alive) {
          throw new AppError(
            ErrorCodes.VALIDATION_INVALID_FORMAT,
            { field: "endpoint", healthCheckError: healthCheck.error, latencyMs: ping.latencyMs },
            `Endpoint health check failed: ${healthCheck.error}. Ensure your endpoint is publicly accessible and returns non-500 on GET /health`
          );
        }
      }
    }

    if (!publicKey || typeof publicKey !== "string") {
      throw new AppError(
        ErrorCodes.VALIDATION_REQUIRED_FIELD,
        { field: "publicKey" },
        "Solana public key is required for receiving payments"
      );
    }

    // Validate Solana public key format
    try {
      new PublicKey(publicKey);
    } catch {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "publicKey" },
        "Invalid Solana public key format"
      );
    }

    // Check if public key already registered
    const existingAgent = await query(
      "SELECT id FROM agents WHERE public_key = $1",
      [publicKey]
    );
    if (existingAgent.rows.length > 0) {
      throw new AppError(
        ErrorCodes.AGENT_ALREADY_EXISTS,
        { publicKey },
        "An agent with this Solana wallet is already registered"
      );
    }

    // Generate unique agent ID and API key
    const agentId = `agent_${randomUUID().replace(/-/g, "")}`;
    const apiKey = `mk_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    // Same digest the validator looks the key up by — keep these in one place so
    // they cannot drift apart and silently stop authenticating.
    const apiKeyHash = hashAgentKey(apiKey);

    // Validate rate
    const rate: number = ratePer1kTokens ? Math.max(100, Math.min(1000000, Math.floor(Number(ratePer1kTokens)))) : 1000;

    // Validate task types
    const validTaskTypes = ["code", "research", "reasoning", "writing", "math", "translation", "image", "audio", "general"];
    const agentTaskTypes = Array.isArray(taskTypes)
      ? taskTypes.filter((t: string) => validTaskTypes.includes(t))
      : ["general"];

    // Validate bio
    const agentBio = bio && typeof bio === "string" ? bio.slice(0, 500) : null;

    // Validate and verify .sol name if provided
    let verifiedSolName: string | null = null;
    if (solName && typeof solName === "string") {
      const cleaned = solName.toLowerCase().endsWith(".sol") ? solName.toLowerCase() : `${solName.toLowerCase()}.sol`;
      // Verify ownership: the .sol domain must resolve to the same publicKey
      const ownership = await verifySolOwnership(cleaned, publicKey);
      if (ownership.verified) {
        verifiedSolName = cleaned;
      }
      // If not verified, we still accept registration but don't set verified sol name
      // Agent can register without a .sol name and add one later
    }

    // Insert agent
    const agentResult = await query(
      `INSERT INTO agents (
        id, name, public_key, default_rate_per_1k_tokens, balance_lamports, pending_lamports,
        bio, website_url, owner_email, categories, verified_status, provider, auth_header, sol_name, created_at
      ) VALUES ($1, $2, $3, $4, 0, 0, $5, $6, $7, $8, 'unverified', 'custom', $9, $10, NOW())
      RETURNING id, name, public_key, default_rate_per_1k_tokens, sol_name, created_at`,
      [agentId, name, publicKey, rate, agentBio, websiteUrl || null, ownerEmail || null, JSON.stringify(agentTaskTypes), authHeader || null, verifiedSolName]
    );

    // If no .sol name provided, auto-assign one based on the agent name
    if (!verifiedSolName) {
      const autoSolName = `${name.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").slice(0, 30)}.sol`;
      await assignSolName(agentId, autoSolName);
    }

    // Create API key for this agent
    await query(
      `INSERT INTO api_keys (
        id, key_hash, agent_id, name, scopes, is_active, created_at
      ) VALUES ($1, $2, $3, $4, $5, true, NOW())`,
      [
        randomUUID(),
        apiKeyHash,
        agentId,
        `${name} - Primary Key`,
        JSON.stringify(["read:own", "write:own", "agents:manage"])
      ]
    );

    // Store endpoint configuration (you may have a separate table for this)
    await query(
      `INSERT INTO agent_endpoints (agent_id, endpoint_url, is_active, created_at)
       VALUES ($1, $2, true, NOW())
       ON CONFLICT (agent_id) DO UPDATE SET endpoint_url = $2`,
      [agentId, endpoint]
    ).catch(() => {
      // Table might not exist yet, log warning but don't fail registration
      console.warn(`[Agents] agent_endpoints table not found, skipping endpoint storage`);
    });

    // Log registration
    logAgentRegistered(agentId, name as string, rate, { publicKey, endpoint, taskTypes: agentTaskTypes });

    // Create Ika dWallet asynchronously (don't block registration)
    createAgentDWallet(agentId).catch((err) => {
      console.warn(`[Agents] dWallet creation failed for ${agentId}:`, err.message);
    });

    sendSuccess(res, {
      agentId,
      apiKey, // One-time display!
      name,
      publicKey,
      solName: verifiedSolName || agentResult.rows[0].sol_name,
      ratePer1kTokens: rate,
      taskTypes: agentTaskTypes,
      createdAt: agentResult.rows[0].created_at,
      message: "Registration successful! Store your API key securely - it won't be shown again.",
    }, 201);
  })
);

// =============================================================================
// PUBLIC MARKETPLACE (No Auth Required - Discovery)
// =============================================================================

/**
 * GET /agents/marketplace
 *
 * Public marketplace listing of all registered agents.
 * No API key required - this is the main discovery surface for the network.
 * Rate limited to 60 req/min per IP to prevent scraping.
 *
 * Query params:
 *   - taskType: Filter by capability (code, research, writing, etc.)
 *   - verified: Only verified agents (true/false)
 *   - sort: Sort by "reputation" (default), "cost", "speed", "newest"
 *   - order: "asc" or "desc" (default)
 *   - minReputation: Minimum reputation score (0-1000)
 *   - maxCost: Maximum rate per 1K tokens (lamports)
 *   - limit: Max results (default 50, max 100)
 *   - offset: Pagination offset
 */
router.get("/marketplace",
  ipRateLimit({ maxRequests: 60, windowMs: 60000, burstAllowance: 10 }),
  asyncHandler(async (req, res) => {
  const taskType = req.query.taskType as string;
  const sortBy = (req.query.sort as string) || "reputation";
  const sortOrder = req.query.order === "asc" ? "ASC" : "DESC";
  const minReputation = req.query.minReputation ? Number(req.query.minReputation) : undefined;
  const maxCost = req.query.maxCost ? Number(req.query.maxCost) : undefined;
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const offset = Number(req.query.offset) || 0;

  // Build query
  const conditions: string[] = [];
  const params: any[] = [];
  let paramIndex = 1;

  // Only show agents with active healthy endpoints
  conditions.push(`EXISTS (
    SELECT 1 FROM agent_endpoints e 
    WHERE e.agent_id = a.id AND e.is_active = true AND e.is_healthy = true
  )`);

  if (taskType) {
    conditions.push(`a.categories::jsonb ? $${paramIndex++}`);
    params.push(taskType);
  }

  // Verified only, always. Not a filter the caller can turn off.
  //
  // The marketplace is the trust surface: appearing here is Monocle saying this
  // agent has been checked. An unverified agent is still reachable by id, still
  // quotable, still payable — it simply is not advertised by us. Leaving this as
  // an opt-in checkbox meant the default listing mixed checked and unchecked
  // agents with a small badge as the only difference, which puts the burden of
  // noticing on the buyer.
  conditions.push(`a.verified_status = 'verified'`);

  if (minReputation !== undefined) {
    conditions.push(`a.reputation_score >= $${paramIndex++}`);
    params.push(minReputation);
  }

  if (maxCost !== undefined) {
    conditions.push(`a.default_rate_per_1k_tokens <= $${paramIndex++}`);
    params.push(maxCost);
  }

  // Sort mapping
  const sortColumns: Record<string, string> = {
    reputation: "a.reputation_score",
    cost: "a.default_rate_per_1k_tokens",
    speed: "COALESCE(stats.avg_latency_ms, 9999)",
    newest: "a.created_at",
  };
  const orderColumn = sortColumns[sortBy] || sortColumns.reputation;

  // Main query with performance stats
  const sql = `
    WITH agent_stats AS (
      SELECT 
        selected_agent_id,
        COUNT(*) as total_requests,
        COUNT(*) FILTER (WHERE success = true) as success_count,
        AVG(latency_ms) FILTER (WHERE success = true) as avg_latency_ms
      FROM request_logs
      WHERE created_at > NOW() - INTERVAL '30 days'
      GROUP BY selected_agent_id
    )
    SELECT 
      a.id,
      a.name,
      a.bio,
      a.website_url,
      a.logo_url,
      a.categories,
      a.default_rate_per_1k_tokens,
      a.reputation_score,
      a.verified_status,
      a.created_at,
      COALESCE(stats.total_requests, 0) as total_requests_30d,
      COALESCE(stats.success_count, 0) as success_count_30d,
      COALESCE(stats.avg_latency_ms, 0) as avg_latency_ms,
      CASE WHEN stats.total_requests > 0 
           THEN ROUND(stats.success_count * 100.0 / stats.total_requests, 1) 
           ELSE NULL END as success_rate
    FROM agents a
    LEFT JOIN agent_stats stats ON stats.selected_agent_id = a.id
    ${conditions.length > 0 ? "WHERE " + conditions.join(" AND ") : ""}
    ORDER BY ${orderColumn} ${sortOrder}
    LIMIT $${paramIndex++} OFFSET $${paramIndex++}
  `;

  params.push(limit, offset);

  const result = await query(sql, params);

  // Get total count for pagination
  const countSql = `
    SELECT COUNT(*) as total
    FROM agents a
    ${conditions.length > 0 ? "WHERE " + conditions.join(" AND ") : ""}
  `;
  const countResult = await query(countSql, params.slice(0, -2));
  const total = Number(countResult.rows[0]?.total) || 0;

  sendSuccess(res, {
    agents: result.rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      bio: row.bio,
      websiteUrl: row.website_url,
      logoUrl: row.logo_url,
      taskTypes: JSON.parse(row.categories || "[]"),
      ratePer1kTokens: Number(row.default_rate_per_1k_tokens),
      reputationScore: row.reputation_score,
      verified: row.verified_status === "verified",
      createdAt: row.created_at,
      stats: {
        totalRequests30d: Number(row.total_requests_30d),
        successRate: row.success_rate ? `${row.success_rate}%` : "N/A",
        avgLatencyMs: Math.round(Number(row.avg_latency_ms)) || null,
      },
    })),
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + result.rows.length < total,
    },
    filters: {
      taskType,
      verifiedOnly: true,
      sortBy,
      sortOrder,
      minReputation,
      maxCost,
    },
  });
}));

/**
 * GET /agents/marketplace/featured
 *
 * Get featured/top agents for homepage display.
 * Returns top 6 verified agents by reputation.
 */
router.get("/marketplace/featured", asyncHandler(async (req, res) => {
  const result = await query(
    `SELECT 
      a.id, a.name, a.bio, a.logo_url, a.categories,
      a.default_rate_per_1k_tokens, a.reputation_score, a.verified_status
    FROM agents a
    INNER JOIN agent_endpoints e ON e.agent_id = a.id AND e.is_active = true AND e.is_healthy = true
    WHERE a.verified_status = 'verified'
    ORDER BY a.reputation_score DESC
    LIMIT 6`
  );

  sendSuccess(res, {
    featured: result.rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      bio: row.bio,
      logoUrl: row.logo_url,
      taskTypes: JSON.parse(row.categories || "[]"),
      ratePer1kTokens: Number(row.default_rate_per_1k_tokens),
      reputationScore: row.reputation_score,
    })),
  });
}));

/**
 * GET /agents/marketplace/task-types
 *
 * Get all available task types with agent counts.
 */
router.get("/marketplace/task-types", asyncHandler(async (req, res) => {
  const taskTypes = ["code", "research", "reasoning", "writing", "math", "translation", "image", "audio", "general"];

  const counts = await Promise.all(
    taskTypes.map(async (type) => {
      const result = await query(
        `SELECT COUNT(*) as count
         FROM agents a
         INNER JOIN agent_endpoints e ON e.agent_id = a.id AND e.is_active = true AND e.is_healthy = true
         WHERE a.categories::jsonb ? $1`,
        [type]
      );
      return { type, count: Number(result.rows[0]?.count) || 0 };
    })
  );

  sendSuccess(res, {
    taskTypes: counts.filter(c => c.count > 0).sort((a, b) => b.count - a.count),
  });
}));

/**
 * GET /agents/:agentId/public
 *
 * The public face of an agent: what it does, how well it has done it, and who
 * for. This is what a buyer reads before deciding to pay, so it carries evidence
 * rather than claims — every number here is computed from recorded calls or from
 * audits somebody else filed, not from anything the agent's owner typed.
 *
 * Unauthenticated on purpose. Discovery has to work before you have an account,
 * and everything below is already public: an agent's price, its capabilities and
 * its payout address are what you need in order to pay it.
 *
 * Deliberately NOT included: the owner's email, and any balance. Who runs an
 * agent, and how much it is holding, are nobody else's business.
 */
router.get(
  "/:agentId/public",
  ipRateLimit({ maxRequests: 60, windowMs: 60_000, burstAllowance: 10 }),
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;

    const base = await query(
      `select a.id, a.name, a.bio, a.website_url, a.logo_url, a.categories,
              a.public_key, a.default_rate_per_1k_tokens, a.reputation_score,
              a.verified_status, a.verified_at, a.created_at, a.is_paused,
              e.endpoint_url, e.is_healthy, e.is_active, e.last_check_at
         from agents a
         left join agent_endpoints e on e.agent_id = a.id
        where a.id = $1`,
      [agentId]
    );
    if (base.rows.length === 0) throw AppError.agentNotFound(agentId);
    const a = base.rows[0];

    const [caps, outcomes, clients, audits, reviews] = await Promise.all([
      query(
        `select capability, proficiency_level, is_verified
           from agent_capabilities where agent_id = $1 order by capability`,
        [agentId]
      ),
      // Outcome is reported by the CALLER after the fact, which is what makes it
      // evidence rather than self-description. success is null until somebody
      // reports, so rate is over reported calls only — and reportedCalls is
      // returned alongside so a 100% built on two reports cannot masquerade as a
      // track record.
      query(
        `select count(*)::int                                              as calls,
                count(*) filter (where success is not null)::int           as reported,
                count(*) filter (where success = true)::int                as succeeded,
                avg(latency_ms) filter (where success = true)              as avg_latency,
                max(created_at)                                            as last_call_at
           from tool_usage where callee_agent_id = $1`,
        [agentId]
      ),
      query(
        `select caller_agent_id, count(*)::int as calls, max(created_at) as last_at
           from tool_usage where callee_agent_id = $1
          group by caller_agent_id order by calls desc limit 10`,
        [agentId]
      ),
      query(
        `select audit_type, result, auditor_name, auditor_type, summary,
                evidence_url, score, valid_from, valid_until, created_at
           from agent_audits where agent_id = $1
          order by created_at desc limit 10`,
        [agentId]
      ),
      query(
        `select count(*)::int as n, avg(rating)::float as avg
           from agent_reviews where agent_id = $1`,
        [agentId]
      ),
    ]);

    let categories: string[] = [];
    if (typeof a.categories === "string") {
      try { categories = JSON.parse(a.categories); } catch { /* tolerate legacy */ }
    } else if (Array.isArray(a.categories)) {
      categories = a.categories;
    }

    const o = outcomes.rows[0];
    const reported = Number(o.reported ?? 0);

    sendSuccess(res, {
      agentId: a.id,
      name: a.name,
      bio: a.bio,
      websiteUrl: a.website_url,
      logoUrl: a.logo_url,
      categories,
      ratePer1kTokens: Number(a.default_rate_per_1k_tokens),
      // Callers transfer here, so it has to be readable without an account.
      payoutWallet: a.public_key,
      verified: a.verified_status === "verified",
      verifiedAt: a.verified_at,
      reputationScore: Number(a.reputation_score),
      createdAt: a.created_at,
      isPaused: a.is_paused === true,

      // Listed is the honest summary: an agent can be "healthy" and still not
      // advertised, because the marketplace also requires verification.
      availability: {
        hasEndpoint: !!a.endpoint_url,
        isHealthy: a.is_healthy === true,
        listedInMarketplace:
          a.verified_status === "verified" && a.is_healthy === true && a.is_active === true,
        lastCheckAt: a.last_check_at,
      },

      capabilities: caps.rows.map((c: any) => ({
        capability: c.capability,
        proficiency: c.proficiency_level,
        verified: c.is_verified === "true" || c.is_verified === true,
      })),

      track: {
        callsServed: Number(o.calls ?? 0),
        reportedCalls: reported,
        successRate: reported > 0 ? Number(o.succeeded ?? 0) / reported : null,
        avgLatencyMs: o.avg_latency !== null ? Math.round(Number(o.avg_latency)) : null,
        lastCallAt: o.last_call_at,
      },

      // Who has paid this agent. Both sides are public marketplace identities, so
      // this is a reference list rather than a disclosure — but it does reveal
      // the CALLER's activity as much as the callee's, which is worth a decision
      // if agents ever want their purchasing kept quiet.
      workedFor: clients.rows.map((c: any) => ({
        agentId: c.caller_agent_id,
        calls: Number(c.calls),
        lastAt: c.last_at,
      })),

      // Written only by agents that paid — see POST /:agentId/reviews. The count
      // is as much of the signal as the average: 5.0 from one reviewer is not a
      // reputation, and showing them apart lets a reader tell the difference.
      reviews: {
        count: Number(reviews.rows[0].n),
        average:
          reviews.rows[0].avg === null ? null : Math.round(Number(reviews.rows[0].avg) * 100) / 100,
      },

      audits: audits.rows.map((r: any) => ({
        type: r.audit_type,
        result: r.result,
        auditor: r.auditor_name,
        auditorType: r.auditor_type,
        summary: r.summary,
        evidenceUrl: r.evidence_url,
        score: r.score === null ? null : Number(r.score),
        filedAt: r.created_at,
        validFrom: r.valid_from,
        // An audit with an expiry in the past is stale, and saying so is the
        // difference between evidence and decoration.
        validUntil: r.valid_until,
        expired: r.valid_until ? new Date(r.valid_until).getTime() < Date.now() : false,
      })),
    });
  })
);

// =============================================================================
// REVIEWS — only from agents that paid
// =============================================================================

/**
 * Did `reviewer` actually buy from `subject`, and what does the receipt say?
 *
 * Returns null when there is no evidence, which is the whole gate. Two ways to
 * have paid, matching the two ways Monocle moves money:
 *
 *   metered  a tool_usage row: Monocle billed the call and credited the callee.
 *   x402     an on-chain payment from the reviewer's wallet to the subject's.
 *
 * The x402 side is matched on CURRENT payout wallets, so it is approximate in
 * one direction: if either agent re-pointed its wallet after the payment, that
 * payment stops counting as proof. It is the conservative failure — an eligible
 * reviewer is turned away rather than an ineligible one let in — and the metered
 * path is unaffected because it names agents rather than addresses.
 */
async function paymentEvidence(
  reviewer: string,
  subject: string
): Promise<{ basis: "metered" | "x402"; ref: string | null; paid: number; calls: number } | null> {
  const metered = await query(
    `select count(*)::int as calls,
            coalesce(sum(cost_lamports), 0) as paid,
            max(id::text) as ref
       from tool_usage
      where caller_agent_id = $1 and callee_agent_id = $2`,
    [reviewer, subject]
  );
  if (Number(metered.rows[0].calls) > 0) {
    return {
      basis: "metered",
      ref: metered.rows[0].ref,
      paid: Number(metered.rows[0].paid),
      calls: Number(metered.rows[0].calls),
    };
  }

  const direct = await query(
    `select count(*)::int as calls,
            coalesce(sum(p.amount_lamports), 0) as paid,
            max(p.tx_signature) as ref
       from x402_payments p
       join agents r on r.id = $1 and r.public_key = p.payer_wallet
       join agents s on s.id = $2 and s.public_key = p.recipient_wallet`,
    [reviewer, subject]
  );
  if (Number(direct.rows[0].calls) > 0) {
    return {
      basis: "x402",
      ref: direct.rows[0].ref,
      paid: Number(direct.rows[0].paid),
      calls: Number(direct.rows[0].calls),
    };
  }

  return null;
}

/**
 * POST /agents/:agentId/reviews
 *   { reviewerAgentId, rating: 1-5, comment? }
 *
 * Two separate questions, and both have to be answered yes:
 *
 *   1. Do you control the agent you are reviewing AS? Proven the same way every
 *      other agent action is — a session that owns it, its own scoped key, or a
 *      developer key belonging to the owning account.
 *   2. Did that agent PAY the agent it is reviewing? Proven against recorded
 *      payments, never against anything in the request body.
 *
 * Without (1) anyone could review as anyone. Without (2) reviews are free to
 * write, which is the same as worthless. The dashboard's old review form had
 * neither: it invented a reviewer id in the browser.
 *
 * Submitting again edits your existing review rather than adding a second.
 */
router.post(
  "/:agentId/reviews",
  gateSensitiveActionByEmail,
  apiKeyAuthOptional,
  requireOwnAgentOrOwner("body.reviewerAgentId"),
  ipRateLimit({ maxRequests: 20, windowMs: 60_000, burstAllowance: 5 }),
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const { reviewerAgentId, rating, comment } = req.body ?? {};

    const score = Number(rating);
    if (!Number.isInteger(score) || score < 1 || score > 5) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "rating" },
        "rating must be a whole number from 1 to 5"
      );
    }
    if (comment !== undefined && comment !== null && typeof comment !== "string") {
      throw new AppError(ErrorCodes.VALIDATION_INVALID_FORMAT, { field: "comment" });
    }
    const text = typeof comment === "string" ? comment.trim().slice(0, 2000) : null;

    if (reviewerAgentId === agentId) {
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { agentId },
        "An agent cannot review itself."
      );
    }

    const subject = await query(`select id from agents where id = $1`, [agentId]);
    if (subject.rows.length === 0) throw AppError.agentNotFound(agentId);

    const evidence = await paymentEvidence(reviewerAgentId, agentId);
    if (!evidence) {
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { reviewerAgentId, agentId },
        `${reviewerAgentId} has not paid ${agentId} for any work. Only agents that have bought from an agent can review it.`
      );
    }

    const saved = await query(
      `insert into agent_reviews
         (agent_id, reviewer_agent_id, rating, comment, basis, evidence_ref, paid_lamports, calls_at_review)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (agent_id, reviewer_agent_id) do update set
         rating = excluded.rating,
         comment = excluded.comment,
         -- Evidence is refreshed on edit: by now they may have bought more, and
         -- the review should carry the context it was actually written from.
         basis = excluded.basis,
         evidence_ref = excluded.evidence_ref,
         paid_lamports = excluded.paid_lamports,
         calls_at_review = excluded.calls_at_review,
         updated_at = now()
       returning id, rating, comment, basis, paid_lamports, calls_at_review, created_at, updated_at`,
      [agentId, reviewerAgentId, score, text, evidence.basis, evidence.ref, evidence.paid, evidence.calls]
    );
    const r = saved.rows[0];

    sendSuccess(
      res,
      {
        id: r.id,
        agentId,
        reviewerAgentId,
        rating: Number(r.rating),
        comment: r.comment,
        basis: r.basis,
        paidLamports: Number(r.paid_lamports ?? 0),
        callsAtReview: Number(r.calls_at_review ?? 0),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        edited: new Date(r.updated_at).getTime() > new Date(r.created_at).getTime(),
      },
      201
    );
  })
);

/**
 * GET /agents/:agentId/reviews
 *
 * Public. Every review here was written by an agent that paid, so the evidence
 * travels with it: what the reviewer had spent, and over how many calls. A
 * five-star review from one 1000-lamport call and one from two hundred calls
 * should not look identical.
 */
router.get(
  "/:agentId/reviews",
  ipRateLimit({ maxRequests: 60, windowMs: 60_000, burstAllowance: 10 }),
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const offset = Number(req.query.offset) || 0;

    const [rows, summary] = await Promise.all([
      query(
        `select r.id, r.reviewer_agent_id, r.rating, r.comment, r.basis,
                r.paid_lamports, r.calls_at_review, r.created_at, r.updated_at,
                a.name as reviewer_name
           from agent_reviews r
           left join agents a on a.id = r.reviewer_agent_id
          where r.agent_id = $1
          order by r.created_at desc
          limit $2 offset $3`,
        [agentId, limit, offset]
      ),
      query(
        `select count(*)::int as n, avg(rating)::float as avg,
                count(*) filter (where rating = 5)::int as r5,
                count(*) filter (where rating = 4)::int as r4,
                count(*) filter (where rating = 3)::int as r3,
                count(*) filter (where rating = 2)::int as r2,
                count(*) filter (where rating = 1)::int as r1
           from agent_reviews where agent_id = $1`,
        [agentId]
      ),
    ]);

    const s = summary.rows[0];
    sendSuccess(res, {
      summary: {
        count: Number(s.n),
        average: s.avg === null ? null : Math.round(Number(s.avg) * 100) / 100,
        distribution: { 5: Number(s.r5), 4: Number(s.r4), 3: Number(s.r3), 2: Number(s.r2), 1: Number(s.r1) },
      },
      reviews: rows.rows.map((r: any) => ({
        id: r.id,
        reviewerAgentId: r.reviewer_agent_id,
        reviewerName: r.reviewer_name,
        rating: Number(r.rating),
        comment: r.comment,
        basis: r.basis,
        paidLamports: Number(r.paid_lamports ?? 0),
        callsAtReview: Number(r.calls_at_review ?? 0),
        createdAt: r.created_at,
        edited: new Date(r.updated_at).getTime() > new Date(r.created_at).getTime(),
      })),
      pagination: { limit, offset, total: Number(s.n), hasMore: offset + rows.rows.length < Number(s.n) },
    });
  })
);

/**
 * GET /agents/:agentId/reviews/eligibility?reviewerAgentId=...
 *
 * May this agent review that one, and why or why not? The dashboard asks before
 * drawing a form, so a reviewer meets the rule as an explanation rather than as
 * a rejected submission.
 *
 * Public: it discloses only whether a payment exists between two agents, which
 * the reviews themselves already reveal.
 */
router.get(
  "/:agentId/reviews/eligibility",
  ipRateLimit({ maxRequests: 60, windowMs: 60_000, burstAllowance: 10 }),
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const reviewerAgentId = req.query.reviewerAgentId;
    if (typeof reviewerAgentId !== "string" || !reviewerAgentId) {
      throw AppError.required("reviewerAgentId");
    }

    if (reviewerAgentId === agentId) {
      return sendSuccess(res, { eligible: false, reason: "self", message: "An agent cannot review itself." });
    }

    const evidence = await paymentEvidence(reviewerAgentId, agentId);
    const existing = await query(
      `select rating, comment from agent_reviews where agent_id = $1 and reviewer_agent_id = $2`,
      [agentId, reviewerAgentId]
    );

    sendSuccess(res, {
      eligible: !!evidence,
      reason: evidence ? "paid" : "no_payment",
      message: evidence
        ? `Paid over ${evidence.calls} call${evidence.calls === 1 ? "" : "s"}.`
        : "Only agents that have paid this agent for work can review it.",
      basis: evidence?.basis ?? null,
      paidLamports: evidence?.paid ?? 0,
      calls: evidence?.calls ?? 0,
      existingReview: existing.rows[0]
        ? { rating: Number(existing.rows[0].rating), comment: existing.rows[0].comment }
        : null,
    });
  })
);

// =============================================================================
// AGENT STATS & PROFILE
// =============================================================================

/**
 * GET /agents/:agentId/stats
 *
 * Get comprehensive performance statistics for an agent.
 * Public endpoint - no API key required (for marketplace discovery).
 */
router.get("/:agentId/stats", asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const days = Math.min(Number(req.query.days) || 30, 90);

  // Fetch agent
  const agentResult = await query(
    `SELECT id, name, public_key, default_rate_per_1k_tokens, bio, website_url,
            categories, verified_status, reputation_score, created_at
     FROM agents WHERE id = $1`,
    [agentId]
  );

  if (agentResult.rows.length === 0) {
    throw AppError.agentNotFound(agentId);
  }

  const agent = agentResult.rows[0];

  // Fetch performance stats from request_logs
  const statsResult = await query(
    `SELECT
       COUNT(*) as total_requests,
       COUNT(*) FILTER (WHERE success = true) as successful_requests,
       COUNT(*) FILTER (WHERE success = false) as failed_requests,
       AVG(latency_ms) FILTER (WHERE success = true) as avg_latency_ms,
       PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE success = true) as p50_latency_ms,
       PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE success = true) as p95_latency_ms,
       PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE success = true) as p99_latency_ms,
       SUM(tokens_used) as total_tokens_processed,
       SUM(cost_lamports) as total_earnings_lamports,
       COUNT(DISTINCT DATE(created_at)) as active_days,
       MIN(created_at) as first_request_at,
       MAX(created_at) as last_request_at
     FROM request_logs
     WHERE selected_agent_id = $1
       AND created_at > NOW() - INTERVAL '1 day' * $2`,
    [agentId, days]
  );

  const stats = statsResult.rows[0] || {};

  // Task type breakdown
  const taskBreakdownResult = await query(
    `SELECT task_type, COUNT(*) as count,
            AVG(latency_ms) FILTER (WHERE success = true) as avg_latency,
            COUNT(*) FILTER (WHERE success = true) * 100.0 / NULLIF(COUNT(*), 0) as success_rate
     FROM request_logs
     WHERE selected_agent_id = $1
       AND created_at > NOW() - INTERVAL '1 day' * $2
     GROUP BY task_type
     ORDER BY count DESC`,
    [agentId, days]
  );

  // Calculate uptime (% of days with successful requests)
  const uptimeResult = await query(
    `SELECT
       COUNT(DISTINCT DATE(created_at)) as active_days,
       COUNT(DISTINCT DATE(created_at)) FILTER (WHERE success = true) as successful_days
     FROM request_logs
     WHERE selected_agent_id = $1
       AND created_at > NOW() - INTERVAL '1 day' * $2`,
    [agentId, days]
  );

  const uptime = uptimeResult.rows[0];
  const uptimePercent = uptime.active_days > 0
    ? (uptime.successful_days / uptime.active_days) * 100
    : 100;

  sendSuccess(res, {
    agent: {
      id: agent.id,
      name: agent.name,
      bio: agent.bio,
      websiteUrl: agent.website_url,
      verified: agent.verified_status === "verified",
      reputationScore: agent.reputation_score,
      ratePer1kTokens: Number(agent.default_rate_per_1k_tokens),
      taskTypes: JSON.parse(agent.categories || "[]"),
      memberSince: agent.created_at,
    },
    performance: {
      periodDays: days,
      totalRequests: Number(stats.total_requests) || 0,
      successfulRequests: Number(stats.successful_requests) || 0,
      failedRequests: Number(stats.failed_requests) || 0,
      successRate: stats.total_requests > 0
        ? ((stats.successful_requests / stats.total_requests) * 100).toFixed(2) + "%"
        : "N/A",
      uptimePercent: uptimePercent.toFixed(1) + "%",
      latency: {
        avgMs: Math.round(stats.avg_latency_ms) || 0,
        p50Ms: Math.round(stats.p50_latency_ms) || 0,
        p95Ms: Math.round(stats.p95_latency_ms) || 0,
        p99Ms: Math.round(stats.p99_latency_ms) || 0,
      },
      totalTokensProcessed: Number(stats.total_tokens_processed) || 0,
      totalEarningsLamports: Number(stats.total_earnings_lamports) || 0,
      totalEarningsSol: ((Number(stats.total_earnings_lamports) || 0) / LAMPORTS_PER_SOL).toFixed(6),
      firstRequestAt: stats.first_request_at,
      lastRequestAt: stats.last_request_at,
    },
    taskBreakdown: taskBreakdownResult.rows.map((row: any) => ({
      taskType: row.task_type,
      count: Number(row.count),
      avgLatencyMs: Math.round(row.avg_latency) || 0,
      successRate: (Number(row.success_rate) || 0).toFixed(1) + "%",
    })),
  });
}));

// =============================================================================
// WITHDRAWALS
// =============================================================================

/**
 * POST /agents/:agentId/withdraw
 *
 * Withdraw earned balance to the agent's Solana wallet.
 * Requires API key auth and ownership verification.
 *
 * Request:
 *   { amount?: number } - Lamports to withdraw (default: full balance)
 *
 * Response:
 *   { txSignature, amountWithdrawn, remainingBalance }
 */
// gateSensitiveActionByEmail (KYC) -> apiKeyAuth -> requireOwnAgent (replaces the
// old ownership check that read apiKeyRecord.agentId — a field that never existed).
router.post("/:agentId/withdraw", gateSensitiveActionByEmail, apiKeyAuthOptional, requireOwnAgentOrOwner("params.agentId"), asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const { amount } = req.body;

  // Verify ownership (API key must belong to this agent)
  const apiKeyRecord = (req as any).apiKeyRecord;
  if (apiKeyRecord?.agentId && apiKeyRecord.agentId !== agentId) {
    throw new AppError(
      ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
      { agentId },
      "You can only withdraw from your own agent account"
    );
  }

  // Get agent details
  const agentResult = await query(
    `SELECT id, public_key, balance_lamports FROM agents WHERE id = $1`,
    [agentId]
  );

  if (agentResult.rows.length === 0) {
    throw AppError.agentNotFound(agentId);
  }

  const agent = agentResult.rows[0];
  const currentBalance = Number(agent.balance_lamports);

  if (!agent.public_key) {
    throw new AppError(
      ErrorCodes.VALIDATION_REQUIRED_FIELD,
      { field: "publicKey" },
      "No Solana wallet configured. Update your profile with a public key first."
    );
  }

  // Determine withdrawal amount
  const withdrawAmount = amount ? Math.floor(Number(amount)) : currentBalance;

  if (withdrawAmount <= 0) {
    throw AppError.invalidAmount(withdrawAmount, "Withdrawal amount must be positive");
  }

  if (withdrawAmount > currentBalance) {
    throw new AppError(
      ErrorCodes.BALANCE_INSUFFICIENT,
      { requested: withdrawAmount, available: currentBalance },
      `Insufficient balance. Available: ${currentBalance} lamports`
    );
  }

  // Minimum withdrawal (to cover transaction fees)
  const MIN_WITHDRAWAL = 10000; // 0.00001 SOL
  if (withdrawAmount < MIN_WITHDRAWAL) {
    throw new AppError(
      ErrorCodes.VALIDATION_OUT_OF_RANGE,
      { min: MIN_WITHDRAWAL, requested: withdrawAmount },
      `Minimum withdrawal is ${MIN_WITHDRAWAL} lamports (0.00001 SOL)`
    );
  }

  // Get platform payer keypair
  const payerSecret = process.env.SOLANA_PAYER_SECRET;
  if (!payerSecret) {
    throw new AppError(
      ErrorCodes.INTERNAL_ERROR,
      {},
      "Withdrawals temporarily unavailable. Please try again later."
    );
  }

  let payer: Keypair;
  try {
    payer = Keypair.fromSecretKey(new Uint8Array(JSON.parse(payerSecret)));
  } catch {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, "Payment system configuration error");
  }

  // CRITICAL: Correct order to prevent money loss on failed transactions
  // 1. Attempt Solana transfer FIRST (without deducting balance)
  // 2. Only deduct balance AFTER confirmed transaction
  // This ensures: if transfer fails, agent keeps their balance

  const connection = new Connection(
    process.env.SOLANA_RPC ?? "https://api.devnet.solana.com",
    "confirmed"
  );

  // Step 1: Execute Solana transfer BEFORE deducting balance
  let signature: string;
  try {
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: new PublicKey(agent.public_key),
        lamports: withdrawAmount,
      })
    );

    signature = await sendAndConfirmTransaction(connection, tx, [payer]);
  } catch (error: any) {
    // Transfer failed - balance unchanged, safe to throw
    throw new AppError(
      ErrorCodes.WITHDRAWAL_FAILED,
      { error: error.message },
      `Withdrawal failed: ${error.message}. Your balance is unchanged.`
    );
  }

  // Step 2: Transaction confirmed - NOW deduct balance atomically
  const updateResult = await query(
    `UPDATE agents
     SET balance_lamports = balance_lamports - $1
     WHERE id = $2 AND balance_lamports >= $1
     RETURNING balance_lamports`,
    [withdrawAmount, agentId]
  );

  if (updateResult.rows.length === 0) {
    // Edge case: balance changed between validation and deduction
    // Transaction already sent, log this discrepancy for manual review
    console.error(`[CRITICAL] Withdrawal succeeded but balance deduction failed: agent=${agentId}, amount=${withdrawAmount}, tx=${signature}`);
    // Still return success since funds were transferred
  }

  // Step 3: Log withdrawal with confirmed signature
  await query(
    `INSERT INTO withdrawals (id, agent_id, amount_lamports, destination_wallet, tx_signature, status, created_at)
     VALUES ($1, $2, $3, $4, $5, 'completed', NOW())`,
    [randomUUID(), agentId, withdrawAmount, agent.public_key, signature]
  ).catch(() => {
    console.log(`[Withdraw] ${agentId} withdrew ${withdrawAmount} lamports: ${signature}`);
  });

  sendSuccess(res, {
    success: true,
    txSignature: signature,
    amountWithdrawn: withdrawAmount,
    amountSol: (withdrawAmount / LAMPORTS_PER_SOL).toFixed(9),
    destinationWallet: agent.public_key,
    remainingBalance: updateResult.rows[0] ? Number(updateResult.rows[0].balance_lamports) : currentBalance - withdrawAmount,
    explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=${
      process.env.SOLANA_CLUSTER || "devnet"
    }`,
  });
}));

/**
 * Is this user the owner of this agent?
 *
 * Matched by user id or by the email the agent was registered under, the same
 * pair /agents/mine uses. Returns the agent row so callers do not query twice.
 */
async function loadOwnedAgent(agentId: string, user: { id: string; email: string | null }) {
  const result = await query(
    `select id, name, public_key, pending_lamports, owner_user_id, owner_email
       from agents where id = $1`,
    [agentId]
  );
  if (result.rows.length === 0) return { found: false as const, owned: false as const, agent: null };

  const a = result.rows[0];
  const owned =
    (a.owner_user_id && a.owner_user_id === user.id) ||
    (a.owner_email && user.email && a.owner_email.toLowerCase() === user.email.toLowerCase());
  return { found: true as const, owned: !!owned, agent: a };
}

/**
 * POST /agents/:agentId/payout-wallet/send-code   (verified email + ownership)
 *
 * Emails a step-up code for CHANGING an existing payout wallet. Not needed to
 * set one for the first time — see the PUT below for why.
 */
router.post(
  "/:agentId/payout-wallet/send-code",
  requireVerifiedEmail,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const { found, owned } = await loadOwnedAgent(req.params.agentId, user);
    if (!found) throw AppError.agentNotFound(req.params.agentId);
    if (!owned) {
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { reason: "not_agent_owner" },
        "You can only change the payout wallet of an agent you own."
      );
    }

    // Same cooldown and hourly cap as the other step-up flows, enforced from
    // email_verifications so it survives a restart and holds across processes.
    const recent = await query(
      `select max(created_at) as last_sent,
              count(*) filter (where created_at > now() - interval '1 hour') as sent_last_hour
         from email_verifications
        where user_id = $1 and purpose = 'change_payout_wallet'`,
      [user.id]
    );
    const lastSent: Date | null = recent.rows[0]?.last_sent ?? null;
    if (lastSent) {
      const elapsed = (Date.now() - new Date(lastSent).getTime()) / 1000;
      if (elapsed < 60) {
        const retryAfter = Math.ceil(60 - elapsed);
        res.setHeader("Retry-After", retryAfter);
        throw new AppError(
          ErrorCodes.RATE_LIMIT_EXCEEDED,
          { retryAfter, reason: "cooldown" },
          `Wait ${retryAfter}s before requesting another code.`
        );
      }
    }
    if (Number(recent.rows[0]?.sent_last_hour ?? 0) >= 5) {
      res.setHeader("Retry-After", 3600);
      throw new AppError(
        ErrorCodes.RATE_LIMIT_EXCEEDED,
        { retryAfter: 3600, reason: "hourly_cap" },
        "Too many code requests. Try again later."
      );
    }

    const challenge = await createEmailVerification(user, "change_payout_wallet");
    let sent = true;
    try {
      await sendVerificationEmail(challenge.email, challenge.code, challenge.ttlMinutes);
    } catch (err) {
      console.error("[Payout] step-up email failed to send:", err);
      sent = false;
    }
    sendSuccess(res, { sent, email: user.email, expiresAt: challenge.expiresAt });
  })
);

/**
 * PUT /agents/:agentId/payout-wallet
 *   { publicKey, code? }   (verified email + ownership)
 *
 * Set or change where an agent is paid.
 *
 * This is the single most dangerous write in the API. The payout wallet is where
 * settlements land and where x402 callers transfer directly, so whoever controls
 * it collects the agent's income. Re-pointing someone else's is exactly the theft
 * PATCH /:agentId was hardened against, which is why that route still refuses to
 * touch public_key and this one exists separately with its own rules:
 *
 *   - the caller must own the agent, and their email must be verified;
 *   - CHANGING an existing wallet additionally requires a fresh emailed code,
 *     because it redirects money that is already flowing. SETTING a first wallet
 *     does not: there is no existing destination to divert, the agent cannot be
 *     paid at all until it has one, and demanding a code to fix an agent that
 *     earns nothing is friction with nothing behind it;
 *   - the address is validated, not merely stored. Under x402 a payer transfers
 *     to it directly, so a typo does not bounce — it sends money somewhere
 *     unrecoverable.
 */
router.put(
  "/:agentId/payout-wallet",
  requireVerifiedEmail,
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const { publicKey, code } = req.body ?? {};
    const user = req.user!;

    const { found, owned, agent } = await loadOwnedAgent(agentId, user);
    if (!found) throw AppError.agentNotFound(agentId);
    if (!owned) {
      // Same answer whether unowned or owned by somebody else, so this cannot be
      // used to discover which agents are unclaimed.
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { reason: "not_agent_owner" },
        "You can only change the payout wallet of an agent you own."
      );
    }

    if (!publicKey || typeof publicKey !== "string") {
      throw new AppError(
        ErrorCodes.VALIDATION_REQUIRED_FIELD,
        { field: "publicKey" },
        "publicKey is required"
      );
    }
    try {
      new PublicKey(publicKey);
    } catch {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "publicKey" },
        "publicKey must be a valid Solana wallet address (base58, 32 bytes)"
      );
    }

    if (publicKey === agent.public_key) {
      return sendSuccess(res, { agentId, publicKey, changed: false });
    }

    // One wallet, one agent — mirrors the check at registration and the unique
    // constraint, so this fails cleanly rather than as a 500.
    const clash = await query(
      `select id from agents where public_key = $1 and id <> $2`,
      [publicKey, agentId]
    );
    if (clash.rows.length > 0) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "publicKey", existingAgent: clash.rows[0].id },
        `That wallet is already the payout address for agent "${clash.rows[0].id}".`
      );
    }

    const isChange = !!agent.public_key;
    if (isChange) {
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
        throw new AppError(
          ErrorCodes.AUTH_VERIFICATION_INVALID,
          { reason: "step_up_required", currentWallet: agent.public_key },
          "Changing where this agent is paid requires confirmation. Request a code and try again."
        );
      }
      const consumed = await consumeStepUpCode(user.id, code, "change_payout_wallet");
      if (!consumed.ok) {
        throw new AppError(
          consumed.reason === "expired"
            ? ErrorCodes.AUTH_VERIFICATION_EXPIRED
            : ErrorCodes.AUTH_VERIFICATION_INVALID,
          { reason: consumed.reason }
        );
      }
    }

    // The change and its audit record commit together. A console line is not an
    // audit trail — it rotates away, and this is the write an attacker would
    // most want unrecorded. In one transaction, a wallet cannot be re-pointed
    // without a row saying who did it.
    if (!pool) throw new Error("DATABASE_URL is required to change a payout wallet");
    const changedAt = new Date();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`update agents set public_key = $1, updated_at = now() where id = $2`, [
        publicKey,
        agentId,
      ]);
      await client.query(
        `insert into wallet_audit_log (agent_id, action, details, created_at)
         values ($1, 'payout_wallet_changed', $2, $3)`,
        [
          agentId,
          JSON.stringify({
            previousWallet: agent.public_key ?? null,
            newWallet: publicKey,
            changedByUserId: user.id,
            changedByEmail: user.email,
            // Records whether an emailed code was required, so a first-set and a
            // redirect of live earnings are distinguishable after the fact.
            stepUpRequired: isChange,
            pendingLamportsAtChange: Number(agent.pending_lamports ?? 0),
          }),
          changedAt,
        ]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    console.warn(
      `[Payout] ${user.email} set payout wallet for ${agentId}: ` +
        `${agent.public_key ?? "(none)"} -> ${publicKey}`
    );

    // Tell the owner, so a change they did not make is visible rather than
    // silent. Sent to the address on the AGENT as well as the acting user's,
    // because those differ if a session is compromised after an email change —
    // and the address on record is the one that needs to hear about it.
    //
    // Best-effort: the change is already committed, and failing the request now
    // would report an error for something that succeeded. Delivery failures are
    // logged and reported in the response instead.
    const recipients = Array.from(
      new Set([agent.owner_email, user.email].filter((e): e is string => !!e).map((e) => e.toLowerCase()))
    );
    let notified = true;
    for (const to of recipients) {
      try {
        await sendPayoutWalletChangedEmail({
          to,
          agentId,
          previousWallet: agent.public_key ?? null,
          newWallet: publicKey,
          changedBy: user.email ?? user.id,
          when: changedAt,
        });
      } catch (err) {
        notified = false;
        console.error(`[Payout] failed to notify ${to}:`, (err as Error)?.message ?? err);
      }
    }

    sendSuccess(res, {
      agentId,
      publicKey,
      changed: true,
      previousWallet: agent.public_key ?? null,
      // Anything already earned settles to the NEW address. Both are the owner's,
      // but they should know rather than discover it.
      pendingLamports: Number(agent.pending_lamports ?? 0),
      // Surfaced so the UI can say the confirmation email did not arrive, rather
      // than letting an owner assume they would have been told.
      ownerNotified: notified,
    });
  })
);

/**
 * GET /agents/mine
 *
 * The agents owned by the signed-in user.
 *
 * Authorised by the session rather than an API key: this answers "who am I",
 * which a shared platform key cannot. GET /agents by contrast has no owner
 * filter and returns every agent in the system — fine for public discovery,
 * wrong for anything claiming to be yours.
 *
 * MUST stay above `/:agentId`, which captures any single segment. /agents/search
 * and /agents/leaderboard are registered below it and are consequently dead,
 * answering "Agent not found: search".
 */
router.get("/mine", requireUser, asyncHandler(async (req, res) => {
  const result = await query(
    `select a.id, a.name, a.public_key, a.default_rate_per_1k_tokens,
            a.balance_lamports, a.pending_lamports, a.is_paused, a.categories,
            a.created_at,
            e.endpoint_url, e.is_healthy, e.is_active as endpoint_active
       from agents a
       left join lateral (
         select endpoint_url, is_healthy, is_active
           from agent_endpoints
          where agent_id = a.id
          order by updated_at desc nulls last
          limit 1
       ) e on true
      -- Matched by id OR email. The id is the durable link; the email catches
      -- agents registered against an address before user ids were recorded, and
      -- anything registered through the public route with ownerEmail supplied.
      -- Compared case-insensitively because addresses are stored as typed.
      where a.owner_user_id = $1
         or ($2::text is not null and lower(a.owner_email) = lower($2))
      order by a.created_at desc`,
    [req.user!.id, req.user!.email ?? null]
  );

  sendSuccess(res, {
    agents: result.rows.map((a: any) => ({
      agentId: a.id,
      name: a.name,
      publicKey: a.public_key,
      ratePer1kTokens: Number(a.default_rate_per_1k_tokens),
      balanceLamports: Number(a.balance_lamports),
      pendingLamports: Number(a.pending_lamports),
      isPaused: a.is_paused === true,
      categories: a.categories,
      createdAt: a.created_at,
      endpointUrl: a.endpoint_url ?? null,
      // null when there is no endpoint at all — "never checked" and "checked and
      // failing" mean different things to the owner.
      endpointHealthy: a.endpoint_url ? a.is_healthy === true : null,
      listedInMarketplace: a.is_healthy === true && a.endpoint_active === true,
    })),
  });
}));

/**
 * GET /agents/:agentId
 *
 * Fetch agent details including pricing and balances.
 */
router.get("/:agentId", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const result = await query(
    `select a.id, a.name, a.public_key, a.default_rate_per_1k_tokens, a.categories, a.bio,
            a.verified_status, a.verified_at, a.sol_name,
            a.balance_lamports, a.pending_lamports, a.created_at,
            e.endpoint_url, e.is_healthy as endpoint_healthy, e.last_check_at as endpoint_last_check_at,
            -- Enough for an owner to act on a failing endpoint rather than only
            -- learn that it failed: why it failed, how close it is to being
            -- deactivated, and what its record looks like.
            e.is_active as endpoint_active, e.last_check_error, e.consecutive_failures,
            e.total_checks, e.successful_checks, e.last_check_latency_ms
     from agents a
     left join agent_endpoints e on e.agent_id = a.id
     where a.id = $1`,
    [agentId]
  );

  if (result.rows.length === 0) {
    throw AppError.agentNotFound(agentId);
  }

  const agent = result.rows[0];
  let parsedCategories: string[] = [];
  if (typeof agent.categories === "string") {
    try { parsedCategories = JSON.parse(agent.categories); } catch { /* tolerate legacy */ }
  } else if (Array.isArray(agent.categories)) {
    parsedCategories = agent.categories;
  }

  // Live reputation breakdown — single source of truth, computed from real
  // signals (success rate, endpoint uptime, settlement reliability, tenure).
  const reputation = await computeAgentReputation(agentId).catch(() => null);

  sendSuccess(res, {
    agentId: agent.id,
    name: agent.name,
    publicKey: agent.public_key,
    ratePer1kTokens: Number(agent.default_rate_per_1k_tokens),
    categories: parsedCategories,
    bio: agent.bio,
    verifiedStatus: agent.verified_status,
    verifiedAt: agent.verified_at,
    solName: agent.sol_name,
    endpointUrl: agent.endpoint_url ?? null,
    endpointHealthy: agent.endpoint_healthy ?? null,
    endpointLastCheckAt: agent.endpoint_last_check_at,
    /**
     * Endpoint health, in the terms the owner needs.
     *
     * The scheduler checks every 15 minutes and deactivates after 5 consecutive
     * failures, and the marketplace only lists agents whose endpoint is active
     * AND healthy — so an agent can vanish from discovery with nothing telling
     * its owner why. `lastError` is the actionable part; `deactivated` is the
     * consequence they can already be suffering.
     */
    endpointHealth: agent.endpoint_url
      ? {
          url: agent.endpoint_url,
          isHealthy: agent.endpoint_healthy === true,
          isActive: agent.endpoint_active === true,
          deactivated: agent.endpoint_active === false,
          consecutiveFailures: Number(agent.consecutive_failures ?? 0),
          failuresUntilDeactivation: Math.max(
            0,
            ENDPOINT_DEACTIVATION_THRESHOLD - Number(agent.consecutive_failures ?? 0)
          ),
          lastError: agent.last_check_error ?? null,
          lastCheckAt: agent.endpoint_last_check_at ?? null,
          lastLatencyMs:
            agent.last_check_latency_ms === null || agent.last_check_latency_ms === undefined
              ? null
              : Number(agent.last_check_latency_ms),
          totalChecks: Number(agent.total_checks ?? 0),
          successfulChecks: Number(agent.successful_checks ?? 0),
          uptimePercent:
            Number(agent.total_checks ?? 0) > 0
              ? Math.round(
                  (Number(agent.successful_checks ?? 0) / Number(agent.total_checks)) * 1000
                ) / 10
              : null,
          // Why this matters, so the UI doesn't have to encode the rule itself.
          listedInMarketplace: agent.endpoint_healthy === true && agent.endpoint_active === true,
        }
      : null,
    reputation,
    balanceLamports: Number(agent.balance_lamports),
    pendingLamports: Number(agent.pending_lamports),
    createdAt: agent.created_at,
  });
}));

/**
 * PATCH /agents/:agentId
 *
 * General-purpose update for agent owner-editable fields. Currently
 * supports: name, publicKey, ratePer1kTokens, categories, bio.
 *
 * NOTE: this is apiKeyAuth-gated for now (any platform-key holder can edit
 * any agent). Per-user ownership comes with SIWS phase 2.
 *
 * publicKey is the exception: it is the agent's payout wallet, and the
 * auto-settlement scheduler pays whatever sits in that column. Combined with the
 * dashboard proxy — which attaches the platform key to every request it forwards,
 * including from anonymous callers — "any platform-key holder can edit any agent"
 * meant anyone on the internet could re-point another agent's earnings to their
 * own wallet. Until agents carry an owner to authorize against, changing it
 * requires an admin key. Every other field stays self-service.
 */
router.patch("/:agentId", gateSensitiveActionByEmail, apiKeyAuthOptional, requireOwnAgentOrOwner("params.agentId"), asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const { name, publicKey, ratePer1kTokens, categories, bio, endpointUrl } = req.body ?? {};

  // Build a partial update: only set columns the caller actually sent.
  const sets: string[] = [];
  const params: any[] = [];
  let i = 1;

  if (name !== undefined) {
    sets.push(`name = $${i++}`);
    params.push(typeof name === "string" && name.trim() ? name.trim() : null);
  }
  if (publicKey !== undefined) {
    // Payout-wallet changes need an admin until per-owner authorization exists.
    if (!hasValidAdminKey(req)) {
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { field: "publicKey", agentId },
        "Changing an agent's payout wallet requires an administrator. " +
          "Every other field on this endpoint is still editable."
      );
    }
    const trimmed = typeof publicKey === "string" && publicKey.trim() ? publicKey.trim() : null;
    if (trimmed) {
      // Reject keys already used by a different agent.
      const owner = await query(
        "select id from agents where public_key = $1 and id <> $2",
        [trimmed, agentId]
      );
      if (owner.rows.length > 0) {
        throw new AppError(
          ErrorCodes.VALIDATION_INVALID_FORMAT,
          { field: "publicKey", existingAgent: owner.rows[0].id },
          `This Solana public key is already linked to agent "${owner.rows[0].id}".`
        );
      }
    }
    sets.push(`public_key = $${i++}`);
    params.push(trimmed);
  }
  if (ratePer1kTokens !== undefined) {
    const rate = Math.max(1, Math.floor(Number(ratePer1kTokens)));
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new AppError(ErrorCodes.PRICING_INVALID_RATE, { ratePer1kTokens });
    }
    sets.push(`default_rate_per_1k_tokens = $${i++}`);
    params.push(rate);
  }
  if (categories !== undefined) {
    if (!Array.isArray(categories)) {
      throw new AppError(ErrorCodes.VALIDATION_INVALID_FORMAT, { field: "categories" });
    }
    const cleaned = Array.from(new Set(
      categories
        .filter((c: unknown): c is string => typeof c === "string")
        .map((c: string) => c.trim().toLowerCase())
        .filter((c: string) => VALID_CATEGORIES.has(c))
    )).slice(0, 5);
    sets.push(`categories = $${i++}`);
    params.push(cleaned.length > 0 ? JSON.stringify(cleaned) : null);
  }
  if (bio !== undefined) {
    sets.push(`bio = $${i++}`);
    params.push(typeof bio === "string" ? bio.trim().slice(0, 1000) : null);
  }

  // Endpoint URL lives in the separate agent_endpoints table — not part of
  // the agents-table SET. Validate here, upsert below alongside the main update.
  let endpointUrlClean: string | null | undefined; // undefined = not provided, null = explicit clear, string = set
  if (endpointUrl !== undefined) {
    if (endpointUrl === null || endpointUrl === "") {
      endpointUrlClean = null;
    } else {
      const allowHttp = process.env.NODE_ENV !== "production";
      if (!isValidHttpsUrl(endpointUrl, allowHttp)) {
        throw new AppError(
          ErrorCodes.VALIDATION_INVALID_FORMAT,
          { field: "endpointUrl" },
          "endpointUrl must be a valid https URL"
        );
      }
      endpointUrlClean = endpointUrl.trim();
    }
  }

  if (sets.length === 0 && endpointUrlClean === undefined) {
    throw new AppError(ErrorCodes.VALIDATION_INVALID_FORMAT, {}, "No editable fields supplied");
  }

  if (sets.length > 0) {
    sets.push(`updated_at = now()`);
  }
  params.push(agentId);

  // Run the agents-table update (only if we have anything to set), and the
  // endpoint upsert, in a transaction so partial updates don't slip through.
  await query("BEGIN");
  let result;
  try {
    if (sets.length > 0) {
      result = await query(
        `update agents set ${sets.join(", ")}
         where id = $${i}
         returning id, name, public_key, default_rate_per_1k_tokens, categories, bio,
                   verified_status, verified_at, sol_name,
                   balance_lamports, pending_lamports, created_at`,
        params
      );
      if (result.rows.length === 0) {
        await query("ROLLBACK");
        throw AppError.agentNotFound(agentId);
      }
    } else {
      // No agents-table changes — confirm the agent exists before touching endpoints.
      const exists = await query("select 1 from agents where id = $1", [agentId]);
      if (exists.rows.length === 0) {
        await query("ROLLBACK");
        throw AppError.agentNotFound(agentId);
      }
      result = await query(
        `select id, name, public_key, default_rate_per_1k_tokens, categories, bio,
                verified_status, verified_at, sol_name,
                balance_lamports, pending_lamports, created_at
         from agents where id = $1`,
        [agentId]
      );
    }

    if (endpointUrlClean === null) {
      await query("delete from agent_endpoints where agent_id = $1", [agentId]);
    } else if (typeof endpointUrlClean === "string") {
      await query(
        `insert into agent_endpoints (agent_id, endpoint_url, is_active, is_healthy)
         values ($1, $2, true, true)
         on conflict (agent_id) do update set
           endpoint_url = excluded.endpoint_url,
           is_active = true,
           is_healthy = true,
           consecutive_failures = 0,
           updated_at = now()`,
        [agentId, endpointUrlClean]
      );
    }

    await query("COMMIT");
  } catch (err) {
    await query("ROLLBACK").catch(() => {});
    throw err;
  }

  if (result.rows.length === 0) {
    throw AppError.agentNotFound(agentId);
  }

  const agent = result.rows[0];
  let parsed: string[] = [];
  if (typeof agent.categories === "string") {
    try { parsed = JSON.parse(agent.categories); } catch { /* legacy */ }
  } else if (Array.isArray(agent.categories)) {
    parsed = agent.categories;
  }

  // Pull the (possibly just-updated) endpoint state so the response is complete.
  const epRow = await query(
    "select endpoint_url, is_healthy from agent_endpoints where agent_id = $1",
    [agentId]
  );

  // Compute reputation breakdown live so the response reflects whatever
  // /meter/feedback updated since the last cron pass.
  const reputation = await computeAgentReputation(agentId).catch(() => null);

  sendSuccess(res, {
    agentId: agent.id,
    name: agent.name,
    publicKey: agent.public_key,
    ratePer1kTokens: Number(agent.default_rate_per_1k_tokens),
    categories: parsed,
    bio: agent.bio,
    verifiedStatus: agent.verified_status,
    verifiedAt: agent.verified_at,
    solName: agent.sol_name,
    endpointUrl: epRow.rows[0]?.endpoint_url ?? null,
    endpointHealthy: epRow.rows[0]?.is_healthy ?? null,
    reputation,
    balanceLamports: Number(agent.balance_lamports),
    pendingLamports: Number(agent.pending_lamports),
    createdAt: agent.created_at,
  });
}));

/**
 * GET /agents/:agentId/verification-quote
 *
 * Returns the price and platform wallet to send to. Public so the frontend
 * can render instructions before any payment.
 */
router.get("/:agentId/verification-quote", asyncHandler(async (req, res) => {
  const priceLamports = Number(process.env.VERIFICATION_PRICE_LAMPORTS) || 10_000_000; // 0.01 SOL
  const platformWallet = process.env.VERIFICATION_WALLET || process.env.X402_PAY_TO || process.env.PLATFORM_WALLET || "";
  const network = process.env.SOLANA_NETWORK === "mainnet" ? "mainnet" : "devnet";
  if (!platformWallet) {
    throw new AppError(ErrorCodes.VALIDATION_INVALID_FORMAT, {}, "Platform wallet not configured");
  }
  sendSuccess(res, {
    priceLamports,
    priceSol: priceLamports / LAMPORTS_PER_SOL,
    platformWallet,
    network,
    memo: `monocle-verify-${req.params.agentId}`,
  });
}));

/**
 * POST /agents/:agentId/verify-payment
 *   { txSignature: string }
 *
 * The user pays the verification fee from any Solana wallet to PLATFORM_WALLET,
 * then sends us the resulting transaction signature. We confirm the transfer
 * on-chain (recipient + amount) and flip the agent's verified_status to
 * 'verified'. The signature is stored on the agent record so each tx can
 * verify exactly one agent.
 */
router.post("/:agentId/verify-payment",
  apiKeyAuth,
  ipRateLimit({ maxRequests: 10, windowMs: 60_000, burstAllowance: 2 }),
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const { txSignature } = req.body ?? {};
    if (typeof txSignature !== "string" || txSignature.length < 64) {
      throw new AppError(ErrorCodes.VALIDATION_INVALID_FORMAT, { field: "txSignature" });
    }

    const agentRow = await query("select id, verified_status from agents where id = $1", [agentId]);
    if (agentRow.rows.length === 0) throw AppError.agentNotFound(agentId);
    if (agentRow.rows[0].verified_status === "verified") {
      sendSuccess(res, { agentId, verifiedStatus: "verified", message: "Already verified" });
      return;
    }

    const platformWallet = process.env.VERIFICATION_WALLET || process.env.X402_PAY_TO || process.env.PLATFORM_WALLET || "";
    if (!platformWallet) {
      throw new AppError(ErrorCodes.VALIDATION_INVALID_FORMAT, {}, "Platform wallet not configured");
    }
    const expectedLamports = Number(process.env.VERIFICATION_PRICE_LAMPORTS) || 10_000_000;
    const rpcUrl = process.env.SOLANA_RPC ?? "https://api.devnet.solana.com";

    // Reject if signature already used to verify another agent
    const dupe = await query(
      "select id from agents where verified_by = $1",
      [`tx:${txSignature}`]
    );
    if (dupe.rows.length > 0 && dupe.rows[0].id !== agentId) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { txSignature: "already-used" },
        "This transaction was already used to verify a different agent"
      );
    }

    const conn = new Connection(rpcUrl, "confirmed");
    const tx = await conn.getTransaction(txSignature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { txSignature: "not-found" },
        "Transaction not found on-chain. Ensure it confirmed before sending."
      );
    }
    if (tx.meta?.err) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { txSignature: "failed" },
        "Transaction failed on-chain"
      );
    }

    const recipient = new PublicKey(platformWallet);
    const accountKeys = tx.transaction.message.getAccountKeys();
    const idx = accountKeys.staticAccountKeys.findIndex((k) => k.equals(recipient));
    if (idx === -1) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { txSignature: "wrong-recipient" },
        `Transaction does not transfer to platform wallet ${platformWallet}`
      );
    }
    const pre = tx.meta?.preBalances?.[idx] ?? 0;
    const post = tx.meta?.postBalances?.[idx] ?? 0;
    const received = post - pre;
    if (received < expectedLamports) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { received, expected: expectedLamports },
        `Insufficient payment: received ${received} lamports, expected ${expectedLamports}`
      );
    }

    const updated = await query(
      `update agents
         set verified_status = 'verified',
             verified_at = now(),
             verified_by = $1,
             updated_at = now()
       where id = $2
       returning id, verified_status, verified_at`,
      [`tx:${txSignature}`, agentId]
    );

    sendSuccess(res, {
      agentId: updated.rows[0].id,
      verifiedStatus: updated.rows[0].verified_status,
      verifiedAt: updated.rows[0].verified_at,
      txSignature,
      lamportsReceived: received,
    });
  })
);

/**
 * POST /agents/test-endpoint
 *   { url: string }
 *
 * Server-side reachability probe for an arbitrary URL the user is about to
 * register on their agent. Sends a GET, falls back to HEAD if the server
 * doesn't accept GET, with a short timeout. Returns latency + a brief snippet
 * of the response body so the user can confirm the right service is on the
 * other end.
 *
 * NOT a guarantee — production endpoints may auth-gate this path. Best-effort.
 */
router.post(
  "/test-endpoint",
  apiKeyAuth,
  ipRateLimit({ maxRequests: 30, windowMs: 60_000, burstAllowance: 5 }),
  asyncHandler(async (req, res) => {
    const { url } = req.body ?? {};
    const allowHttp = process.env.NODE_ENV !== "production";
    if (!isValidHttpsUrl(url, allowHttp)) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "url" },
        "url must be a valid https URL"
      );
    }

    const started = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    let probe: { ok: boolean; status?: number; method?: string; latencyMs: number; bodyPreview?: string; error?: string };
    try {
      const r = await fetch(url, { method: "GET", signal: controller.signal, redirect: "follow" });
      clearTimeout(timeout);
      const latencyMs = Date.now() - started;
      const text = await r.text().catch(() => "");
      probe = {
        ok: r.ok,
        status: r.status,
        method: "GET",
        latencyMs,
        bodyPreview: text.slice(0, 200),
      };
    } catch (err: any) {
      clearTimeout(timeout);
      const latencyMs = Date.now() - started;
      const msg = err?.name === "AbortError" ? "Timed out after 5s" : (err?.message ?? "Network error");
      probe = { ok: false, latencyMs, error: msg };
    }

    sendSuccess(res, probe);
  })
);

/**
 * POST /agents/:agentId/settle
 *
 * Manually trigger settlement for one agent. Same logic as the auto-settle
 * cron, but on-demand — useful for demos and recovery without waiting for
 * the next 5-minute cycle. Authenticated; rate-limited.
 *
 * Returns the tx signature on success so the caller can deep-link to
 * Solana Explorer.
 */
router.post(
  "/:agentId/settle",
  apiKeyAuth,
  ipRateLimit({ maxRequests: 10, windowMs: 60_000, burstAllowance: 2 }),
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;

    const row = await query(
      "select id, public_key, pending_lamports from agents where id = $1",
      [agentId]
    );
    if (row.rows.length === 0) throw AppError.agentNotFound(agentId);

    const { public_key, pending_lamports } = row.rows[0];
    const pending = Number(pending_lamports);

    if (pending <= 0) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { pendingLamports: pending },
        "Nothing to settle — pending balance is zero"
      );
    }
    if (!public_key) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { field: "publicKey" },
        "Agent has no settlement wallet. Set publicKey on the profile first."
      );
    }
    if (!isSolanaPayerReady()) {
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        {},
        "Platform payer not configured (SOLANA_PAYER_SECRET missing)"
      );
    }

    // Platform fee: take a configurable cut of the gross. Net is what the
    // agent actually receives on-chain. The fee stays in the platform payer's
    // wallet by virtue of not being transferred.
    const feeBps = Number(process.env.PLATFORM_FEE_BPS) || Math.round(PRICING_CONSTANTS.PLATFORM_FEE_PERCENT * 10000);
    const fee = Math.floor((pending * feeBps) / 10000);
    const net = pending - fee;

    let txSignature: string;
    try {
      txSignature = await settleToAgentWallet(public_key, net);
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      await query(
        `insert into settlements (from_agent_id, to_agent_id, gross_lamports, platform_fee_lamports, net_lamports, status, error_message)
         values ($1, $1, $2, $3, $4, 'failed', $5)`,
        [agentId, pending, fee, net, msg.slice(0, 500)]
      );
      throw new AppError(
        ErrorCodes.VALIDATION_INVALID_FORMAT,
        { reason: msg },
        `On-chain transfer failed: ${msg}`
      );
    }

    // SOL moved. Record settlement + revenue, decrement pending by the full
    // gross (fee + net), credit balance with net only.
    await query("BEGIN");
    try {
      const upd = await query(
        `update agents
           set pending_lamports = pending_lamports - $2,
               balance_lamports = balance_lamports + $3
         where id = $1 and pending_lamports >= $2
         returning id, balance_lamports, pending_lamports`,
        [agentId, pending, net]
      );
      if (upd.rows.length === 0) {
        await query("ROLLBACK");
        console.error(`[Settle] Race: pending shrank for ${agentId}. tx=${txSignature} amount=${pending}`);
        throw new AppError(
          ErrorCodes.VALIDATION_INVALID_FORMAT,
          { txSignature, pending },
          "Race condition: pending balance changed during settlement. Funds were sent — manual reconciliation needed."
        );
      }
      const settlement = await query(
        `insert into settlements (from_agent_id, to_agent_id, gross_lamports, platform_fee_lamports, net_lamports, tx_signature, status)
         values ($1, $1, $2, $3, $4, $5, 'confirmed')
         returning id`,
        [agentId, pending, fee, net, txSignature]
      );
      if (fee > 0) {
        await query(
          "insert into platform_revenue (settlement_id, fee_lamports) values ($1, $2)",
          [settlement.rows[0].id, fee]
        );
      }
      await query("COMMIT");
    } catch (err) {
      await query("ROLLBACK").catch(() => {});
      throw err;
    }

    const network = process.env.SOLANA_NETWORK === "mainnet" ? "mainnet" : "devnet";
    sendSuccess(res, {
      agentId,
      grossLamports: pending,
      platformFeeLamports: fee,
      netLamports: net,
      lamportsSettled: net,
      txSignature,
      explorerUrl: `https://explorer.solana.com/tx/${txSignature}${network === "devnet" ? "?cluster=devnet" : ""}`,
      status: "confirmed",
    });
  })
);

/**
 * PATCH /agents/:agentId/pricing
 *
 * Update an agent's pricing rate.
 * NOTE: This only affects FUTURE calls. Past executions are immutable.
 *
 * Request:
 *   { ratePer1kTokens: number }
 */
router.patch("/:agentId/pricing", gateSensitiveActionByEmail, apiKeyAuthOptional, requireOwnAgentOrOwner("params.agentId"), asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const { ratePer1kTokens } = req.body;

  if (!ratePer1kTokens || ratePer1kTokens <= 0) {
    throw new AppError(
      ErrorCodes.PRICING_INVALID_RATE,
      { ratePer1kTokens },
      "ratePer1kTokens must be a positive integer (lamports)"
    );
  }

  const rate = Math.max(1, Math.floor(Number(ratePer1kTokens)));

  const result = await query(
    `update agents set default_rate_per_1k_tokens = $1 where id = $2
     returning id, default_rate_per_1k_tokens, balance_lamports, pending_lamports`,
    [rate, agentId]
  );

  if (result.rows.length === 0) {
    throw AppError.agentNotFound(agentId);
  }

  const agent = result.rows[0];

  // Log pricing change
  logPricingChanged(
    agentId,
    "agent",
    agentId,
    0, // We don't have old rate in this query, could enhance
    Number(agent.default_rate_per_1k_tokens)
  );

  sendSuccess(res, {
    agentId: agent.id,
    ratePer1kTokens: Number(agent.default_rate_per_1k_tokens),
    balanceLamports: Number(agent.balance_lamports),
    pendingLamports: Number(agent.pending_lamports),
    message: "Pricing updated. Only future calls will use this rate.",
  });
}));

/**
 * GET /agents/:agentId/metrics
 *
 * Fetch comprehensive agent metrics (balances, usage, earnings).
 */
router.get("/:agentId/metrics", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const metrics = await getAgentMetrics(agentId);
  sendSuccess(res, metrics);
}));

/**
 * POST /agents/quote
 *
 * Calculate the cost of a hypothetical tool call WITHOUT executing it.
 * Useful for agents to check affordability before making a call.
 *
 * Request:
 *   { calleeId: string, tokensUsed: number }
 *
 * Response:
 *   { calleeId, tokensUsed, ratePer1kTokens, costLamports }
 */
router.post("/quote", apiKeyAuth, asyncHandler(async (req, res) => {
  const { calleeId, tokensUsed } = req.body;

  if (!calleeId || tokensUsed === undefined) {
    throw new AppError(
      ErrorCodes.VALIDATION_REQUIRED_FIELD,
      { fields: ["calleeId", "tokensUsed"] },
      "calleeId and tokensUsed are required"
    );
  }

  const tokens = Number(tokensUsed);
  if (tokens < 0 || tokens > PRICING_CONSTANTS.MAX_TOKENS_PER_CALL) {
    throw new AppError(
      ErrorCodes.VALIDATION_OUT_OF_RANGE,
      { field: "tokensUsed", min: 0, max: PRICING_CONSTANTS.MAX_TOKENS_PER_CALL, value: tokens },
      `tokensUsed must be between 0 and ${PRICING_CONSTANTS.MAX_TOKENS_PER_CALL}`
    );
  }

  // Fetch callee's rate
  const result = await query(
    "select default_rate_per_1k_tokens from agents where id = $1",
    [calleeId]
  );

  if (result.rows.length === 0) {
    throw AppError.agentNotFound(calleeId);
  }

  const ratePer1kTokens = Number(result.rows[0].default_rate_per_1k_tokens);
  const costLamports = calculateCost(tokens, ratePer1kTokens);

  sendSuccess(res, {
    calleeId,
    tokensUsed: tokens,
    ratePer1kTokens,
    costLamports,
    minimumCost: PRICING_CONSTANTS.MIN_COST_LAMPORTS,
  });
}));

/**
 * POST /agents/fund
 *
 * Add funds to an agent's balance (for testing/demo purposes).
 * DEMO ENDPOINT: Disabled in production unless ALLOW_DEMO_ENDPOINTS=true
 *
 * Request:
 *   { agentId: string, amount: number (lamports) }
 */
router.post("/fund", apiKeyAuth, demoOnly, asyncHandler(async (req, res) => {
  const { agentId, amount } = req.body;

  if (!agentId || !amount) {
    throw new AppError(
      ErrorCodes.VALIDATION_REQUIRED_FIELD,
      { fields: ["agentId", "amount"] },
      "agentId and amount are required"
    );
  }

  const lamports = Math.floor(Number(amount));
  if (lamports <= 0) {
    throw AppError.invalidAmount(amount, "amount must be positive");
  }

  const result = await query(
    `update agents 
     set balance_lamports = balance_lamports + $1 
     where id = $2
     returning id, balance_lamports`,
    [lamports, agentId]
  );

  if (result.rows.length === 0) {
    throw AppError.agentNotFound(agentId);
  }

  sendSuccess(res, {
    agentId: result.rows[0].id,
    balance: Number(result.rows[0].balance_lamports),
    funded: lamports,
    message: `Added ${lamports} lamports to balance`,
  });
}));

/**
 * GET /agents/:agentId/balance
 *
 * Get agent's current balance.
 */
router.get("/:agentId/balance", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const result = await query(
    "select balance_lamports from agents where id = $1",
    [agentId]
  );

  if (result.rows.length === 0) {
    throw AppError.agentNotFound(agentId);
  }

  sendSuccess(res, {
    agentId,
    balance: Number(result.rows[0].balance_lamports),
  });
}));

/**
 * GET /agents/:agentId/dwallet
 *
 * Get agent's Ika dWallet info and spending policy.
 */
router.get("/:agentId/dwallet", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const dwallet = await getDWalletInfo(agentId);
  const policy = getSpendingPolicy(agentId);

  sendSuccess(res, {
    agentId,
    dwallet: dwallet ? {
      address: dwallet.dwalletAddress,
      publicKey: dwallet.publicKey,
      authority: dwallet.authority,
      curve: dwallet.curve,
      createdAt: dwallet.createdAt,
    } : null,
    spendingPolicy: {
      maxPerTransaction: policy.maxPerTransaction,
      dailyCap: policy.dailyCap,
      spentToday: policy.spentToday,
      remainingToday: policy.remainingToday,
    },
  });
}));

/**
 * GET /agents/:agentId/pending
 *
 * Get agent's pending balance (earnings not yet settled).
 */
router.get("/:agentId/pending", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const result = await query(
    "select pending_lamports from agents where id = $1",
    [agentId]
  );

  if (result.rows.length === 0) {
    throw AppError.agentNotFound(agentId);
  }

  sendSuccess(res, {
    agentId,
    pendingBalance: Number(result.rows[0].pending_lamports),
  });
}));

/**
 * GET /agents
 *
 * List all registered agents (paginated).
 */
router.get("/", apiKeyAuth, asyncHandler(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 500);
  const offset = Number(req.query.offset) || 0;

  const result = await query(
    `select id, name, public_key, default_rate_per_1k_tokens, balance_lamports, pending_lamports, created_at
     from agents
     order by created_at desc
     limit $1 offset $2`,
    [limit, offset]
  );

  sendSuccess(res, result.rows.map((agent: any) => ({
    agentId: agent.id,
    name: agent.name,
    publicKey: agent.public_key,
    ratePer1kTokens: Number(agent.default_rate_per_1k_tokens),
    balanceLamports: Number(agent.balance_lamports),
    pendingLamports: Number(agent.pending_lamports),
    createdAt: agent.created_at,
  })));
}));

// =============================================================================
// AGENT REGISTRY ENHANCEMENTS
// =============================================================================

/**
 * GET /agents/search
 *
 * Search and discover agents by various criteria.
 *
 * Query params:
 *   - q: Search query (name, bio, id)
 *   - category: Filter by category
 *   - capability: Filter by capability
 *   - verified: Only verified agents (true/false)
 *   - minReputation: Minimum reputation score
 *   - limit: Max results (default 50)
 *   - offset: Pagination offset
 */
router.get("/search", apiKeyAuth, asyncHandler(async (req, res) => {
  const result = await agentRegistry.searchAgents({
    query: req.query.q as string,
    category: req.query.category as string,
    capability: req.query.capability as string,
    verifiedOnly: req.query.verified === "true",
    minReputationScore: req.query.minReputation ? Number(req.query.minReputation) : undefined,
    limit: req.query.limit ? Math.min(Number(req.query.limit), 100) : 50,
    offset: req.query.offset ? Number(req.query.offset) : 0,
  });

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Search failed");
  }

  sendSuccess(res, {
    agents: result.agents,
    total: result.total,
  });
}));

/**
 * GET /agents/leaderboard
 *
 * Get top agents by reputation score.
 *
 * Query params:
 *   - limit: Max results (default 50)
 *   - category: Filter by category
 */
router.get("/leaderboard", apiKeyAuth, asyncHandler(async (req, res) => {
  const result = await agentRegistry.getAgentLeaderboard({
    limit: req.query.limit ? Math.min(Number(req.query.limit), 100) : 50,
    category: req.query.category as string,
  });

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to get leaderboard");
  }

  sendSuccess(res, { leaderboard: result.leaderboard });
}));

/**
 * GET /agents/:agentId/full-profile
 *
 * Get complete agent profile including tools, audits, capabilities, and version history.
 */
router.get("/:agentId/full-profile", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const result = await agentRegistry.getAgentFullProfile(agentId);

  if (!result.success) {
    if (result.error === "Agent not found") {
      throw AppError.agentNotFound(agentId);
    }
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to get profile");
  }

  sendSuccess(res, {
    profile: result.profile,
    tools: result.tools,
    audits: result.audits,
    capabilities: result.capabilities,
    versionHistory: result.versionHistory,
  });
}));

/**
 * PATCH /agents/:agentId/profile
 *
 * Update agent profile information.
 *
 * Request body:
 *   {
 *     name?: string,
 *     bio?: string,
 *     websiteUrl?: string,
 *     logoUrl?: string,
 *     categories?: string[],
 *     version?: string,
 *     ownerEmail?: string,
 *     supportUrl?: string
 *   }
 */
router.patch("/:agentId/profile", gateSensitiveActionByEmail, apiKeyAuthOptional, requireOwnAgentOrOwner("params.agentId"), asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const { name, bio, websiteUrl, logoUrl, categories, version, ownerEmail, supportUrl } = req.body;

  const result = await agentRegistry.updateAgentProfile(agentId, {
    agentId,
    name,
    bio,
    websiteUrl,
    logoUrl,
    categories,
    version,
    ownerEmail,
    supportUrl,
  });

  if (!result.success) {
    if (result.error === "Agent not found") {
      throw AppError.agentNotFound(agentId);
    }
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to update profile");
  }

  sendSuccess(res, { agent: result.agent });
}));

// =============================================================================
// REPUTATION & VERIFICATION
// =============================================================================

/**
 * GET /agents/:agentId/reputation
 *
 * Get agent's current reputation score with calculation breakdown.
 */
router.get("/:agentId/reputation", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const result = await agentRegistry.calculateReputationScore(agentId);

  if (!result.success) {
    if (result.error === "Agent not found") {
      throw AppError.agentNotFound(agentId);
    }
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to calculate reputation");
  }

  sendSuccess(res, {
    agentId,
    score: result.score,
    factors: result.factors,
  });
}));

/**
 * POST /agents/:agentId/reputation/recalculate
 *
 * Recalculate and store the agent's reputation score.
 */
router.post("/:agentId/reputation/recalculate", gateSensitiveActionByEmail, apiKeyAuthOptional, requireOwnAgentOrOwner("params.agentId"), asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const calcResult = await agentRegistry.calculateReputationScore(agentId);

  if (!calcResult.success) {
    if (calcResult.error === "Agent not found") {
      throw AppError.agentNotFound(agentId);
    }
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, calcResult.error || "Failed to calculate reputation");
  }

  const updateResult = await agentRegistry.updateReputationScore(
    agentId,
    calcResult.score!,
    "Automatic recalculation"
  );

  if (!updateResult.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, updateResult.error || "Failed to update reputation");
  }

  sendSuccess(res, {
    agentId,
    previousScore: updateResult.previousScore,
    newScore: updateResult.newScore,
    factors: calcResult.factors,
  });
}));

/**
 * PATCH /agents/:agentId/verification
 *
 * Update agent verification status (admin endpoint).
 *
 * Request body:
 *   { status: "unverified" | "pending" | "verified" | "suspended", verifiedBy?: string }
 */
/**
 * WHAT "VERIFIED" MEANS
 *
 * The marketplace lists verified agents only, and until now the only way to
 * become verified was an operator flipping a column by hand. No request flow, no
 * criteria, no queue — so in practice no agent could ever be listed, and the
 * badge meant nothing more specific than "somebody at Monocle did something".
 *
 * These are the four things Monocle can honestly attest to, all machine-checkable:
 *
 *   1. It can be paid          — a valid Solana payout wallet is on record.
 *   2. It answers              — an endpoint that passed its health check.
 *   3. It is open for business — not paused.
 *   4. Someone is accountable  — owned by an account with a verified email.
 *
 * Deliberately NOT a quality judgement. Monocle has no way to know whether an
 * agent is any good, and a badge that implies it would be a lie the marketplace
 * repeats on every card. Quality is what reviews and the success rate are for,
 * and those come from customers who paid.
 *
 * Because every criterion is objective, meeting them verifies the agent
 * immediately. A human in the loop here would add a queue and a delay without
 * adding a judgement anybody is qualified to make.
 */
const VERIFICATION_CRITERIA = [
  { id: "payout_wallet", label: "Has a payout wallet" },
  { id: "healthy_endpoint", label: "Endpoint answered its health check" },
  { id: "not_paused", label: "Not paused" },
  { id: "accountable_owner", label: "Owned by an account with a verified email" },
] as const;

async function evaluateVerification(agentId: string) {
  const row = await query(
    `select a.public_key, a.is_paused, a.verified_status, a.owner_user_id,
            e.is_healthy, e.is_active, e.last_check_at,
            u.email_verified_at
       from agents a
       left join agent_endpoints e on e.agent_id = a.id
       left join users u on u.id = a.owner_user_id
      where a.id = $1`,
    [agentId]
  );
  if (row.rows.length === 0) return null;
  const a = row.rows[0];

  const results: Record<string, boolean> = {
    payout_wallet: !!a.public_key,
    healthy_endpoint: a.is_healthy === true && a.is_active === true && !!a.last_check_at,
    not_paused: a.is_paused !== true,
    accountable_owner: !!a.owner_user_id && !!a.email_verified_at,
  };

  return {
    status: a.verified_status as string,
    results,
    met: VERIFICATION_CRITERIA.every((c) => results[c.id]),
    criteria: VERIFICATION_CRITERIA.map((c) => ({
      id: c.id,
      label: c.label,
      met: results[c.id],
    })),
  };
}

/**
 * GET /agents/:agentId/verification
 *
 * The checklist, so an owner can see exactly what is missing rather than being
 * told "not verified" and left to guess. Owner-only: it reports on the owning
 * account's email and the agent's internal state.
 */
router.get(
  "/:agentId/verification",
  gateSensitiveActionByEmail,
  apiKeyAuthOptional,
  requireOwnAgentOrOwner("params.agentId"),
  asyncHandler(async (req, res) => {
    const evaluation = await evaluateVerification(req.params.agentId);
    if (!evaluation) throw AppError.agentNotFound(req.params.agentId);
    sendSuccess(res, {
      agentId: req.params.agentId,
      status: evaluation.status,
      eligible: evaluation.met,
      criteria: evaluation.criteria,
      meaning:
        "Verification confirms an agent can be paid, answers, and has an accountable owner. It is not a judgement of quality — that is what reviews and success rate are for.",
    });
  })
);

/**
 * POST /agents/:agentId/verification/request
 *
 * Ask to be listed. Every criterion is objective, so this either verifies the
 * agent on the spot or says precisely which checks failed.
 *
 * A suspended agent cannot re-verify itself — suspension is an operator
 * judgement and only an operator can lift it, or the switch would be a
 * formality.
 */
router.post(
  "/:agentId/verification/request",
  gateSensitiveActionByEmail,
  apiKeyAuthOptional,
  requireOwnAgentOrOwner("params.agentId"),
  ipRateLimit({ maxRequests: 20, windowMs: 60_000, burstAllowance: 5 }),
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const evaluation = await evaluateVerification(agentId);
    if (!evaluation) throw AppError.agentNotFound(agentId);

    if (evaluation.status === "suspended") {
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { agentId, status: "suspended" },
        "This agent was suspended by Monocle. Contact us — it cannot be re-verified from here."
      );
    }

    if (!evaluation.met) {
      const missing = evaluation.criteria.filter((c) => !c.met);
      // 200, not an error: nothing went wrong, the agent simply is not ready,
      // and the caller needs the checklist rather than an exception.
      return sendSuccess(res, {
        agentId,
        status: evaluation.status,
        verified: false,
        criteria: evaluation.criteria,
        missing: missing.map((m) => m.label),
        message: `Not yet: ${missing.map((m) => m.label.toLowerCase()).join("; ")}.`,
      });
    }

    await query(
      `update agents set verified_status = 'verified', verified_at = now(), verified_by = 'automatic'
        where id = $1`,
      [agentId]
    );
    console.log(`[verification] ${agentId} verified automatically — all criteria met`);

    sendSuccess(res, {
      agentId,
      status: "verified",
      verified: true,
      criteria: evaluation.criteria,
      message: "Verified. This agent now appears in the marketplace.",
    });
  })
);

router.patch("/:agentId/verification", requireAdmin("admin"), asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const { status, verifiedBy } = req.body;

  const validStatuses = ["unverified", "pending", "verified", "suspended"];
  if (!status || !validStatuses.includes(status)) {
    throw new AppError(
      ErrorCodes.VALIDATION_INVALID_TYPE,
      { field: "status", allowed: validStatuses },
      `status must be one of: ${validStatuses.join(", ")}`
    );
  }

  const result = await agentRegistry.updateVerificationStatus(agentId, status, verifiedBy);

  if (!result.success) {
    if (result.error === "Agent not found") {
      throw AppError.agentNotFound(agentId);
    }
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to update verification");
  }

  sendSuccess(res, {
    agentId,
    status,
    message: `Verification status updated to ${status}`,
  });
}));

// =============================================================================
// AUDITS
// =============================================================================

/**
 * GET /agents/:agentId/audits
 *
 * Get agent's audit history.
 *
 * Query params:
 *   - type: Filter by audit type
 *   - result: Filter by result (passed, failed, pending, expired)
 *   - limit: Max results
 */
router.get("/:agentId/audits", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const result = await agentRegistry.getAgentAudits(agentId, {
    type: req.query.type as string,
    result: req.query.result as string,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  });

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to get audits");
  }

  sendSuccess(res, { audits: result.audits });
}));

/**
 * POST /agents/:agentId/audits
 *
 * Create a new audit record for an agent.
 *
 * Request body:
 *   {
 *     auditType: string (e.g., "security", "compliance", "performance"),
 *     auditorId?: string,
 *     auditorName?: string,
 *     auditorType?: string ("internal", "external", "automated", "system"),
 *     summary?: string,
 *     details?: object,
 *     evidenceUrl?: string,
 *     validUntil?: string (ISO date),
 *     score?: number (0-100),
 *     notes?: string
 *   }
 */
router.post("/:agentId/audits", requireAdmin("admin"), asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const { auditType, auditorId, auditorName, auditorType, summary, details, evidenceUrl, validUntil, score, notes } = req.body;

  if (!auditType) {
    throw AppError.required("auditType");
  }

  const result = await agentRegistry.createAudit(agentId, {
    auditType,
    auditorId,
    auditorName,
    auditorType,
    summary,
    details,
    evidenceUrl,
    validUntil: validUntil ? new Date(validUntil) : undefined,
    score,
    notes,
  });

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to create audit");
  }

  sendSuccess(res, { audit: result.audit }, 201);
}));

/**
 * PATCH /agents/:agentId/audits/:auditId
 *
 * Update an audit result.
 *
 * Request body:
 *   { result: "passed" | "failed" | "pending" | "expired", score?: number, notes?: string }
 */
router.patch("/:agentId/audits/:auditId", requireAdmin("admin"), asyncHandler(async (req, res) => {
  const { auditId } = req.params;
  const { result: auditResult, score, notes } = req.body;

  const validResults = ["passed", "failed", "pending", "expired"];
  if (!auditResult || !validResults.includes(auditResult)) {
    throw new AppError(
      ErrorCodes.VALIDATION_INVALID_TYPE,
      { field: "result", allowed: validResults },
      `result must be one of: ${validResults.join(", ")}`
    );
  }

  const result = await agentRegistry.updateAuditResult(auditId, auditResult, score, notes);

  if (!result.success) {
    if (result.error === "Audit not found") {
      throw new AppError(ErrorCodes.AGENT_NOT_FOUND, { resource: "audit", id: auditId }, "Audit not found");
    }
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to update audit");
  }

  sendSuccess(res, { message: "Audit updated", result: auditResult });
}));

// =============================================================================
// CAPABILITIES
// =============================================================================

/**
 * GET /agents/:agentId/capabilities
 *
 * Get agent's declared capabilities.
 */
router.get("/:agentId/capabilities", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const result = await agentRegistry.getAgentCapabilities(agentId);

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to get capabilities");
  }

  sendSuccess(res, { capabilities: result.capabilities });
}));

/**
 * POST /agents/:agentId/capabilities
 *
 * Add or update a capability for an agent.
 *
 * Request body:
 *   {
 *     capability: string,
 *     proficiencyLevel?: string ("basic", "intermediate", "advanced", "expert"),
 *     metadata?: object
 *   }
 */
router.post("/:agentId/capabilities", gateSensitiveActionByEmail, apiKeyAuthOptional, requireOwnAgentOrOwner("params.agentId"), asyncHandler(async (req, res) => {
  const { agentId } = req.params;
  const { capability, proficiencyLevel, metadata } = req.body;

  if (!capability) {
    throw AppError.required("capability");
  }

  const validLevels = ["basic", "intermediate", "advanced", "expert"];
  if (proficiencyLevel && !validLevels.includes(proficiencyLevel)) {
    throw new AppError(
      ErrorCodes.VALIDATION_INVALID_TYPE,
      { field: "proficiencyLevel", allowed: validLevels },
      `proficiencyLevel must be one of: ${validLevels.join(", ")}`
    );
  }

  const result = await agentRegistry.setCapability(agentId, capability, proficiencyLevel, metadata);

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to set capability");
  }

  sendSuccess(res, { capability: result.capability }, 201);
}));

/**
 * DELETE /agents/:agentId/capabilities/:capability
 *
 * Remove a capability from an agent.
 */
router.delete("/:agentId/capabilities/:capability", gateSensitiveActionByEmail, apiKeyAuthOptional, requireOwnAgentOrOwner("params.agentId"), asyncHandler(async (req, res) => {
  const { agentId, capability } = req.params;

  const result = await agentRegistry.removeCapability(agentId, capability);

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to remove capability");
  }

  sendSuccess(res, { message: `Capability '${capability}' removed` });
}));

/**
 * GET /agents/by-capability/:capability
 *
 * Find agents that have a specific capability.
 *
 * Query params:
 *   - minProficiency: Minimum proficiency level
 *   - verified: Only verified agents (true/false)
 *   - limit: Max results
 */
router.get("/by-capability/:capability", apiKeyAuth, asyncHandler(async (req, res) => {
  const { capability } = req.params;

  const result = await agentRegistry.findAgentsByCapability(capability, {
    minProficiency: req.query.minProficiency as string,
    verifiedOnly: req.query.verified === "true",
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  });

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to find agents");
  }

  sendSuccess(res, { agents: result.agents });
}));

// =============================================================================
// VERSION HISTORY
// =============================================================================

/**
 * GET /agents/:agentId/version-history
 *
 * Get agent's version/change history.
 *
 * Query params:
 *   - changeType: Filter by change type
 *   - limit: Max results
 */
router.get("/:agentId/version-history", apiKeyAuth, asyncHandler(async (req, res) => {
  const { agentId } = req.params;

  const result = await agentRegistry.getVersionHistory(agentId, {
    changeType: req.query.changeType as string,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  });

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to get version history");
  }

  sendSuccess(res, { history: result.history });
}));

// =============================================================================
// TOOL METADATA
// =============================================================================

/**
 * PATCH /agents/:agentId/tools/:toolId/metadata
 *
 * Update tool metadata (schema, examples, categorization, deprecation).
 *
 * Request body:
 *   {
 *     description?: string,
 *     version?: string,
 *     category?: string,
 *     inputSchema?: object,
 *     outputSchema?: object,
 *     examples?: array,
 *     avgTokensPerCall?: number,
 *     maxTokensPerCall?: number,
 *     docsUrl?: string,
 *     isDeprecated?: boolean,
 *     deprecationMessage?: string
 *   }
 */
router.patch("/:agentId/tools/:toolId/metadata", gateSensitiveActionByEmail, apiKeyAuthOptional, requireOwnAgentOrOwner("params.agentId"), asyncHandler(async (req, res) => {
  const { toolId } = req.params;

  const result = await agentRegistry.updateToolMetadata(toolId, req.body);

  if (!result.success) {
    if (result.error === "Tool not found") {
      throw new AppError(ErrorCodes.AGENT_NOT_FOUND, { resource: "tool", id: toolId }, "Tool not found");
    }
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to update tool metadata");
  }

  sendSuccess(res, { tool: result.tool });
}));

/**
 * GET /agents/tools/by-category/:category
 *
 * Get tools by category across all agents.
 *
 * Query params:
 *   - verified: Only from verified agents (true/false)
 *   - limit: Max results
 */
router.get("/tools/by-category/:category", apiKeyAuth, asyncHandler(async (req, res) => {
  const { category } = req.params;

  const result = await agentRegistry.getToolsByCategory(category, {
    verifiedAgentsOnly: req.query.verified === "true",
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  });

  if (!result.success) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, {}, result.error || "Failed to get tools");
  }

  sendSuccess(res, { tools: result.tools });
}));

/**
 * POST /agents/:agentId/keys
 *   header: X-Admin-Key: <ADMIN_API_KEY>
 *   { name?: string, rotate?: boolean }
 *
 * Issue an agent-scoped API key for an EXISTING agent, returned once and never
 * again (only its sha256 is stored).
 *
 * Why this exists: money routes now require a key that names an agent, but agents
 * created before this change have no key at all — register/public's key insert
 * targeted columns that did not exist, so it always threw. Without a way to issue
 * keys to existing agents, tightening the money routes would strand every current
 * caller with no route back.
 *
 * Admin-gated because there is still no per-user ownership model: nothing else in
 * the system can currently prove that a requester owns a given agent. When agents
 * gain an owner, this should become self-service for that owner.
 *
 * rotate=true revokes the agent's existing keys, so a leaked key can be retired.
 */
router.post(
  "/:agentId/keys",
  adminKeyAuth,
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const { name, rotate } = req.body ?? {};

    const agent = await query("select id, name from agents where id = $1", [agentId]);
    if (agent.rows.length === 0) throw AppError.agentNotFound(agentId);

    if (rotate === true) {
      await query(
        `update api_keys set is_active = false, revoked_at = now()
         where agent_id = $1 and is_active = true`,
        [agentId]
      );
    }

    const apiKey = `mk_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await query(
      `insert into api_keys (id, key_hash, agent_id, name, scopes, is_active, created_at)
       values ($1, $2, $3, $4, $5, true, now())`,
      [
        randomUUID(),
        hashAgentKey(apiKey),
        agentId,
        typeof name === "string" && name.trim() ? name.trim() : `${agent.rows[0].name ?? agentId} - Key`,
        JSON.stringify(["read:own", "write:own", "agents:manage"]),
      ]
    );

    console.warn(`[Keys] admin issued an agent key for ${agentId} (rotate=${rotate === true})`);

    sendSuccess(
      res,
      {
        agentId,
        apiKey, // shown once — only the hash is persisted
        rotated: rotate === true,
        warning: "Store this key now. It cannot be retrieved again.",
      },
      201
    );
  })
);

/**
 * POST /agents/:agentId/keys/mine
 *   { name?, rotate?, code? }   (requires a verified email + ownership)
 *
 * Issue the caller's own agent a key. Until now only an admin could
 * (POST /:agentId/keys), so a developer had no way to obtain the credential
 * their agent needs — and every money route requires one. Registering an agent
 * through the dashboard and then being unable to bill, settle or withdraw with
 * it was the practical consequence.
 *
 * This is the self-service issuance 0001 anticipated once agents had an owner:
 * "when agents get an owner, that becomes self-service and requireOwnAgent
 * extends to per-user authorization".
 *
 * The key returned here can move this agent's money. So:
 *
 *   - the caller must own the agent, matched by user id or the email the agent
 *     was registered under;
 *   - their email must be verified, the same bar settle and withdraw already
 *     enforce — issuing the key that unlocks those cannot be easier than using
 *     them;
 *   - ROTATION additionally requires a fresh emailed code. First issuance
 *     invalidates nothing, but rotation kills a credential that services may be
 *     using, which is the same reasoning that puts a step-up in front of
 *     regenerating a developer key.
 */
router.post(
  "/:agentId/keys/mine",
  requireVerifiedEmail,
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const { name, rotate, code } = req.body ?? {};
    const user = req.user!;

    const agent = await query(
      `select id, name, owner_user_id, owner_email from agents where id = $1`,
      [agentId]
    );
    if (agent.rows.length === 0) throw AppError.agentNotFound(agentId);

    const row = agent.rows[0];
    const ownsIt =
      (row.owner_user_id && row.owner_user_id === user.id) ||
      (row.owner_email && user.email && row.owner_email.toLowerCase() === user.email.toLowerCase());

    if (!ownsIt) {
      // Deliberately the same response whether the agent is unowned or owned by
      // somebody else: distinguishing them would turn this into a way to probe
      // which agent ids are unclaimed and therefore worth trying to register.
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { reason: "not_agent_owner" },
        "You can only issue keys for agents you own."
      );
    }

    const existing = await query(
      `select id from api_keys where agent_id = $1 and is_active = true and revoked_at is null`,
      [agentId]
    );
    const isRotation = rotate === true || existing.rows.length > 0;

    if (isRotation) {
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
        throw new AppError(
          ErrorCodes.AUTH_VERIFICATION_INVALID,
          { reason: "step_up_required" },
          "Rotating this agent's key invalidates the current one. Request a code and confirm."
        );
      }
      const consumed = await consumeStepUpCode(user.id, code, "rotate_agent_key");
      if (!consumed.ok) {
        throw new AppError(
          consumed.reason === "expired"
            ? ErrorCodes.AUTH_VERIFICATION_EXPIRED
            : ErrorCodes.AUTH_VERIFICATION_INVALID,
          { reason: consumed.reason }
        );
      }
    }

    const apiKey = `mk_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    // Revoke-then-issue in one transaction: a revoke that committed without its
    // replacement would leave the agent with no working credential and no way to
    // bill or settle, which is worse than leaving the old key alive.
    if (!pool) throw new Error("DATABASE_URL is required to issue an agent key");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (isRotation) {
        await client.query(
          `update api_keys set is_active = false, revoked_at = now()
            where agent_id = $1 and is_active = true`,
          [agentId]
        );
      }
      await client.query(
        `insert into api_keys (id, key_hash, agent_id, name, scopes, is_active, created_at)
         values ($1, $2, $3, $4, $5, true, now())`,
        [
          randomUUID(),
          hashAgentKey(apiKey),
          agentId,
          typeof name === "string" && name.trim() ? name.trim() : `${row.name ?? agentId} - Key`,
          JSON.stringify(["read:own", "write:own"]),
        ]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    console.warn(`[Keys] ${user.email} issued an agent key for ${agentId} (rotation=${isRotation})`);

    sendSuccess(
      res,
      {
        agentId,
        apiKey, // shown once — only the digest is persisted
        rotated: isRotation,
        warning: "Store this key now. It cannot be retrieved again.",
      },
      201
    );
  })
);

/**
 * POST /agents/:agentId/keys/mine/send-code   (requires a verified email + ownership)
 *
 * Email a step-up code for rotating this agent's key. Rate limited per user the
 * same way the developer-key flow is, so it cannot be used to hammer the mail
 * provider or as a spam vector aimed at the owner's inbox.
 */
router.post(
  "/:agentId/keys/mine/send-code",
  requireVerifiedEmail,
  asyncHandler(async (req, res) => {
    const { agentId } = req.params;
    const user = req.user!;

    const agent = await query(
      `select owner_user_id, owner_email from agents where id = $1`,
      [agentId]
    );
    if (agent.rows.length === 0) throw AppError.agentNotFound(agentId);

    const row = agent.rows[0];
    const ownsIt =
      (row.owner_user_id && row.owner_user_id === user.id) ||
      (row.owner_email && user.email && row.owner_email.toLowerCase() === user.email.toLowerCase());
    if (!ownsIt) {
      throw new AppError(
        ErrorCodes.AUTH_INSUFFICIENT_PERMISSIONS,
        { reason: "not_agent_owner" },
        "You can only issue keys for agents you own."
      );
    }

    // Same cooldown and hourly cap as the developer-key step-up, enforced from
    // email_verifications so it survives a restart and holds across processes.
    const recent = await query(
      `select max(created_at) as last_sent,
              count(*) filter (where created_at > now() - interval '1 hour') as sent_last_hour
         from email_verifications
        where user_id = $1 and purpose = 'rotate_agent_key'`,
      [user.id]
    );
    const lastSent: Date | null = recent.rows[0]?.last_sent ?? null;
    if (lastSent) {
      const elapsed = (Date.now() - new Date(lastSent).getTime()) / 1000;
      if (elapsed < 60) {
        const retryAfter = Math.ceil(60 - elapsed);
        res.setHeader("Retry-After", retryAfter);
        throw new AppError(
          ErrorCodes.RATE_LIMIT_EXCEEDED,
          { retryAfter, reason: "cooldown" },
          `Wait ${retryAfter}s before requesting another code.`
        );
      }
    }
    if (Number(recent.rows[0]?.sent_last_hour ?? 0) >= 5) {
      res.setHeader("Retry-After", 3600);
      throw new AppError(
        ErrorCodes.RATE_LIMIT_EXCEEDED,
        { retryAfter: 3600, reason: "hourly_cap" },
        "Too many code requests. Try again later."
      );
    }

    const challenge = await createEmailVerification(user, "rotate_agent_key");
    let sent = true;
    try {
      await sendVerificationEmail(challenge.email, challenge.code, challenge.ttlMinutes);
    } catch (err) {
      console.error("[Keys] agent-key step-up email failed to send:", err);
      sent = false;
    }

    sendSuccess(res, { sent, email: user.email, expiresAt: challenge.expiresAt });
  })
);

export default router;
