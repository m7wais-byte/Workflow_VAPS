"use client";
/**
 * The current sessions of one account, with an End button for each. Used in My Profile (own account) and in Settings →
 * Sign-in accounts (any account, Manage authorization). This device has no End button: Sign out saves waiting edits first.
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "./workspace-sync";
import { ukDateTime } from "./uk-format";

type Session = { id: string; device: string | null; signedInAt: string; lastSeenAt: string; expiresAt: string; current: boolean };

/** `accountId` = an administrator's view of that account; without it, the signed-in employee's own sessions. */
export function SessionList({ accountId, who, onChanged }: { accountId?: string; who?: string; onChanged?: () => void }) {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState(""), [message, setMessage] = useState(""), [busy, setBusy] = useState("");
  const path = accountId ? `/api/admin/accounts/${encodeURIComponent(accountId)}` : "/api/auth/sessions";
  const reload = useCallback(() => api<{ sessions: Session[] }>(path).then((r) => setSessions(r.sessions)).catch((e: Error) => setError(e.message)), [path]);
  useEffect(() => { void reload(); }, [reload]);
  async function end(key: string, json: object, done: string) {
    setBusy(key); setError(""); setMessage("");
    try { await api(path, { method: "POST", json }); setMessage(done); onChanged?.(); }
    catch (e) { setError(e instanceof Error ? e.message : "The session could not be ended."); }
    finally { await reload(); setBusy(""); }
  }
  const others = (sessions || []).filter((s) => !s.current);
  return <div className="session-list">
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    {!sessions && !error && <p role="status">Loading sessions…</p>}
    {sessions && !sessions.length && <p className="muted-text">{who || "This employee"} is not signed in on any device.</p>}
    {!!sessions?.length && <ul>{sessions.map((s) => <li key={s.id}>
      <div><strong>{s.device || "Unknown device"}</strong>{s.current && <span className="this-device">This device</span>}
        <small>Signed in {ukDateTime(s.signedInAt)} · Last active {ukDateTime(s.lastSeenAt)} · Ends by {ukDateTime(s.expiresAt)}</small></div>
      {!s.current && <button type="button" className="outline-button" disabled={!!busy} aria-label={`End session: ${s.device || "Unknown device"}, signed in ${ukDateTime(s.signedInAt)}`}
        onClick={() => void end(s.id, accountId ? { action: "end-session", sessionId: s.id } : { sessionId: s.id }, `${s.device || "The device"} was signed out.`)}>{busy === s.id ? "Ending…" : "End session"}</button>}
    </li>)}</ul>}
    {!accountId && others.length > 1 && <button type="button" className="outline-button" disabled={!!busy} onClick={() => void end("others", { others: true }, "Every other device was signed out.")}>Sign out all other devices</button>}
  </div>;
}
