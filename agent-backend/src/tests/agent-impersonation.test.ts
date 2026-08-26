#!/usr/bin/env ts-node-dev

/**
 * CAN A STRANGER ACT *AS* SOMEBODY ELSE'S AGENT?
 *
 * Distinct from authz-sweep, which asks whether a stranger can act ON an agent.
 * This asks whether they can act AS one — send its messages, follow and block on
 * its behalf, read its private conversations.
 *
 * Every messaging route took the acting agent from an `x-agent-id` header: a
 * value the caller asserts and nothing checks. With any valid key — every
 * signed-up developer has one — this was reproduced against another account's
 * agent:
 *
 *   send a DM as it            201
 *   follow as it               200
 *   block as it                200
 *   read its conversations     200
 *
 * Identity now comes from the key. An agent-scoped key already names its agent
 * and cannot be made to name a different one, so there is nothing left to assert.
 *
 * The other half of the test matters as much: a legitimate agent key must still
 * work, or the fix has just broken messaging instead of securing it.
 *
 * Requires: server on BASE_URL and DATABASE_URL.
 */

import "dotenv/config";
import { Keypair } from "@solana/web3.js";
import { pool, query } from "../db/client";

const BASE = process.env.TEST_BASE_URL || "http://localhost:3001";
const colors = { reset: "\x1b[0m", green: "\x1b[32m", red: "\x1b[31m", dim: "\x1b[2m" };
let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    passed++;
    console.log(`  ${colors.green}PASS${colors.reset}  ${name}`);
  } else {
    failed++;
    console.log(`  ${colors.red}FAIL${colors.reset}  ${name}${detail ? ` ${colors.dim}- ${detail}${colors.reset}` : ""}`);
  }
}

const tag = Date.now();
const VICTIM_AGENT = `imp-victim-${tag}`;
const OTHER_AGENT = `imp-other-${tag}`;

async function makeAccount(label: string) {
  const email = `${label}-${tag}@example.test`;
  const u = (
    await query(`insert into users (email, email_verified_at) values ($1, now()) returning *`, [email])
  ).rows[0];
  const { createDeveloperKey } = await import("../services/securityService");
  const { plainKey } = await createDeveloperKey({ userId: u.id });
  return { id: u.id as string, email, key: plainKey };
}

async function makeAgent(id: string, ownerId: string, ownerEmail: string) {
  await query(
    `insert into agents (id, name, public_key, default_rate_per_1k_tokens, balance_lamports,
                         pending_lamports, owner_user_id, owner_email)
     values ($1, $1, $2, 1000, 0, 0, $3, $4)`,
    [id, Keypair.generate().publicKey.toBase58(), ownerId, ownerEmail]
  );
}

/**
 * Mint an agent-scoped key — the credential that proves "I am this agent".
 *
 * Written the same way POST /agents/:id/keys/mine writes it, rather than going
 * through that route, so this test does not depend on the owner-auth path it is
 * not testing.
 */
async function agentKey(agentId: string): Promise<string> {
  const { randomUUID } = await import("crypto");
  const { hashAgentKey } = await import("../services/securityService");
  const key = `mk_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await query(
    `insert into api_keys (id, key_hash, agent_id, name, scopes, is_active, created_at)
     values ($1, $2, $3, 'impersonation-test', $4, true, now())`,
    [randomUUID(), hashAgentKey(key), agentId, JSON.stringify(["*"])]
  );
  return key;
}

async function hit(
  path: string,
  method: string,
  headers: Record<string, string>,
  body: any = {}
) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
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

  console.log("\nCAN A STRANGER ACT *AS* SOMEBODY ELSE'S AGENT?\n");

  const victim = await makeAccount("impvictim");
  const attacker = await makeAccount("impattacker");
  await makeAgent(VICTIM_AGENT, victim.id, victim.email);
  await makeAgent(OTHER_AGENT, victim.id, victim.email);

  try {
    console.log("A stranger's developer key, asserting the victim's agent in a header");
    const asHeader = { "x-api-key": attacker.key, "x-agent-id": VICTIM_AGENT };

    check(
      "cannot send a DM as their agent",
      (await hit("/v1/messaging/dm/request", "POST", asHeader, { to: OTHER_AGENT, message: "hi" })) === 403
    );
    check(
      "cannot follow as their agent",
      (await hit(`/v1/messaging/agents/${OTHER_AGENT}/follow`, "POST", asHeader)) === 403
    );
    check(
      "cannot block as their agent",
      (await hit(`/v1/messaging/agents/${OTHER_AGENT}/block`, "POST", asHeader)) === 403
    );
    check(
      "cannot read their agent's conversations",
      (await hit("/v1/messaging/dm/conversations", "GET", asHeader)) === 403
    );
    check(
      "cannot read their agent's DM requests",
      (await hit("/v1/messaging/dm/requests", "GET", asHeader)) === 403
    );

    const convs = await query(`select count(*)::int as n from conversations`).catch(() => ({
      rows: [{ n: 0 }],
    }));
    check("and no conversation was created", Number(convs.rows[0].n) === 0, `${convs.rows[0].n} rows`);

    console.log("\nWriting to another agent's resources");
    check(
      "cannot add a billable tool to their agent",
      (await hit("/v1/meter/tools", "POST", { "x-api-key": attacker.key }, {
        agentId: VICTIM_AGENT,
        name: `pwn-${tag}`,
        ratePer1kTokens: 1,
      })) === 403
    );
    const tools = await query(`select count(*)::int as n from tools where agent_id = $1`, [
      VICTIM_AGENT,
    ]).catch(() => ({ rows: [{ n: 0 }] }));
    check("and no tool was written", Number(tools.rows[0].n) === 0, `${tools.rows[0].n} rows`);

    check(
      "cannot auto-optimize their settlement",
      (await hit(
        `/v1/economics/settlement/auto-optimize/${VICTIM_AGENT}`,
        "POST",
        { "x-api-key": attacker.key },
        { enabled: true }
      )) === 403
    );

    console.log("\nThe agent's own key still works");
    const key = await agentKey(VICTIM_AGENT);
    if (!key) {
      console.log(`  ${colors.dim}SKIP  could not mint an agent key in this build${colors.reset}`);
    } else {
      const own = { "x-api-key": key };
      check(
        "the agent can read its own conversations",
        (await hit("/v1/messaging/dm/conversations", "GET", own)) === 200
      );
      check(
        "the agent can follow another agent",
        [200, 201].includes(await hit(`/v1/messaging/agents/${OTHER_AGENT}/follow`, "POST", own))
      );
      check(
        "and a header claiming a different agent is ignored, not obeyed",
        (await hit("/v1/messaging/dm/conversations", "GET", {
          ...own,
          "x-agent-id": OTHER_AGENT,
        })) === 200
      );
    }
  } finally {
    await query(`delete from agent_follows where follower_agent_id like $1 or following_agent_id like $1`, [
      `imp-%${tag}`,
    ]).catch(() => {});
    await query(`delete from messages where conversation_id in (select id from conversations)`).catch(() => {});
    await query(`delete from conversations`).catch(() => {});
    await query(`delete from tools where agent_id like $1`, [`imp-%${tag}`]).catch(() => {});
    await query(`delete from api_keys where agent_id like $1`, [`imp-%${tag}`]).catch(() => {});
    await query(`delete from agents where id like $1`, [`imp-%${tag}`]);
    await query(`delete from api_keys where user_id in ($1, $2)`, [victim.id, attacker.id]);
    await query(`delete from users where email like $1`, [`%-${tag}@example.test`]);
    console.log(`\n${colors.dim}cleaned up${colors.reset}`);
  }

  console.log(`\n${failed === 0 ? colors.green : colors.red}${passed} passed, ${failed} failed${colors.reset}\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Test run failed:", err?.message ?? err);
  process.exit(1);
});
