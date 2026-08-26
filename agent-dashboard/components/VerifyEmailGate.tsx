import { useState } from "react";
import { RevealedKey } from "./ApiKeyPanel";
import { sendVerificationCode, verifyEmail } from "../lib/auth-api";

/**
 * Stand between an unverified account and the app.
 *
 * The middleware can only see whether a session cookie exists — it runs on the
 * edge with no way to validate it, let alone read whether the email behind it is
 * verified. So an unverified user reached /dashboard, /profile and
 * /agents/register, got a page that looked entirely functional, and then had
 * every single action refused with AUTH_EMAIL_NOT_VERIFIED. The app appeared
 * broken when it was working exactly as designed.
 *
 * Verifying happens HERE rather than by redirecting to /login. A redirect would
 * be a smaller change and a worse one: it throws away where the person was
 * trying to go, and it looks like being signed out, which is the thing they just
 * did something about.
 *
 * One detail this must not get wrong: first verification mints the developer's
 * API key and returns it exactly once, in this response and nowhere else. If
 * that happens here, the key has to be shown here — sending them onward would
 * destroy it.
 */
export default function VerifyEmailGate({ email }: { email: string | null }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [issuedKey, setIssuedKey] = useState<string | null>(null);

  async function submit() {
    if (!/^\d{6}$/.test(code)) {
      setError("Enter the 6-digit code from your email.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { user, apiKey } = await verifyEmail(code);
      if (!user.emailVerified) {
        setError("That didn't verify. Try a fresh code.");
        return;
      }
      if (apiKey) {
        setIssuedKey(apiKey);
        return;
      }
      // Full reload rather than a client-side transition: everything on the
      // page was rendered for someone who could not act yet.
      window.location.reload();
    } catch (err: any) {
      setError(err?.message ?? "Couldn't verify that code.");
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { sent, email: to } = await sendVerificationCode();
      setNotice(
        sent
          ? `New code sent to ${to}.`
          : "We made a fresh code but couldn't email it. Try again shortly."
      );
    } catch (err: any) {
      setError(err?.message ?? "Couldn't send a code.");
    } finally {
      setBusy(false);
    }
  }

  if (issuedKey) {
    return (
      <div className="max-w-md mx-auto py-16">
        <h1 className="text-white text-lg font-semibold mb-1">Your API key</h1>
        <p className="text-zinc-500 text-sm mb-5">
          Email verified. This is the only time it is shown — Monocle stores only a hash, so it
          cannot be recovered, only replaced.
        </p>
        <RevealedKey keyValue={issuedKey} onDone={() => window.location.reload()} />
      </div>
    );
  }

  return (
    <div className="max-w-md mx-auto py-16">
      <h1 className="text-white text-lg font-semibold mb-1">Verify your email</h1>
      <p className="text-zinc-500 text-sm mb-6">
        {email ? (
          <>
            We sent a 6-digit code to <span className="text-zinc-300">{email}</span>. Registering
            agents, keys and payouts all need a verified address, so this is the one step before
            everything else.
          </>
        ) : (
          "Enter the 6-digit code we emailed you."
        )}
      </p>

      <input
        type="text"
        inputMode="numeric"
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
        onKeyDown={(e) => e.key === "Enter" && submit()}
        placeholder="123456"
        aria-label="Verification code"
        className="w-full px-4 py-3 bg-zinc-950 border border-zinc-800/60 rounded-lg text-white text-sm tracking-[0.4em] text-center mb-3 focus:outline-none focus:border-zinc-600"
      />

      <button
        onClick={submit}
        disabled={busy || !/^\d{6}$/.test(code)}
        className="w-full py-2.5 bg-white text-zinc-900 rounded-lg text-sm font-semibold hover:bg-zinc-200 disabled:opacity-50 transition-colors mb-3"
      >
        {busy ? "Verifying…" : "Verify"}
      </button>

      <button
        onClick={resend}
        disabled={busy}
        className="w-full py-2 text-zinc-500 hover:text-white text-sm transition-colors"
      >
        Send a new code
      </button>

      {error && <p className="text-red-400 mt-4 text-sm text-center">{error}</p>}
      {notice && <p className="text-emerald-400 mt-4 text-sm text-center">{notice}</p>}
    </div>
  );
}
