#!/usr/bin/env ts-node-dev

/**
 * CAN A STRANGER TOUCH SOMEBODY ELSE'S AGENT?
 *
 * The profile-editing routes were locked to the owner. This asks the same
 * question of every OTHER route that reaches into an agent — pause it, reprice
 * it, rewrite its spending policy, claim it — using a real second account with a
 * real API key, the way an actual attacker would.
 *
 * Pausing is the one that matters most: a paused agent earns nothing, so it is
 * an income kill-switch. "Edit" is not only the edit form.
 *
 * Requires: server on BASE_URL and DATABASE_URL.
 */

import "dotenv/config";
import { pool, query } from "../db/client";

const BASE = process.env.TEST_BASE_URL || "http://localhost:3001";
const c = { r: "\x1b[0m", g: "\x1b[32m", red: "\x1b[31m", d: "\x1b[2m", b: "\x1b[1m" };
const holes: string[] = [];
let safe = 0;

function judge(label: string, status: number, mutated: boolean) {
  // Refused is 401/403. Anything else means the stranger got in — and `mutated`
  // says whether it actually changed the victim's agent.
  const refused = status === 401 || status === 403;
  if (refused) {
    safe++;
    console.log(`  ${c.g}refused ${c.r}${label} ${c.d}(HTTP ${status})${c.r}`);
  } else {
    holes.push(`${label} — HTTP ${status}${mutated ? ", AGENT CHANGED" : ""}`);
    console.log(
      `  ${c.red}ALLOWED ${c.r}${label} ${c.d}(HTTP ${status})${c.r}` +
        (mutated ? ` ${c.red}<- the agent was actually changed${c.r}` : "")
    );
  }
}

const tag = Date.now();
const VICTIM = `victim-${tag}`;

async function makeAccount(label: string) {
  const email = `${label}-${tag}@example.test`;
  const { signSessionToken } = await import("../services/authService");
  const u = (
    await query(`insert into users (email, email_verified_at) values ($1, now()) returning *`, [email])
  ).rows[0];
  const { createDeveloperKey } = await import("../services/securityService");
  const { plainKey } = await createDeveloperKey({ userId: u.id });
  return {
    id: u.id as string,
    email,
    key: plainKey,
    cookie: `monocle_session=${signSessionToken({ id: u.id, email } as any)}`,
  };
}

const paused = async () =>
  (await query(`select is_paused from agents where id = $1`, [VICTIM])).rows[0]?.is_paused === true;
const rate = async () =>
  Number((await query(`select default_rate_per_1k_tokens from agents where id = $1`, [VICTIM])).rows[0]?.default_rate_per_1k_tokens);
const ownerOf = async () =>
  (await query(`select owner_user_id from agents where id = $1`, [VICTIM])).rows[0]?.owner_user_id;

async function hit(path: string, method: string, key: string, body: any = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-api-key": key },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
  return res.status;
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

  console.log(`\n${c.b}CAN A STRANGER TOUCH SOMEBODY ELSE'S AGENT?${c.r}\n`);

  const victim = await makeAccount("victim");
  const attacker = await makeAccount("attacker");

  await query(
    `insert into agents (id, name, public_key, default_rate_per_1k_tokens, balance_lamports,
                         pending_lamports, owner_user_id, owner_email, is_paused)
     values ($1, 'Victim Agent', $2, 1000, 0, 0, $3, $4, false)`,
    [VICTIM, `VictimWallet${tag}`.slice(0, 44), victim.id, victim.email]
  );

  console.log(`${c.d}  attacker holds a real, valid Mon_ key for their own account${c.r}\n`);

  try {
    console.log(`${c.b}Profile (fixed earlier — expected to refuse)${c.r}`);
    judge("PATCH /agents/:id", await hit(`/v1/agents/${VICTIM}`, "PATCH", attacker.key, { name: "Taken" }), false);
    judge(
      "PATCH /agents/:id/pricing",
      await hit(`/v1/agents/${VICTIM}/pricing`, "PATCH", attacker.key, { ratePer1kTokens: 1 }),
      (await rate()) !== 1000
    );

    console.log(`\n${c.b}Kill switches${c.r}`);
    judge(
      "POST /budget/pause/:id",
      await hit(`/v1/budget/pause/${VICTIM}`, "POST", attacker.key, { reason: "audit" }),
      await paused()
    );
    if (await paused()) await query(`update agents set is_paused = false where id = $1`, [VICTIM]);

    judge(
      "POST /pricing/budget/:id/pause",
      await hit(`/v1/pricing/budget/${VICTIM}/pause`, "POST", attacker.key, {}),
      await paused()
    );
    if (await paused()) await query(`update agents set is_paused = false where id = $1`, [VICTIM]);

    judge(
      "POST /wallet/:id/policy/pause",
      await hit(`/v1/wallet/${VICTIM}/policy/pause`, "POST", attacker.key, {}),
      await paused()
    );
    if (await paused()) await query(`update agents set is_paused = false where id = $1`, [VICTIM]);

    console.log(`\n${c.b}Spending policy${c.r}`);
    judge(
      "PUT /budget/limits/:id",
      await hit(`/v1/budget/limits/${VICTIM}`, "PUT", attacker.key, { dailySpendCap: 1 }),
      false
    );
    judge(
      "PUT /pricing/budget/:id",
      await hit(`/v1/pricing/budget/${VICTIM}`, "PUT", attacker.key, { dailySpendCap: 1 }),
      false
    );
    judge(
      "PUT /wallet/:id/policy",
      await hit(`/v1/wallet/${VICTIM}/policy`, "PUT", attacker.key, { dailySpendCap: 1 }),
      false
    );

    console.log(`\n${c.b}Takeover by re-registration${c.r}`);
    // An agent with no owner recorded — what the documented SDK path produces.
    const ORPHAN = `orphan-${tag}`;
    // A REAL Solana address: a malformed one is rejected by format validation
    // long before authorization, which also produced a false pass once.
    const { Keypair } = await import("@solana/web3.js");
    const orphanWallet = Keypair.generate().publicKey.toBase58();
    await query(
      `insert into agents (id, name, public_key, default_rate_per_1k_tokens, balance_lamports, pending_lamports)
       values ($1, 'Orphan', $2, 1000, 0, 0)`,
      [ORPHAN, orphanWallet]
    );
    const claim = await fetch(`${BASE}/v1/agents/register`, {
      method: "POST",
      // Cookie AND key: exactly what the dashboard proxy sends. An earlier
      // version of this test sent the cookie alone, was refused by the API-key
      // check before authorization was reached, and reported a false pass.
      headers: {
        "content-type": "application/json",
        cookie: attacker.cookie,
        "x-api-key": process.env.AGENTPAY_API_KEY ?? attacker.key,
      },
      body: JSON.stringify({ agentId: ORPHAN, publicKey: orphanWallet }),
    });
    const claimedBy = (await query(`select owner_user_id from agents where id = $1`, [ORPHAN])).rows[0]
      ?.owner_user_id;
    const taken = claimedBy === attacker.id;
    if (taken) {
      holes.push(`an ownerless agent can be claimed by a stranger via POST /agents/register`);
      console.log(
        `  ${c.red}ALLOWED ${c.r}a stranger registered an existing ownerless agent and now owns it ${c.d}(HTTP ${claim.status})${c.r}`
      );
    } else {
      safe++;
      console.log(`  ${c.g}refused ${c.r}claiming an ownerless agent ${c.d}(HTTP ${claim.status})${c.r}`);
    }
    await query(`delete from agents where id = $1`, [ORPHAN]);

    console.log(`\n${c.b}Owner still works${c.r}`);
    const ownerEdit = await fetch(`${BASE}/v1/agents/${VICTIM}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: victim.cookie },
      body: JSON.stringify({ name: "Renamed by owner" }),
    });
    console.log(
      `  ${ownerEdit.status === 200 ? c.g + "ok      " : c.red + "BROKEN  "}${c.r}the real owner can still edit ${c.d}(HTTP ${ownerEdit.status})${c.r}`
    );
    console.log(`  ${(await ownerOf()) === victim.id ? c.g + "ok      " : c.red + "BROKEN  "}${c.r}ownership unchanged`);
  } finally {
    await query(`delete from agents where id like $1`, [`victim-${tag}%`]);
    await query(`delete from api_keys where user_id in (select id from users where email like $1)`, [
      `%-${tag}@example.test`,
    ]);
    await query(`delete from users where email like $1`, [`%-${tag}@example.test`]);
  }

  console.log(`\n${c.b}RESULT${c.r}`);
  console.log(`  ${c.g}${safe} refused${c.r}   ${holes.length ? c.red : c.g}${holes.length} allowed${c.r}`);
  if (holes.length) {
    console.log(`\n${c.red}Still open:${c.r}`);
    holes.forEach((h) => console.log(`  - ${h}`));
  }
  console.log();
  process.exit(0);
}

main().catch((err) => {
  console.error("Sweep failed:", err?.message ?? err);
  process.exit(1);
});
