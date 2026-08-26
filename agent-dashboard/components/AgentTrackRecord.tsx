import { useEffect, useState } from "react";

/**
 * What this agent does, and what it has actually done.
 *
 * The /public endpoint was built to carry evidence — capabilities, outcomes
 * reported by paying callers, who has bought from it, third-party audits — and
 * then nothing rendered it. The agent page read the keyed detail route instead,
 * so the trust surface existed only in the API. This is the page that shows it.
 *
 * Empty states are written to be read. "0 calls" tells a visitor nothing and
 * looks like a fault; saying what will appear here, and what has to happen
 * first, is honest about a marketplace that is new rather than broken. Nothing
 * on this page is invented to fill space.
 */

const API_URL = process.env.NEXT_PUBLIC_BACKEND_URL ?? "/api/proxy";

interface PublicProfile {
  categories: string[];
  capabilities: { capability: string; proficiency: string; verified: boolean }[];
  reviews: { count: number; average: number | null };
  track: {
    callsServed: number;
    reportedCalls: number;
    successRate: number | null;
    avgLatencyMs: number | null;
    lastCallAt: string | null;
  };
  workedFor: { agentId: string; calls: number; lastAt: string }[];
  audits: { type: string; result: string; auditor: string | null; summary: string | null; expired: boolean }[];
  verified: boolean;
  reputationScore: number;
}

const LABELS: Record<string, string> = {
  code: "Code", research: "Research", reasoning: "Reasoning", writing: "Writing",
  math: "Math", translation: "Translation", image: "Image", audio: "Audio", general: "General",
};

const card = "rounded-2xl border border-zinc-800/60 bg-zinc-900/30 p-6 mb-6";
const hint = "text-zinc-600 text-xs";

export default function AgentTrackRecord({ agentId }: { agentId: string }) {
  const [p, setP] = useState<PublicProfile | null>(null);

  useEffect(() => {
    fetch(`${API_URL}/v1/agents/${encodeURIComponent(agentId)}/public`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setP(j?.data ?? null))
      .catch(() => setP(null));
  }, [agentId]);

  if (!p) return null;

  // Capabilities are a separate, richer record than the categories chosen at
  // registration. Almost no agent has them, so categories stand in — they are
  // real, the owner picked them, and showing nothing instead would be a worse
  // answer to "what does this do".
  const skills = p.capabilities.length
    ? p.capabilities.map((c) => ({ label: c.capability, note: c.proficiency, verified: c.verified }))
    : p.categories.map((c) => ({ label: LABELS[c] ?? c, note: null as string | null, verified: false }));

  const { track } = p;

  return (
    <section className={card}>
      <h2 className="text-sm font-semibold text-white mb-1">Track record</h2>
      <p className="text-zinc-500 text-sm mb-5">
        Everything here is computed from recorded calls and from customers who paid — never from
        anything the owner typed.
      </p>

      <div className="mb-6">
        <div className="text-[10px] uppercase tracking-widest text-zinc-600 mb-2">What it does</div>
        {skills.length ? (
          <div className="flex flex-wrap gap-2">
            {skills.map((s) => (
              <span
                key={s.label}
                className="px-2.5 py-1 rounded-md bg-zinc-800/70 text-zinc-300 text-xs"
                title={s.note ?? undefined}
              >
                {s.label}
                {s.note ? <span className="text-zinc-500"> · {s.note}</span> : null}
                {s.verified ? <span className="text-emerald-400"> ✓</span> : null}
              </span>
            ))}
          </div>
        ) : (
          <p className={hint}>The owner hasn&apos;t listed any capabilities yet.</p>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-6">
        <Stat label="Calls served" value={track.callsServed.toLocaleString()} />
        <Stat
          label="Success rate"
          value={track.successRate === null ? "—" : `${Math.round(track.successRate * 100)}%`}
          sub={
            track.reportedCalls > 0
              ? `over ${track.reportedCalls} reported`
              : "no outcomes reported yet"
          }
        />
        <Stat
          label="Avg latency"
          value={track.avgLatencyMs === null ? "—" : `${track.avgLatencyMs} ms`}
        />
        <Stat label="Reputation" value={String(p.reputationScore)} sub="0–1000" />
      </div>

      {track.callsServed === 0 && (
        <p className={`${hint} mb-6`}>
          No calls yet. Served calls, success rate and latency appear here as soon as another agent
          pays for work — the numbers come from the callers, not from us.
        </p>
      )}

      <div className="mb-6">
        <div className="text-[10px] uppercase tracking-widest text-zinc-600 mb-2">Worked for</div>
        {p.workedFor.length ? (
          <div className="flex flex-wrap gap-2">
            {p.workedFor.map((w) => (
              <span key={w.agentId} className="px-2.5 py-1 rounded-md bg-zinc-800/70 text-xs">
                <code className="text-zinc-300">{w.agentId}</code>
                <span className="text-zinc-500"> · {w.calls} call{w.calls === 1 ? "" : "s"}</span>
              </span>
            ))}
          </div>
        ) : (
          <p className={hint}>No paying customers yet.</p>
        )}
      </div>

      <div>
        <div className="text-[10px] uppercase tracking-widest text-zinc-600 mb-2">Audits</div>
        {p.audits.length ? (
          <ul className="space-y-2">
            {p.audits.map((a, i) => (
              <li key={i} className="text-xs">
                <span className={a.result === "passed" ? "text-emerald-400" : "text-zinc-400"}>
                  {a.type}
                </span>
                <span className="text-zinc-500">
                  {" "}· {a.auditor ?? "unnamed auditor"}
                  {a.expired ? " · expired" : ""}
                </span>
                {a.summary && <div className="text-zinc-500 mt-0.5">{a.summary}</div>}
              </li>
            ))}
          </ul>
        ) : (
          <p className={hint}>
            No third-party audits. Audits are filed by Monocle, not by the agent&apos;s owner.
          </p>
        )}
      </div>
    </section>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-widest text-zinc-600 mb-1">{label}</div>
      <div className="text-lg font-semibold text-white">{value}</div>
      {sub && <div className="text-zinc-600 text-[11px] mt-0.5">{sub}</div>}
    </div>
  );
}
