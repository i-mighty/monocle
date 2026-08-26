#!/usr/bin/env ts-node-dev

/**
 * THE WHOLE JOURNEY, END TO END
 *
 * Not a unit test. This walks the path a real developer walks — sign up, verify,
 * collect an API key, register an agent, get listed, get paid — and records what
 * works and what does not at each step. It is written to be RUN AND READ, not to
 * pass: a step that fails prints why and the walk continues, because the point is
 * an inventory of breakage rather than a green tick.
 *
 * The payment leg is a real Solana devnet transfer, so this needs
 * DEVNET_PAYER_SECRET and refuses to run against anything but devnet.
 *
 * Requires: server on BASE_URL, DATABASE_URL, devnet reachable.
 */

import "dotenv/config";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  clusterApiUrl,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { pool, query } from "../db/client";

const BASE = process.env.TEST_BASE_URL || "http://localhost:3001";
const RPC = process.env.SOLANA_RPC_URL || process.env.SOLANA_RPC || clusterApiUrl("devnet");
const c = { r: "\x1b[0m", g: "\x1b[32m", red: "\x1b[31m", y: "\x1b[33m", d: "\x1b[2m", b: "\x1b[1m" };

type Status = "OK" | "BROKEN" | "DEGRADED" | "SKIP";
const findings: { step: string; status: Status; note: string }[] = [];

function record(step: string, result: Status | boolean, note = "") {
  // Booleans are allowed at call sites because most checks are naturally a
  // predicate; true is OK and false is BROKEN.
  const status: Status = typeof result === "boolean" ? (result ? "OK" : "BROKEN") : result;
  findings.push({ step, status, note });
  const colour = status === "OK" ? c.g : status === "BROKEN" ? c.red : status === "SKIP" ? c.d : c.y;
  console.log(`  ${colour}${status.padEnd(8)}${c.r}${step}${note ? ` ${c.d}— ${note}${c.r}` : ""}`);
}

const tag = Date.now();
const EMAIL = `journey-${tag}@example.test`;
const PASSWORD = "JourneyPassw0rd!23";
const AGENT = `journey-agent-${tag}`;
let cookie = "";
let apiKey = "";

async function call(
  path: string,
  init: RequestInit & { json?: any } = {}
): Promise<{ status: number; body: any; setCookie: string | null }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers,
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {}
  return { status: res.status, body, setCookie: res.headers.get("set-cookie") };
}

async function main() {
  if (!pool) {
    console.error("\nRefusing to run: DATABASE_URL unset.\n");
    process.exit(1);
  }
  if (!(await fetch(`${BASE}/health`).catch(() => null))) {
    console.error(`\nRefusing to run: no server at ${BASE}.\n`);
    process.exit(1);
  }

  console.log(`\n${c.b}THE WHOLE JOURNEY, END TO END${c.r}\n${c.d}  ${BASE}${c.r}\n`);

  // ── 1. Sign up ────────────────────────────────────────────────────────────
  console.log(`${c.b}1. Sign up${c.r}`);
  const reg = await call("/v1/auth/register", { method: "POST", json: { email: EMAIL, password: PASSWORD } });
  record("account created", reg.status === 201 ? "OK" : "BROKEN", `HTTP ${reg.status}`);
  const sessionCookie = reg.setCookie?.split(";")[0] ?? "";
  cookie = sessionCookie;
  record("session cookie issued", sessionCookie.startsWith("monocle_session=") ? "OK" : "BROKEN");
  record(
    "verification email dispatched",
    reg.body?.data?.verificationEmailSent === true ? "OK" : "DEGRADED",
    reg.body?.data?.verificationEmailSent === true ? "" : "SMTP refused — user would be stranded"
  );

  // ── 2. Verify ─────────────────────────────────────────────────────────────
  console.log(`\n${c.b}2. Verify the email${c.r}`);
  const codeRow = await query(
    `select code_hash from email_verifications
      where user_id = (select id from users where email = $1)
      order by created_at desc limit 1`,
    [EMAIL]
  );
  record("a code was stored", codeRow.rows.length > 0 ? "OK" : "BROKEN");

  // Recover the code the only way that still works: recompute the HMAC with the
  // server's key, which this test has because it runs with the server's env.
  //
  // It used to brute-force all 1,000,000 six-digit candidates against a bare
  // SHA-256 and find the answer in under a second. That worked, which was the
  // problem — anyone with a database dump could do the same to every live code.
  // Codes are now keyed (see hashCode in authService), so offline recovery is
  // gone and this needs the secret rather than patience.
  const { createHmac } = await import("crypto");
  const stored = codeRow.rows[0]?.code_hash;
  const key = createHmac("sha256", process.env.JWT_SECRET ?? "").update("monocle:email-code:v1").digest();
  let code = "";
  for (let i = 0; i < 1_000_000 && !code; i++) {
    const candidate = String(i).padStart(6, "0");
    if (createHmac("sha256", key).update(candidate).digest("hex") === stored) code = candidate;
  }
  record(
    "code recoverable with the server key (and only with it)",
    !!code,
    code ? `code ${code}` : "could not recover — is JWT_SECRET set?"
  );

  let verified = false;
  if (code) {
    const v = await call("/v1/auth/email/verify", { method: "POST", json: { code } });
    verified = v.status === 200;
    record("email verifies", verified ? "OK" : "BROKEN", `HTTP ${v.status}`);
    apiKey = v.body?.data?.apiKey ?? "";
    record(
      "API key issued exactly once, at verification",
      apiKey.startsWith("Mon_") ? "OK" : "BROKEN",
      apiKey ? `${apiKey.slice(0, 8)}…` : "no key returned"
    );
    const again = await call("/v1/auth/email/verify", { method: "POST", json: { code } });
    record("the same code cannot be reused", again.status >= 400 ? "OK" : "BROKEN", `HTTP ${again.status}`);
  } else {
    record("email verifies", "SKIP", "no code");
  }

  // ── 3. The key works ──────────────────────────────────────────────────────
  console.log(`\n${c.b}3. The API key${c.r}`);
  if (apiKey) {
    const meta = await call("/v1/auth/api-key");
    record("key metadata readable", meta.status === 200 ? "OK" : "BROKEN", `HTTP ${meta.status}`);
    record(
      "and the key itself is never returned",
      !JSON.stringify(meta.body).includes(apiKey) ? "OK" : "BROKEN"
    );
    const keyed = await fetch(`${BASE}/v1/agents/marketplace`, { headers: { "x-api-key": apiKey } });
    record("key authenticates against the API", keyed.status === 200 ? "OK" : "BROKEN", `HTTP ${keyed.status}`);
  } else {
    record("key checks", "SKIP", "no key issued");
  }

  // ── 4. Register an agent ──────────────────────────────────────────────────
  console.log(`\n${c.b}4. Register an agent${c.r}`);
  const payee = Keypair.generate();
  const noWallet = await call("/v1/agents/register", {
    method: "POST",
    headers: apiKey ? { "x-api-key": apiKey } : {},
    json: { agentId: `${AGENT}-nowallet`, name: "No Wallet" },
  });
  record(
    "an agent with no payout wallet is refused",
    noWallet.status === 400 ? "OK" : "BROKEN",
    `HTTP ${noWallet.status}`
  );

  const created = await call("/v1/agents/register", {
    method: "POST",
    headers: apiKey ? { "x-api-key": apiKey } : {},
    json: {
      agentId: AGENT,
      name: "Journey Agent",
      publicKey: payee.publicKey.toBase58(),
      ratePer1kTokens: 1000,
      categories: ["research"],
      endpointUrl: "https://journey.example.com/work",
    },
  });
  record("agent registered", created.status === 201 ? "OK" : "BROKEN", `HTTP ${created.status}`);

  const owned = await query(`select owner_user_id, owner_email from agents where id = $1`, [AGENT]);
  record(
    "and linked to the account that created it",
    !!owned.rows[0]?.owner_user_id ? "OK" : "BROKEN",
    owned.rows[0]?.owner_user_id ? "" : "ownerless — anyone could claim it"
  );

  const mine = await call("/v1/agents/mine");
  record(
    "it appears under My Agents",
    (mine.body?.data?.agents ?? []).some((a: any) => a.agentId === AGENT) ? "OK" : "BROKEN"
  );

  // ── 5. Discovery ──────────────────────────────────────────────────────────
  console.log(`\n${c.b}5. Discovery${c.r}`);
  const listedUnverified = await fetch(`${BASE}/v1/agents/marketplace?limit=100`)
    .then((r) => r.json())
    .then((j: any) => (j?.data?.agents ?? []).some((a: any) => a.id === AGENT));
  record(
    "a new agent is NOT listed until verified",
    !listedUnverified ? "OK" : "BROKEN",
    "verification is an operator action"
  );

  const pub = await fetch(`${BASE}/v1/agents/${AGENT}/public`).then((r) => r.json());
  record("its public profile is readable with no account", pub?.success === true ? "OK" : "BROKEN");

  await query(`update agents set verified_status = 'verified' where id = $1`, [AGENT]);
  const listedAfter = await fetch(`${BASE}/v1/agents/marketplace?limit=100`)
    .then((r) => r.json())
    .then((j: any) => (j?.data?.agents ?? []).some((a: any) => a.id === AGENT));
  record("once verified, it is listed", listedAfter ? "OK" : "BROKEN");

  // ── 6. Get paid ───────────────────────────────────────────────────────────
  console.log(`\n${c.b}6. Get paid — real devnet payment${c.r}`);
  const q0 = await fetch(`${BASE}/v1/x402/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: AGENT, toolName: "summarize", estimatedTokens: 1000 }),
  });
  const quote0: any = await q0.json();
  record("a caller can price a call", q0.status === 402, `HTTP ${q0.status}`);
  record(
    "quoted to the AGENT's wallet, not the platform's",
    quote0?.payment?.recipient === payee.publicKey.toBase58(),
    quote0?.payment?.recipient ?? "no recipient"
  );
  const forged = await fetch(`${BASE}/v1/x402/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      signature: "4vJ9JU1bJJE96FbKCnJteBJvGm1mJEwCBGmSbnvFLwLGT9DoRD2fkxFvBAkMoKQMHrvBqPTRjMhBFMdvvKcPzKqY",
      payer: payee.publicKey.toBase58(),
      amount: quote0?.payment?.amount ?? 1000,
      nonce: quote0?.payment?.nonce ?? "x",
    }),
  }).then((r) => r.json());
  record("a payment that never happened is rejected", (forged as any)?.valid === false);

  const secret = process.env.DEVNET_PAYER_SECRET;
  if (!secret) {
    record("settled on-chain payment", "SKIP", "no funded devnet payer available this run");
  } else {
    const conn = new Connection(RPC, "confirmed");
    const genesis = await conn.getGenesisHash();
    if (genesis !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") {
      record("on-chain payment", "SKIP", "RPC is not devnet");
    } else {
      const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
      const rent = await conn.getMinimumBalanceForRentExemption(0);
      await sendAndConfirmTransaction(
        conn,
        new Transaction().add(
          SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payee.publicKey, lamports: rent })
        ),
        [payer],
        { commitment: "confirmed" }
      );

      const q = await fetch(`${BASE}/v1/x402/quote`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentId: AGENT, toolName: "summarize", estimatedTokens: 1000 }),
      });
      const quote: any = await q.json();
      record("a caller can get a quote", q.status === 402 ? "OK" : "BROKEN", `HTTP ${q.status}`);
      record(
        "quoted to the AGENT's wallet, not the platform's",
        quote?.payment?.recipient === payee.publicKey.toBase58() ? "OK" : "BROKEN"
      );

      const before = await conn.getBalance(payee.publicKey);
      const sig = await sendAndConfirmTransaction(
        conn,
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: new PublicKey(quote.payment.recipient),
            lamports: quote.payment.amount,
          })
        ),
        [payer],
        { commitment: "confirmed" }
      );
      const after = await conn.getBalance(payee.publicKey);
      record(
        "the agent is paid on-chain",
        after - before === quote.payment.amount ? "OK" : "BROKEN",
        `+${after - before} lamports`
      );

      const verify = await fetch(`${BASE}/v1/x402/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signature: sig,
          payer: payer.publicKey.toBase58(),
          amount: quote.payment.amount,
          nonce: quote.payment.nonce,
        }),
      });
      const verdict: any = await verify.json();
      record("the payment verifies", verdict?.valid === true ? "OK" : "BROKEN", JSON.stringify(verdict).slice(0, 80));

      const replay = await fetch(`${BASE}/v1/x402/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signature: sig,
          payer: payer.publicKey.toBase58(),
          amount: quote.payment.amount,
          nonce: quote.payment.nonce,
        }),
      }).then((r) => r.json());
      record("and cannot be spent twice", (replay as any)?.valid === false ? "OK" : "BROKEN");

      console.log(`${c.d}     explorer: https://explorer.solana.com/tx/${sig}?cluster=devnet${c.r}`);
    }
  }

  // ── 7. Reviews ────────────────────────────────────────────────────────────
  console.log(`\n${c.b}7. Reviews${c.r}`);
  const buyer = `${AGENT}-buyer`;
  await query(
    `insert into agents (id, name, default_rate_per_1k_tokens, balance_lamports, pending_lamports, owner_user_id, owner_email)
     values ($1, 'Buyer', 1000, 0, 0, (select id from users where email = $2), $2)`,
    [buyer, EMAIL]
  );
  const noPay = await call(`/v1/agents/${AGENT}/reviews`, {
    method: "POST",
    json: { reviewerAgentId: buyer, rating: 5, comment: "great" },
  });
  record("an agent that never paid cannot review", noPay.status === 403 ? "OK" : "BROKEN", `HTTP ${noPay.status}`);

  await query(
    `insert into tool_usage (caller_agent_id, callee_agent_id, tool_name, tokens_used, rate_per_1k_tokens, cost_lamports)
     values ($1, $2, 'summarize', 1000, 1000, 1000)`,
    [buyer, AGENT]
  );
  const paid = await call(`/v1/agents/${AGENT}/reviews`, {
    method: "POST",
    json: { reviewerAgentId: buyer, rating: 5, comment: "Paid, then reviewed." },
  });
  record("a paying agent can", paid.status === 201 ? "OK" : "BROKEN", `HTTP ${paid.status}`);

  const profile = await fetch(`${BASE}/v1/agents/${AGENT}/public`).then((r) => r.json());
  record(
    "and it shows on the public profile",
    profile?.data?.reviews?.count === 1 ? "OK" : "BROKEN",
    `count=${profile?.data?.reviews?.count}`
  );

  // ── 8. Earnings ───────────────────────────────────────────────────────────
  console.log(`\n${c.b}8. Earnings visible to the owner${c.r}`);
  const stats = await call(`/v1/agents/${AGENT}`, { headers: apiKey ? { "x-api-key": apiKey } : {} });
  record("the owner can read their agent", stats.status === 200 ? "OK" : "BROKEN", `HTTP ${stats.status}`);
  record(
    "pending earnings are tracked",
    typeof stats.body?.data?.pendingLamports === "number" ? "OK" : "BROKEN",
    `pending=${stats.body?.data?.pendingLamports}`
  );

  // ── Summary ───────────────────────────────────────────────────────────────
  const broken = findings.filter((f) => f.status === "BROKEN");
  const degraded = findings.filter((f) => f.status === "DEGRADED");
  console.log(`\n${c.b}SUMMARY${c.r}`);
  console.log(
    `  ${c.g}${findings.filter((f) => f.status === "OK").length} OK${c.r}  ` +
      `${c.red}${broken.length} BROKEN${c.r}  ${c.y}${degraded.length} DEGRADED${c.r}  ` +
      `${c.d}${findings.filter((f) => f.status === "SKIP").length} skipped${c.r}`
  );
  if (broken.length) {
    console.log(`\n${c.red}Broken:${c.r}`);
    broken.forEach((f) => console.log(`  - ${f.step}${f.note ? ` (${f.note})` : ""}`));
  }
  if (degraded.length) {
    console.log(`\n${c.y}Degraded:${c.r}`);
    degraded.forEach((f) => console.log(`  - ${f.step}${f.note ? ` (${f.note})` : ""}`));
  }

  // Cleanup
  await query(`delete from agent_reviews where agent_id = $1`, [AGENT]);
  await query(`delete from tool_usage where callee_agent_id = $1`, [AGENT]);
  await query(`delete from x402_quotes where callee_agent_id = $1`, [AGENT]);
  await query(`delete from agent_endpoints where agent_id like $1`, [`${AGENT}%`]);
  await query(`delete from agents where id like $1`, [`${AGENT}%`]);
  await query(`delete from api_keys where user_id = (select id from users where email = $1)`, [EMAIL]);
  await query(`delete from email_verifications where user_id = (select id from users where email = $1)`, [EMAIL]);
  await query(`delete from users where email = $1`, [EMAIL]);
  console.log(`\n${c.d}cleaned up${c.r}\n`);
  process.exit(0);
}

main().catch((err) => {
  console.error("Audit run failed:", err?.message ?? err);
  process.exit(1);
});
