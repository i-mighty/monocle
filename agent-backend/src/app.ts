import "dotenv/config";
import express, { Router } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import path from "path";
import fs from "fs";
import auth from "./routes/auth";
import identity from "./routes/identity";
import meter from "./routes/meter";
import payments from "./routes/payments";
import analytics from "./routes/analytics";
import agents from "./routes/agents";
import pricing from "./routes/pricing";
import x402 from "./routes/x402";
import messaging from "./routes/messaging";
import economics from "./routes/economics";
import reputation from "./routes/reputation";
import simulation from "./routes/simulation";
import webhooks from "./routes/webhooks";
import antiAbuse from "./routes/antiAbuse";
import budget from "./routes/budget";
import activity from "./routes/activity";
import apiKeys from "./routes/apiKeys";
import deposits from "./routes/deposits";
import chat from "./routes/chat";
import x402Feed from "./routes/x402Feed";
import orchestrate from "./routes/orchestrate";
import wallet from "./routes/wallet";
import arena from "./routes/arena";
import admin from "./routes/admin";
import { getArena } from "./arena/engine";
import { requestIdMiddleware, errorHandler, notFoundHandler } from "./errors";
import { getDemoStatus } from "./middleware/demoOnly";
import { rateLimit, ipRateLimit, slowDown } from "./middleware/rateLimit";
import { cacheControl } from "./middleware/cacheControl";
import { enforceProductionRequirements, isProduction } from "./middleware/requireProduction";
import {
  runVerificationJob,
  disableUnhealthyAgents,
  ENDPOINT_DEACTIVATION_THRESHOLD,
} from "./services/endpointVerifyService";
import { query } from "./db/client";
import { PRICING_CONSTANTS } from "./services/pricingService";
import { x402ProtectMiddleware, x402Enabled } from "./middleware/x402Official";
import { settleToAgentWallet, isSolanaPayerReady } from "./services/solanaService";
import { recomputeAllReputations } from "./services/reputationEngine";

// =============================================================================
// PRODUCTION ENVIRONMENT VALIDATION
// =============================================================================
// Fail fast if production environment is misconfigured
enforceProductionRequirements();

const app = express();

// Security headers (CSP, HSTS, X-Frame-Options, etc.)
app.use(helmet({
  // Disable CSP by default — APIs don't render HTML, and a wrong CSP can
  // break embedded resources. Re-enable per-route if any HTML is served.
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));

// CORS: explicit allowlist. Set CORS_ORIGINS=comma,separated,urls to add more.
const corsAllowlist = [
  "https://diligent-education-production-aede.up.railway.app",
  ...((process.env.CORS_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean)),
  ...(isProduction() ? [] : ["http://localhost:3000", "http://127.0.0.1:3000"]),
];
app.use(cors({
  origin(origin, cb) {
    // Allow same-origin / non-browser requests (Postman, curl) which send no Origin
    if (!origin) return cb(null, true);
    if (corsAllowlist.includes(origin)) return cb(null, true);
    return cb(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
}));

app.use(express.json());
app.use(cookieParser());
app.use(requestIdMiddleware);

// =============================================================================
// GLOBAL SECURITY MIDDLEWARE
// =============================================================================

// IP-based rate limiting for all requests (DoS protection)
app.use(ipRateLimit({ maxRequests: 100, burstAllowance: 20, windowMs: 60000 }));

// Slow down excessive requests instead of hard blocking
app.use(slowDown(50, 200));

// =============================================================================
// API VERSION 1
// =============================================================================
const v1 = Router();

// Declare cacheability before ANY router, including auth.
//
// This sat below v1.use("/auth") at first, so every auth response — /me among
// them, which returns the signed-in user — went out with no Cache-Control at
// all and was left to whatever heuristic a CDN or browser applied. Caching is a
// property of the response, so it has to be decided before anything can answer.
// See middleware/cacheControl.
v1.use(cacheControl);

// Auth endpoints are mounted BEFORE the API-key rate limiter and x402 guard:
// signing in must not require already-being-signed-in. The auth router has
// its own IP-based limiter sized for SIWS traffic.
v1.use("/auth", auth);

// Apply per-key rate limiting to authenticated routes
v1.use(rateLimit());

// x402 payment protection (returns 402 for configured routes if no payment header)
v1.use(x402ProtectMiddleware);

v1.use("/identity", identity);
v1.use("/meter", meter);
v1.use("/payments", payments);
v1.use("/dashboard", analytics);
v1.use("/agents", agents);
v1.use("/pricing", pricing);
v1.use("/x402", x402);
v1.use("/x402-feed", x402Feed);
v1.use("/messaging", messaging);
v1.use("/economics", economics);
v1.use("/reputation", reputation);
v1.use("/simulation", simulation);
v1.use("/webhooks", webhooks);
v1.use("/anti-abuse", antiAbuse);
v1.use("/budget", budget);
v1.use("/activity", activity);
v1.use("/api-keys", apiKeys);
v1.use("/deposits", deposits);
v1.use("/chat", chat);
v1.use("/orchestrate", orchestrate);
v1.use("/wallet", wallet);
v1.use("/arena", arena);
// Operator console — see routes/admin.ts. Every route inside is role-gated.
v1.use("/admin", admin);

// Mount v1 API
app.use("/v1", v1);

// =============================================================================
// BACKWARD COMPATIBILITY (Deprecated - use /v1/ prefix)
// =============================================================================
// These routes will be removed in a future version
const deprecationWarning = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  res.setHeader("X-API-Deprecation-Warning", "This endpoint is deprecated. Please use /v1/ prefix.");
  res.setHeader("X-API-Sunset-Date", "2026-06-01");
  next();
};

app.use("/identity", deprecationWarning, identity);
app.use("/meter", deprecationWarning, meter);
app.use("/payments", deprecationWarning, payments);
app.use("/dashboard", deprecationWarning, analytics);
app.use("/agents", deprecationWarning, agents);
app.use("/pricing", deprecationWarning, pricing);
app.use("/x402", deprecationWarning, x402);
app.use("/messaging", deprecationWarning, messaging);
app.use("/economics", deprecationWarning, economics);
app.use("/reputation", deprecationWarning, reputation);
app.use("/simulation", deprecationWarning, simulation);
app.use("/webhooks", deprecationWarning, webhooks);
app.use("/anti-abuse", deprecationWarning, antiAbuse);
app.use("/budget", deprecationWarning, budget);
app.use("/activity", deprecationWarning, activity);

// =============================================================================
// HEALTH CHECK
// =============================================================================
app.get("/health", async (req, res) => {
  const checks: Record<string, { status: string; latencyMs?: number }> = {};
  
  // Database check
  const dbStart = Date.now();
  try {
    await query("SELECT 1");
    checks.database = { status: "healthy", latencyMs: Date.now() - dbStart };
  } catch {
    checks.database = { status: "unhealthy", latencyMs: Date.now() - dbStart };
  }

  const allHealthy = Object.values(checks).every(c => c.status === "healthy");
  
  res.status(allHealthy ? 200 : 503).json({
    status: allHealthy ? "healthy" : "degraded",
    timestamp: new Date().toISOString(),
    version: "1.0.0",
    checks,
  });
});

// =============================================================================
// API INFO
// =============================================================================
app.get("/", (req, res) => {
  const demoStatus = getDemoStatus();
  res.json({
    name: "AgentPay API",
    version: "1.0.0",
    currentVersion: "v1",
    endpoints: {
      v1: "/v1",
      openapi: "/openapi.yaml",
      docs: "/docs",
      demoStatus: "/demo-status",
    },
    demoEndpoints: demoStatus.demoEndpointsEnabled,
    environment: demoStatus.environment,
    documentation: "https://docs.agentpay.dev",
  });
});

// Demo endpoints status
app.get("/demo-status", (req, res) => {
  res.json(getDemoStatus());
});

// OpenAPI spec endpoint
app.get("/openapi.yaml", (req, res) => {
  const specPath = path.join(__dirname, "..", "openapi.yaml");
  if (fs.existsSync(specPath)) {
    res.setHeader("Content-Type", "text/yaml");
    res.sendFile(specPath);
  } else {
    res.status(404).json({ error: "OpenAPI spec not found" });
  }
});

// OpenAPI JSON endpoint
app.get("/openapi.json", async (req, res) => {
  try {
    const specPath = path.join(__dirname, "..", "openapi.yaml");
    const yaml = fs.readFileSync(specPath, "utf-8");
    // Simple YAML to JSON conversion for basic OpenAPI
    const lines = yaml.split("\n");
    res.setHeader("Content-Type", "application/json");
    res.json({ message: "Use /openapi.yaml for full spec", specAvailable: true });
  } catch {
    res.status(404).json({ error: "OpenAPI spec not found" });
  }
});

// Error handling (must be last)
app.use(notFoundHandler);
app.use(errorHandler);

const port = process.env.PORT || 3001;
app.listen(port, () => {
  const mode = isProduction() ? "PRODUCTION" : "DEVELOPMENT";
  const dbStatus = process.env.DATABASE_URL ? "CONNECTED" : "MOCK MODE";
  
  console.log(`\n========================================`);
  console.log(`  AgentPay API Server`);
  console.log(`  Mode: ${mode}`);
  console.log(`  Database: ${dbStatus}`);
  console.log(`  Port: ${port}`);
  console.log(`  x402: ${x402Enabled ? "ENABLED" : "DISABLED (set X402_PAY_TO)"}`);
  console.log(`========================================`);
  console.log(`  API v1:      http://localhost:${port}/v1/...`);
  console.log(`  Health:      http://localhost:${port}/health`);
  console.log(`  Demo Status: http://localhost:${port}/demo-status`);
  if (!isProduction()) {
    console.log(`\n  ⚠️  Running in development mode`);
    console.log(`  ⚠️  Demo endpoints enabled`);
    if (!process.env.DATABASE_URL) {
      console.log(`  ⚠️  Using mock database (set DATABASE_URL for real DB)`);
    }
  }
  console.log(`========================================\n`);

  // ==========================================================================
  // SCHEDULED JOBS
  // ==========================================================================

  // Endpoint health verification - runs every 15 minutes
  const VERIFICATION_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
  // Consecutive failures before auto-disable. Shared with routes/agents.ts, which
  // tells an owner how many checks remain before their agent is delisted.
  const DISABLE_THRESHOLD = ENDPOINT_DEACTIVATION_THRESHOLD;

  if (process.env.DATABASE_URL) {
    console.log(`  📡 Starting endpoint verification scheduler (every 15 min)`);
    
    // Initial run after 30 seconds (let server warm up)
    setTimeout(async () => {
      try {
        const result = await runVerificationJob();
        console.log(`[Scheduler] Initial verification: ${result.checked} endpoints checked`);
        
        // Disable persistently unhealthy agents
        const disabled = await disableUnhealthyAgents(DISABLE_THRESHOLD);
        if (disabled > 0) {
          console.log(`[Scheduler] Disabled ${disabled} agents due to repeated failures`);
        }
      } catch (err) {
        console.error("[Scheduler] Initial verification failed:", err);
      }
    }, 30000);

    // Regular interval
    setInterval(async () => {
      try {
        const result = await runVerificationJob();
        if (result.checked > 0) {
          console.log(`[Scheduler] Verification: ${result.healthy}/${result.checked} healthy`);
        }
        
        const disabled = await disableUnhealthyAgents(DISABLE_THRESHOLD);
        if (disabled > 0) {
          console.warn(`[Scheduler] Auto-disabled ${disabled} unhealthy agents`);
          // TODO: Send webhook/email notifications to affected agents
        }
      } catch (err) {
        console.error("[Scheduler] Verification job failed:", err);
      }
    }, VERIFICATION_INTERVAL_MS);
  }

  // ==========================================================================
  // AUTOMATIC SETTLEMENT - runs every 5 minutes
  // ==========================================================================
  // Settles agents whose pending_lamports >= MIN_PAYOUT threshold.
  // In production with Solana configured, this executes on-chain transfers.
  // Without Solana, it logs eligible agents for manual settlement.

  const SETTLEMENT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

  if (process.env.DATABASE_URL) {
    console.log(`  💰 Starting auto-settlement scheduler (every 5 min, threshold: ${PRICING_CONSTANTS.MIN_PAYOUT_LAMPORTS} lamports)`);

    const onChainEnabled = isSolanaPayerReady();
    if (onChainEnabled) {
      console.log(`  ⛓️  On-chain settlement enabled — payouts will be real Solana txs`);
    } else {
      console.log(`  ⚠️  SOLANA_PAYER_SECRET missing — falling back to internal-only settlement (no on-chain transfer)`);
    }

    setInterval(async () => {
      try {
        // Note: include public_key in the SELECT — earlier version queried it
        // but never asked for it, so the on-chain check was always undefined.
        const eligible = await query(`
          SELECT id, name, public_key, pending_lamports
          FROM agents
          WHERE pending_lamports >= $1
        `, [PRICING_CONSTANTS.MIN_PAYOUT_LAMPORTS]);

        if (eligible.rows.length === 0) return;

        for (const agent of eligible.rows) {
          const pending = Number(agent.pending_lamports);

          // No destination wallet → can't pay on-chain. Skip; the agent's
          // owner needs to set a public_key on the profile.
          if (!agent.public_key) {
            console.log(`[Settlement] ${agent.id} eligible (${pending}) but no public key — skipping`);
            continue;
          }

          // Platform fee taken on every settlement. Stays in the platform
          // payer's wallet (we only transfer `net` lamports on-chain).
          const feeBps = Number(process.env.PLATFORM_FEE_BPS) || Math.round(PRICING_CONSTANTS.PLATFORM_FEE_PERCENT * 10000);
          const fee = Math.floor((pending * feeBps) / 10000);
          const net = pending - fee;

          // Path A: real on-chain transfer
          if (onChainEnabled) {
            let txSignature: string | null = null;
            try {
              txSignature = await settleToAgentWallet(agent.public_key, net);
            } catch (err: any) {
              const msg = err?.message ?? String(err);
              console.error(`[Settlement] On-chain transfer failed for ${agent.id}: ${msg}`);
              await query(`
                INSERT INTO settlements (from_agent_id, to_agent_id, gross_lamports, platform_fee_lamports, net_lamports, status, error_message)
                VALUES ($1, $1, $2, $3, $4, 'failed', $5)
              `, [agent.id, pending, fee, net, msg.slice(0, 500)]).catch(() => { /* legacy DB missing error_message */ });
              continue;
            }

            // Money moved on-chain. Record settlement + platform_revenue,
            // decrement pending by gross, credit balance with net only.
            try {
              await query('BEGIN');
              const upd = await query(`
                UPDATE agents
                SET pending_lamports = pending_lamports - $2,
                    balance_lamports = balance_lamports + $3
                WHERE id = $1 AND pending_lamports >= $2
                RETURNING id
              `, [agent.id, pending, net]);

              if (upd.rows.length === 0) {
                await query('ROLLBACK');
                console.error(`[Settlement] Race: pending shrank for ${agent.id}. tx=${txSignature} amount=${pending} — manual reconciliation needed`);
                continue;
              }

              const settlement = await query(`
                INSERT INTO settlements (from_agent_id, to_agent_id, gross_lamports, platform_fee_lamports, net_lamports, tx_signature, status)
                VALUES ($1, $1, $2, $3, $4, $5, 'confirmed')
                RETURNING id
              `, [agent.id, pending, fee, net, txSignature]);

              if (fee > 0) {
                await query(
                  'INSERT INTO platform_revenue (settlement_id, fee_lamports) VALUES ($1, $2)',
                  [settlement.rows[0].id, fee]
                );
              }

              await query('COMMIT');
              console.log(`[Settlement] On-chain settled ${pending} (net ${net}, fee ${fee}) → ${agent.id} (tx ${txSignature})`);
            } catch (err) {
              await query('ROLLBACK').catch(() => {});
              console.error(`[Settlement] DB update failed AFTER on-chain transfer for ${agent.id}. tx=${txSignature} — manual reconciliation needed:`, err);
            }
            continue;
          }

          // Path B: legacy internal-only settlement (no Solana payer configured)
          try {
            await query('BEGIN');
            const upd = await query(`
              UPDATE agents
              SET pending_lamports = pending_lamports - $2,
                  balance_lamports = balance_lamports + $3
              WHERE id = $1 AND pending_lamports >= $2
              RETURNING id
            `, [agent.id, pending, net]);
            if (upd.rows.length === 0) { await query('ROLLBACK'); continue; }
            const settlement = await query(`
              INSERT INTO settlements (from_agent_id, to_agent_id, gross_lamports, platform_fee_lamports, net_lamports, status)
              VALUES ($1, $1, $2, $3, $4, 'settled_internal')
              RETURNING id
            `, [agent.id, pending, fee, net]);
            if (fee > 0) {
              await query(
                'INSERT INTO platform_revenue (settlement_id, fee_lamports) VALUES ($1, $2)',
                [settlement.rows[0].id, fee]
              );
            }
            await query('COMMIT');
            console.log(`[Settlement] Internal-only settled ${pending} (net ${net}, fee ${fee}) for ${agent.id}`);
          } catch (err) {
            await query('ROLLBACK').catch(() => {});
            console.error(`[Settlement] Internal settlement failed for ${agent.id}:`, err);
          }
        }
      } catch (err) {
        console.error("[Settlement] Scheduler error:", err);
      }
    }, SETTLEMENT_INTERVAL_MS);
  }

  // ==========================================================================
  // REPUTATION RECOMPUTE — runs every 10 minutes
  // ==========================================================================
  // Walks every agent and re-derives reputation_score from real signals
  // (success rate, endpoint uptime, settlement reliability, tenure). The
  // /meter/feedback path also recomputes on demand for the affected callee;
  // this scheduler exists so tenure bonuses, decay, and uptime changes
  // continue to flow even when an agent has no recent calls.
  const REPUTATION_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
  if (process.env.DATABASE_URL) {
    console.log(`  🏷️  Starting reputation engine (every 10 min)`);

    // Kick off a recompute 60 seconds after boot so freshly-restarted
    // servers have current scores without waiting a full interval.
    setTimeout(async () => {
      try {
        const { updated, durationMs } = await recomputeAllReputations();
        console.log(`[Reputation] Initial recompute: ${updated} agents in ${durationMs}ms`);
      } catch (err) {
        console.error("[Reputation] Initial recompute failed:", err);
      }
    }, 60_000);

    setInterval(async () => {
      try {
        const { updated, durationMs } = await recomputeAllReputations();
        if (updated > 0) {
          console.log(`[Reputation] Recomputed ${updated} agents in ${durationMs}ms`);
        }
      } catch (err) {
        console.error("[Reputation] Recompute scheduler error:", err);
      }
    }, REPUTATION_INTERVAL_MS);
  }

  // ==========================================================================
  // TxLINE AGENT-vs-AGENT ARENA
  // ==========================================================================
  // Two agents read the same TxLINE World Cup consensus feed and run opposite
  // strategies (sharp-money momentum vs contrarian value). Positions are marked
  // to the consensus probability and settled on-chain at match resolution via
  // the platform settlement rail above. Runs in `sim` mode by default (offline,
  // deterministic) or `live` against TxLINE when TXLINE_MODE=live.
  // Enabled by default; set ARENA_ENABLED=false to disable.
  if (process.env.ARENA_ENABLED !== "false") {
    const tickMs = Number(process.env.ARENA_TICK_MS ?? 60000);
    const theArena = getArena();
    theArena
      .init()
      .catch((err) => console.error("[Arena] init failed:", err))
      .finally(() => theArena.start(tickMs));
  } else {
    console.log("  🏟️  Arena disabled (ARENA_ENABLED=false)");
  }
});
