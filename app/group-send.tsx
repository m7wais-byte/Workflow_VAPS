"use client";
/** Sending one-time links to several employees: one request each, in turn. Used by invitations and account activation. */
import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "./workspace-sync";

export type Recipient = { employeeId: string; name: string; email: string };
type Outcome = Recipient & { state: "waiting" | "sending" | "sent" | "not-sent"; note?: string; testLink?: string };

export function useGroupSend(path: string) {
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null), [sending, setSending] = useState(false);
  const stop = useRef(false);
  useEffect(() => { stop.current = false; return () => { stop.current = true; }; }, []);
  /** keepWorkingLinks: employees whose link still works are refused; false replaces their link (a deliberate resend).
   *  A failure is noted and the rest continue. Nothing is retried by itself. */
  async function send(recipients: Recipient[], keepWorkingLinks = true) {
    const update = (id: string, change: Partial<Outcome>) => setOutcomes((all) => (all || []).map((o) => o.employeeId === id ? { ...o, ...change } : o));
    setSending(true); setOutcomes(recipients.map((r) => ({ ...r, state: "waiting" }))); stop.current = false;
    for (const r of recipients) {
      if (stop.current) { update(r.employeeId, { state: "not-sent", note: "Stopped before this one." }); continue; }
      update(r.employeeId, { state: "sending" });
      try {
        const done = await api<{ testLink?: string }>(path, { method: "POST", json: { employeeId: r.employeeId, email: r.email, group: keepWorkingLinks } });
        update(r.employeeId, { state: "sent", testLink: done.testLink });
      } catch (e) {
        update(r.employeeId, { state: "not-sent", note: e instanceof Error ? e.message : "The email could not be sent." });
        if (e instanceof ApiError && e.signedOut) stop.current = true;
      }
    }
    setSending(false);
  }
  return { outcomes, sending, send, stopSending: () => { stop.current = true; }, close: () => setOutcomes(null) };
}

export function GroupSendResults({ group, label }: { group: ReturnType<typeof useGroupSend>; label: string }) {
  const { outcomes, sending } = group;
  if (!outcomes) return null;
  const done = outcomes.filter((o) => o.state === "sent" || o.state === "not-sent").length;
  return <div className="temp-password" aria-label={label}><h3 role="status">{sending ? `Sending ${Math.min(done + 1, outcomes.length)} of ${outcomes.length}…` : `${outcomes.filter((o) => o.state === "sent").length} of ${outcomes.length} sent`}</h3>
    <ul>{outcomes.map((o) => <li key={o.employeeId}><strong>{o.name}</strong> · {{ waiting: "Waiting", sending: "Sending…", sent: "Sent to " + o.email, "not-sent": "Not completed" }[o.state]}{o.note && <small>{o.note}</small>}{o.testLink && <small><code className="invite-link">{o.testLink}</code></small>}</li>)}</ul>
    {sending ? <button type="button" className="outline-button" onClick={group.stopSending}>Stop after this one</button> : <button type="button" className="outline-button" onClick={group.close}>Close</button>}</div>;
}
