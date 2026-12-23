"use client";
/**
 * Warns an employee before the server ends the session (owner decision, 22 Dec): 2 hours without activity or 12 hours
 * after sign-in, whichever comes first. The server says how long is left; the check itself never extends the session.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./workspace-sync";

export const WARN_SECONDS = 5 * 60;
const RECHECK_MS = 30_000;
type Remaining = { remainingSeconds: number; endsBy: "idle" | "maximum" };
type Warning = { endsAt: number; endsBy: Remaining["endsBy"] };

/** What to do with the server's answer: show the warning now, or look again later. */
export const nextCheck = (r: Remaining): { warn: boolean; inMs: number } => r.remainingSeconds <= WARN_SECONDS
  ? { warn: true, inMs: Math.min(RECHECK_MS, Math.max(1, r.remainingSeconds) * 1000 + 500) }
  : { warn: false, inMs: (r.remainingSeconds - WARN_SECONDS) * 1000 + 500 };
export const countdown = (seconds: number) => `${Math.floor(Math.max(0, seconds) / 60)}:${String(Math.max(0, seconds) % 60).padStart(2, "0")}`;

export function SessionWarning({ onSignOut }: { onSignOut: () => void }) {
  const [warning, setWarning] = useState<Warning | null>(null);
  const [left, setLeft] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), alive = useRef(false), latest = useRef(0);

  const check = useCallback(async function run(stay = false) {
    clearTimeout(timer.current);
    const mine = ++latest.current;
    let wait = RECHECK_MS;
    try {
      const r = await api<Remaining>(stay ? "/api/auth/session" : "/api/auth/session?check=1", stay ? { method: "POST", json: {} } : {});
      if (!alive.current || mine !== latest.current) return;
      const next = nextCheck(r); wait = next.inMs;
      setLeft(r.remainingSeconds); setError("");
      setWarning(next.warn ? { endsAt: Date.now() + r.remainingSeconds * 1000, endsBy: r.endsBy } : null);
    } catch (e) {
      // An ended session (401) already shows the sign-in page. Anything else is tried again shortly.
      if (!alive.current || mine !== latest.current) return;
      if (stay) setError(e instanceof Error ? e.message : "The session could not be extended. Try again.");
    }
    timer.current = setTimeout(() => void run(), wait);
  }, []);

  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the remaining time is known only to the server
    void check();
    // A sleeping computer or a background tab delays timers, so look again when the page is shown.
    const shown = () => { if (document.visibilityState === "visible") void check(); };
    document.addEventListener("visibilitychange", shown);
    return () => { alive.current = false; clearTimeout(timer.current); document.removeEventListener("visibilitychange", shown); };
  }, [check]);
  useEffect(() => {
    if (!warning) return;
    const tick = setInterval(() => setLeft(Math.max(0, Math.round((warning.endsAt - Date.now()) / 1000))), 1000);
    return () => clearInterval(tick);
  }, [warning]);

  if (!warning) return null;
  const maximum = warning.endsBy === "maximum";
  return <aside className="session-warning" aria-label="Session ending soon">
    <div role="alert"><strong>{maximum ? "Your session is about to end" : "Are you still working?"}</strong>
      <p>{maximum ? "A session has a maximum length and cannot be extended. Finish and save your work, then sign in again." : "You will be signed out because there has been no activity. Stay signed in to keep what you are typing."}</p></div>
    <p className="session-warning-time">Time left <b>{countdown(left)}</b></p>
    {error && <p className="ops-error" role="alert">{error}</p>}
    {maximum ? <button type="button" className="outline-button" onClick={onSignOut}>Save and sign out</button>
      : <button type="button" className="primary-button" disabled={busy} onClick={() => { setBusy(true); void check(true).finally(() => setBusy(false)); }}>{busy ? "One moment…" : "Stay signed in"}</button>}
  </aside>;
}
