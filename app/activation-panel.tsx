"use client";
/**
 * Settings → Sign-in accounts → Account activation (MA001 only): the accounts that already exist, who still has to choose
 * a password, and the emails that let them. Nobody is ticked in advance and nothing is sent before the names and
 * addresses are confirmed. The server decides again on every send (app/api/admin/activations/route.ts).
 */
import { useState } from "react";
import { ukDateTime } from "./uk-format";
import { GroupSendResults, useGroupSend } from "./group-send";
import { activationState, canSendActivation, isFailedActivation, type ActivationState } from "./invitation-status";
import type { Employee } from "./employee-directory";

export type ActivationAccount = { id: string; employeeId: string; email: string | null; active: boolean; activatedAt: string | null; passwordCancelled: boolean; firstSignInAt: string | null; lastSignInAt: string | null; invitedAt: string | null; invitationExpiresAt: string | null };
type Result = { employeeId: string; status: string; error: string | null; at: string };
type Row = { e: Employee; a: ActivationAccount; state: ActivationState; last?: Result };

const labels: Record<ActivationState, string> = { activated: "Activated", waiting: "Waiting for the employee", "not-sent": "Not sent yet", expired: "Link expired or cancelled", failed: "Sending failed", blocked: "Not sent: address not allowed", unconfirmed: "Not confirmed", interrupted: "Not confirmed", "no-email": "No work email", postponed: "Postponed", deactivated: "Deactivated" };
const counters: { label: string; states: ActivationState[] }[] = [
  { label: "Activated", states: ["activated"] }, { label: "Waiting", states: ["waiting"] }, { label: "Not sent yet", states: ["not-sent", "no-email"] },
  { label: "Link expired", states: ["expired"] }, { label: "Sending failed", states: ["failed", "blocked"] }, { label: "Not confirmed", states: ["unconfirmed", "interrupted"] }, { label: "Postponed", states: ["postponed", "deactivated"] },
];

export function ActivationPanel({ employees, accounts, results, dashboard, testMail, busy, onBusy, onReload }: { employees: Employee[]; accounts: ActivationAccount[]; results: Result[]; dashboard: string; testMail: boolean; busy: boolean; onBusy: (busy: boolean) => void; onReload: () => Promise<unknown> }) {
  const [picked, setPicked] = useState<string[]>([]), [preview, setPreview] = useState<Row[] | null>(null);
  const group = useGroupSend("/api/admin/activations");
  const last = new Map(results.map((r) => [r.employeeId, r]));
  const rows: Row[] = employees.flatMap((e) => {
    const a = accounts.find((x) => x.employeeId === e.id);
    return a?.activatedAt ? [{ e, a, last: last.get(e.id), state: activationState({ employeeActive: e.active, email: a.email || "", account: a, last: last.get(e.id) }) }] : [];
  });
  if (!rows.length) return null;
  const ready = rows.filter((r) => canSendActivation(r.state)), chosen = ready.filter((r) => picked.includes(r.e.id));
  const fresh = ready.filter((r) => r.state === "not-sent"), failed = ready.filter((r) => isFailedActivation(r.state));
  const pick = (list: Row[]) => { setPicked(list.map((r) => r.e.id)); setPreview(null); };
  async function send(list: Row[], resend = false) {
    setPreview(null); onBusy(true);
    try { await group.send(list.map((r) => ({ employeeId: r.e.id, name: r.e.name, email: r.a.email || "" })), !resend); setPicked([]); await onReload(); } finally { onBusy(false); }
  }
  const resend = (r: Row) => {
    const why = r.state === "interrupted" ? `It is not known whether the last email to ${r.e.name} was sent. If it is in the Sent Items of the sending mailbox, its link works and nothing more is needed.` : r.state === "waiting" ? `${r.e.name} already has a link that works until ${ukDateTime(r.a.invitationExpiresAt!)}.` : "";
    if (window.confirm(`${why ? why + " " : ""}Send a new activation email to ${r.e.name} at ${r.a.email}?${why ? " The earlier link stops working." : ""}`)) void send([r], true);
  };
  const detail = ({ state, a, last: l }: Row) => state === "waiting" ? `Link expires ${ukDateTime(a.invitationExpiresAt!)}`
    : state === "failed" ? `${l?.error || "It was not sent."} ${l ? ukDateTime(l.at) : ""}`
    : state === "unconfirmed" ? "The last email may have arrived, but its link was cancelled. Resend, and tell the employee to use the newest email."
    : state === "interrupted" ? "The link works, but its email may not have been sent. If it is not in Sent Items, resend."
    : state === "postponed" ? "Sign-in is off. The employee can still be assigned work." : "";
  return <section className="panel settings-panel account-settings activation-panel" aria-labelledby="activation-title">
    <div className="panel-heading"><div><h2 id="activation-title">Account activation</h2><p>For employees who already have an account. Each receives a personal link to choose a password; it works once. Their employee ID, photo and permissions stay as they are, and nothing changes until they use the link. Employees who already chose a password are not included. New employees are invited in Sign-in accounts below.</p></div></div>
    <dl className="activation-counts">{counters.map((c) => <div key={c.label}><dt>{c.label}</dt><dd>{rows.filter((r) => c.states.includes(r.state)).length}</dd></div>)}</dl>
    <div className="group-invite" role="group" aria-label="Activation emails">
      <strong>{chosen.length} selected</strong>
      <button type="button" className="outline-button" disabled={busy || !fresh.length} onClick={() => pick(fresh)}>Select not sent ({fresh.length})</button>
      <button type="button" className="outline-button" disabled={busy || !failed.length} onClick={() => pick(failed)}>Select failed ({failed.length})</button>
      <button type="button" className="outline-button" disabled={busy || !chosen.length} onClick={() => pick([])}>Clear</button>
      <button type="button" className="primary-button" disabled={busy || !chosen.length} onClick={() => { group.close(); setPreview(chosen); }}>Send Activation Emails</button>
    </div>
    {preview && <div className="temp-password" role="dialog" aria-label="Confirm activation emails"><h3>Send {preview.length} activation email{preview.length === 1 ? "" : "s"}?</h3>
      <p>Check the names and addresses. The links open <strong>{dashboard}</strong>{testMail ? " (test mail mode: nothing is really sent)" : ""}.</p>
      <ul>{preview.map((r) => <li key={r.e.id}>{r.e.name} · {r.a.email}</li>)}</ul>
      <div className="row-actions"><button type="button" onClick={() => void send(preview)}>Send now</button><button type="button" onClick={() => setPreview(null)}>Cancel</button></div></div>}
    <GroupSendResults group={group} label="Activation email results" />
    <div className="client-table-wrap"><table className="client-table"><thead><tr><th>Send</th><th>Employee</th><th>Work email</th><th>Status</th><th>First sign-in</th><th>Last sign-in</th><th>Actions</th></tr></thead><tbody>
      {rows.map((r) => <tr key={r.e.id}>
        <td>{canSendActivation(r.state) && <input type="checkbox" aria-label={`Send ${r.e.name} an activation email`} disabled={busy} checked={picked.includes(r.e.id)} onChange={(ev) => { setPreview(null); setPicked(ev.target.checked ? [...picked, r.e.id] : picked.filter((id) => id !== r.e.id)); }} />}</td>
        <th scope="row">{r.e.name}<small className="employee-id">ID {r.e.id}</small></th>
        <td>{r.a.email || <span className="muted-text">No email</span>}</td>
        <td><span className={"activation-state is-" + r.state}>{labels[r.state]}</span>{detail(r) && <small>{detail(r)}</small>}</td>
        <td>{r.a.firstSignInAt ? ukDateTime(r.a.firstSignInAt) : "—"}</td><td>{r.a.lastSignInAt ? ukDateTime(r.a.lastSignInAt) : "—"}</td>
        <td><div className="row-actions">{["waiting", "unconfirmed", "interrupted", "expired", "failed", "blocked"].includes(r.state) && <button type="button" disabled={busy} onClick={() => resend(r)}>Resend</button>}</div></td>
      </tr>)}
    </tbody></table></div>
  </section>;
}
