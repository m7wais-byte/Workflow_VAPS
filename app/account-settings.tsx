"use client";
/**
 * Settings → Sign-in accounts (Sites edition).
 * - The Administrator sets each employee's work email and access role and sends invitations. An invited account becomes
 *   active only when the employee sets their password from the emailed one-time link.
 * - Group invitations: the Administrator ticks employees (nobody is ticked in advance), confirms the list, and one
 *   request per employee is sent in turn. The recorded result of each email decides who may be ticked again.
 * - Holders of Manage authorization keep the existing account actions (email change, password reset, sign out
 *   everywhere, deactivate / reactivate). The server checks every action.
 */
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./workspace-sync";
import { appStorage } from "./app-storage";
import { accessRole, accessRoleLabels, accessRolesKey, storedSuperUsers } from "./authorization";
import { ukDateTime } from "./uk-format";
import { BackupPanel } from "./backup-panel";
import { EmailLog } from "./email-log";
import { SessionList } from "./session-list";
import { canInviteInGroup, invitationState, isFailedInvitation, type InvitationState } from "./invitation-status";
import type { Employee } from "./employee-directory";

type Account = { id: string; username: string; email: string | null; employeeId: string; active: boolean; mustChangePassword: boolean; passwordChangedAt: string | null; createdAt: string; activeSessions: number; activatedAt: string | null; lastSignInAt: string | null; invitedAt: string | null; invitationExpiresAt: string | null };
type Issued = { username: string; temporaryPassword: string; employee: string };
type Result = { employeeId: string; recipient: string; status: string; error: string | null; at: string };
type Outcome = { employeeId: string; name: string; email: string; state: "waiting" | "sending" | "sent" | "not-sent"; note?: string; testLink?: string };
type Sent = { employee: string; email: string; expiresAt: string; testLink?: string };

export function AccountSettings({ employees, meAccountId, positionOf, isAdministrator }: { employees: Employee[]; meAccountId: string; positionOf: (e: Employee) => string; isAdministrator: boolean }) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState(""), [message, setMessage] = useState(""), [busy, setBusy] = useState("");
  const [emails, setEmails] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState("");
  const [issued, setIssued] = useState<Issued | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  const [superUsers, setSuperUsers] = useState<string[]>(() => storedSuperUsers());
  const [invitations, setInvitations] = useState<{ results: Result[]; dashboard: string | null; mail: string | null }>({ results: [], dashboard: null, mail: null });
  const [picked, setPicked] = useState<string[]>([]), [confirming, setConfirming] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);
  const [showSessions, setShowSessions] = useState("");
  const stop = useRef(false);
  useEffect(() => { stop.current = false; return () => { stop.current = true; }; }, []);
  const reload = useCallback(() => Promise.all([api<{ accounts: Account[] }>("/api/admin/accounts"), isAdministrator ? api<typeof invitations>("/api/admin/invitations") : null])
    .then(([a, i]) => { setAccounts(a.accounts); if (i) setInvitations(i); setError(""); }).catch((e: Error) => setError(e.message)), [isAdministrator]);
  useEffect(() => { void reload(); }, [reload]);
  const name = (id: string) => employees.find((e) => e.id === id)?.name || id;
  async function run(key: string, work: () => Promise<void>) {
    setBusy(key); setError(""); setMessage("");
    try { await work(); await reload(); } catch (e) { setError(e instanceof Error ? e.message : "The account could not be changed."); } finally { setBusy(""); }
  }
  /** Work email shown in the form: what was typed, else the account's, else the directory's contact email. */
  const emailFor = (e: Employee, a?: Account) => emails[e.id] ?? a?.email ?? e.email ?? "";
  const byEmployee = new Map((accounts || []).map((a) => [a.employeeId, a])), lastResult = new Map(invitations.results.map((r) => [r.employeeId, r]));
  const stateOf = (e: Employee): InvitationState => invitationState({ eligible: e.active && accessRole(e.id, superUsers) !== "administrator", email: emailFor(e, byEmployee.get(e.id)), account: byEmployee.get(e.id), last: lastResult.get(e.id) });
  const selectable = employees.filter((e) => canInviteInGroup(stateOf(e))), chosen = selectable.filter((e) => picked.includes(e.id));
  const pick = (list: Employee[]) => { setPicked(list.map((e) => e.id)); setConfirming(false); };
  /** One request per employee, in turn: a failure is noted and the rest continue. Nothing is retried by itself. */
  async function inviteGroup() {
    const list: Outcome[] = chosen.map((e) => ({ employeeId: e.id, name: e.name, email: emailFor(e, byEmployee.get(e.id)).trim(), state: "waiting" }));
    const update = (id: string, change: Partial<Outcome>) => setOutcomes((all) => (all || []).map((o) => o.employeeId === id ? { ...o, ...change } : o));
    setBusy("group"); setConfirming(false); setError(""); setMessage(""); setSent(null); setOutcomes(list); stop.current = false;
    for (const o of list) {
      if (stop.current) { update(o.employeeId, { state: "not-sent", note: "Stopped before this one." }); continue; }
      update(o.employeeId, { state: "sending" });
      try {
        const r = await api<{ testLink?: string }>("/api/admin/invitations", { method: "POST", json: { employeeId: o.employeeId, email: o.email, group: true } });
        update(o.employeeId, { state: "sent", testLink: r.testLink });
      } catch (e) {
        update(o.employeeId, { state: "not-sent", note: e instanceof Error ? e.message : "The invitation could not be sent." });
        if (e instanceof ApiError && e.signedOut) stop.current = true;
      }
    }
    setPicked([]); await reload(); setBusy("");
  }
  const invite = (e: Employee, a?: Account) => { if (stateOf(e) === "interrupted" && !window.confirm(`It is not known whether the last invitation to ${e.name} was sent. If it is in the Sent Items of the sending mailbox, its link works and nothing more is needed. Send a new invitation anyway? The earlier link stops working.`)) return; return run("invite:" + e.id, async () => {
    const r = await api<{ email: string; expiresAt: string; testLink?: string }>("/api/admin/invitations", { method: "POST", json: { employeeId: e.id, email: emailFor(e, a) } });
    setSent({ employee: e.name, email: r.email, expiresAt: r.expiresAt, testLink: r.testLink });
    const { [e.id]: _done, ...rest } = emails; void _done; setEmails(rest);
  }); };
  /** Access role: saved as the shared Super User list; the server accepts it only from the Administrator. */
  const setRole = (e: Employee, role: "super" | "normal") => {
    const next = role === "super" ? [...new Set([...superUsers, e.id])] : superUsers.filter((id) => id !== e.id);
    try { appStorage()!.setItem(accessRolesKey, JSON.stringify({ superUsers: next })); setSuperUsers(next); setMessage(`${e.name} is now a ${role === "super" ? "Super User" : "Normal User"}.`); setError(""); }
    catch { setError("The access role could not be saved."); }
  };
  const saveEmail = (account: Account) => run("email:" + account.id, async () => {
    const r = await api<{ email: string | null }>(`/api/admin/accounts/${encodeURIComponent(account.id)}`, { method: "POST", json: { action: "set-email", email: emails[account.employeeId] ?? "" } });
    setEditing(""); setMessage(r.email ? `${name(account.employeeId)} signs in with ${r.email} or employee ID ${account.employeeId}.` : `${name(account.employeeId)} signs in with employee ID ${account.employeeId} only.`);
  });
  const act = (account: Account, action: "reset-password" | "revoke-sessions" | "deactivate" | "reactivate") => {
    const who = name(account.employeeId);
    const label = { "reset-password": `Issue a new temporary password for ${who}? Their current password stops working and every session is signed out.`, "revoke-sessions": `Sign ${who} out of every device?`, deactivate: `Deactivate ${who}? They are signed out and cannot sign in until reactivated. Their work and history are kept.`, reactivate: `Reactivate ${who}?` }[action];
    if (!window.confirm(label)) return;
    void run(action + ":" + account.id, async () => {
      const r = await api<{ temporaryPassword?: string }>(`/api/admin/accounts/${encodeURIComponent(account.id)}`, { method: "POST", json: { action } });
      if (action !== "reactivate") setShowSessions("");
      if (r.temporaryPassword) setIssued({ username: account.employeeId, temporaryPassword: r.temporaryPassword, employee: who });
      else setMessage(action === "revoke-sessions" ? `${who} was signed out of every device.` : action === "deactivate" ? `${who} was deactivated.` : `${who} was reactivated.`);
    });
  };
  const status = (e: Employee, a?: Account) => {
    if (!a?.activatedAt) {
      const last = lastResult.get(e.id), state = stateOf(e);
      if (!isAdministrator) return !a ? <>Not invited</> : a.invitationExpiresAt ? <>Invitation sent<small>Link expires {ukDateTime(a.invitationExpiresAt)}</small></> : <>Invitation expired</>;
      if (state === "sent") return <>Invitation sent<small>Link expires {ukDateTime(a!.invitationExpiresAt!)}</small></>;
      if (state === "unconfirmed") return <><strong>Not confirmed</strong><small>The last email may have arrived, but its link was cancelled. Use Resend invitation, and tell the employee to use the newest email.</small></>;
      if (state === "interrupted") return <><strong>Not confirmed</strong><small>The link works, but its email may not have been sent. If it is not in Sent Items, use Resend invitation.</small></>;
      if (state === "failed") return <><strong>Invitation failed</strong><small>{last?.error || "It was not sent."} {last && ukDateTime(last.at)}</small></>;
      if (state === "blocked") return <><strong>Not sent</strong><small>The address was not on the allowed recipients list. {last && ukDateTime(last.at)}</small></>;
      if (state === "expired") return <>Invitation expired or cancelled<small>Send a new invitation</small></>;
      return <>Not invited{state === "no-email" && <small>No work email</small>}</>;
    }
    return <>{a.active ? "Active" : "Deactivated"}{a.mustChangePassword ? " · temporary password" : ""}<small>{a.lastSignInAt ? "Last sign-in " + ukDateTime(a.lastSignInAt) : "Not signed in yet"} · {a.activeSessions} session(s)</small></>;
  };
  const columns = isAdministrator ? 6 : 5, failed = selectable.filter((e) => isFailedInvitation(stateOf(e))), fresh = selectable.filter((e) => stateOf(e) === "not-invited");
  return <><section className="panel settings-panel account-settings">
    <div className="panel-heading"><div><h2>Sign-in accounts</h2><p>Access is by invitation only. {isAdministrator ? "Enter the work email, choose the access level and send the invitation." : "The Administrator sends invitations and sets access levels."} The employee sets their own password from the emailed link; the account becomes active only then. They sign in with their work email or their fixed employee ID.</p>
      <p className="role-legend"><strong>Super User:</strong> the extra permissions configured in Authorization. <strong>Normal User:</strong> jobs assigned to them only (including jobs covered by a workflow duty assigned to them). Roles never grant workflow duties or approvals.</p></div></div>
    {sent && <div className="temp-password" role="status"><h3>Invitation sent to {sent.employee}</h3><p>Emailed to <strong>{sent.email}</strong>. The link works once and expires {ukDateTime(sent.expiresAt)}.</p>
      {sent.testLink && <><p><strong>Test mail mode:</strong> no email was sent. Open this link to complete the invitation:</p><p><code className="invite-link">{sent.testLink}</code></p></>}
      <button type="button" className="outline-button" onClick={() => setSent(null)}>Close</button></div>}
    {issued && <div className="temp-password" role="status"><h3>Temporary password for {issued.employee}</h3><p>Employee ID <strong>{issued.username}</strong> · Temporary password <code>{issued.temporaryPassword}</code></p><p>Give it to the employee in person or by phone. It is shown only once and must be changed at first sign-in.</p><button type="button" className="outline-button" onClick={() => setIssued(null)}>I have recorded it</button></div>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    {!accounts && !error && <p role="status">Loading accounts…</p>}
    {accounts && isAdministrator && <div className="group-invite" role="group" aria-label="Group invitations">
      <strong>{chosen.length} selected</strong>
      <button type="button" className="outline-button" disabled={!!busy || !fresh.length} onClick={() => pick(fresh)}>Select not invited ({fresh.length})</button>
      <button type="button" className="outline-button" disabled={!!busy || !failed.length} onClick={() => pick(failed)}>Select failed ({failed.length})</button>
      <button type="button" className="outline-button" disabled={!!busy || !chosen.length} onClick={() => pick([])}>Clear</button>
      <button type="button" className="primary-button" disabled={!!busy || !chosen.length} onClick={() => { setConfirming(true); setOutcomes(null); }}>Send {chosen.length || ""} invitation{chosen.length === 1 ? "" : "s"}…</button>
      <p className="muted-text">Employees who already have an account are not invited again. They set a password with Forgot your password on the sign-in page.</p>
    </div>}
    {confirming && !!chosen.length && <div className="temp-password" role="dialog" aria-label="Confirm invitations"><h3>Send {chosen.length} invitation{chosen.length === 1 ? "" : "s"}?</h3>
      <p>One email to each employee below. The links open <strong>{invitations.dashboard || (typeof window === "undefined" ? "" : window.location.origin)}</strong>{invitations.mail === "test" ? " (test mail mode: nothing is really sent)" : ""}.</p>
      <ul>{chosen.map((e) => <li key={e.id}>{e.name} · {emailFor(e, byEmployee.get(e.id))}</li>)}</ul>
      <div className="row-actions"><button type="button" onClick={() => void inviteGroup()}>Send now</button><button type="button" onClick={() => setConfirming(false)}>Cancel</button></div></div>}
    {outcomes && <div className="temp-password" aria-label="Invitation results"><h3 role="status">{busy === "group" ? `Sending ${outcomes.filter((o) => o.state === "sent" || o.state === "not-sent").length + 1 > outcomes.length ? outcomes.length : outcomes.filter((o) => o.state === "sent" || o.state === "not-sent").length + 1} of ${outcomes.length}…` : `${outcomes.filter((o) => o.state === "sent").length} of ${outcomes.length} sent`}</h3>
      <ul>{outcomes.map((o) => <li key={o.employeeId}><strong>{o.name}</strong> · {{ waiting: "Waiting", sending: "Sending…", sent: "Sent to " + o.email, "not-sent": "Not completed" }[o.state]}{o.note && <small>{o.note}</small>}{o.testLink && <small><code className="invite-link">{o.testLink}</code></small>}</li>)}</ul>
      {busy === "group" ? <button type="button" className="outline-button" onClick={() => { stop.current = true; }}>Stop after this one</button> : <button type="button" className="outline-button" onClick={() => setOutcomes(null)}>Close</button>}</div>}
    {accounts && <div className="client-table-wrap"><table className="client-table"><thead><tr>{isAdministrator && <th>Invite</th>}<th>Employee</th><th>Work email</th><th>Access</th><th>Status</th><th>Actions</th></tr></thead><tbody>
      {employees.map((e) => { const a = byEmployee.get(e.id), role = accessRole(e.id, superUsers), pending = !a?.activatedAt, state = stateOf(e); return <Fragment key={e.id}><tr>
        {isAdministrator && <td>{pending && role !== "administrator" && <input type="checkbox" aria-label={`Include ${e.name} in the group invitation`} disabled={!!busy || !canInviteInGroup(state)} checked={canInviteInGroup(state) && picked.includes(e.id)} onChange={(ev) => { setConfirming(false); setPicked(ev.target.checked ? [...picked, e.id] : picked.filter((id) => id !== e.id)); }} />}</td>}
        <th scope="row">{e.name}<small>{positionOf(e)}{e.active ? "" : " · employee inactive"}</small><small className="employee-id">ID {e.id}</small></th>
        <td>{pending
          ? (isAdministrator && e.active ? <input type="email" aria-label={`Work email for ${e.name}`} autoComplete="off" placeholder="name@company" value={emailFor(e, a)} onChange={(ev) => setEmails({ ...emails, [e.id]: ev.target.value })} /> : (a?.email || "—"))
          : editing === a!.id
            ? <form className="email-edit" onSubmit={(ev) => { ev.preventDefault(); saveEmail(a!); }}><input type="email" aria-label={`Work email for ${e.name}`} autoComplete="off" value={emails[e.id] ?? ""} onChange={(ev) => setEmails({ ...emails, [e.id]: ev.target.value })} placeholder="Leave empty to remove" /><button type="submit" disabled={!!busy}>{busy === "email:" + a!.id ? "Saving…" : "Save"}</button><button type="button" onClick={() => setEditing("")}>Cancel</button></form>
            : <>{a!.email || <span className="muted-text">No email</span>}<button type="button" className="text-button" disabled={!!busy} onClick={() => { setEditing(a!.id); setEmails({ ...emails, [e.id]: a!.email || "" }); setError(""); }}>{a!.email ? "Change" : "Add email"}</button></>}</td>
        <td>{role === "administrator" ? <strong>Administrator</strong> : isAdministrator ? <select aria-label={`Access for ${e.name}`} value={role} onChange={(ev) => setRole(e, ev.target.value as "super" | "normal")}><option value="super">{accessRoleLabels.super}</option><option value="normal">{accessRoleLabels.normal}</option></select> : accessRoleLabels[role]}</td>
        <td>{status(e, a)}</td>
        <td><div className="row-actions">
          {pending && isAdministrator && e.active && <button type="button" disabled={!!busy || !emailFor(e, a).trim()} onClick={() => void invite(e, a)}>{busy === "invite:" + e.id ? "Sending…" : a?.invitedAt ? "Resend invitation" : "Send invitation"}</button>}
          {a && !pending && <>
            <button type="button" disabled={!!busy} onClick={() => act(a, "reset-password")}>Reset password</button>
            <button type="button" aria-expanded={showSessions === a.id} disabled={!a.activeSessions && showSessions !== a.id} onClick={() => setShowSessions(showSessions === a.id ? "" : a.id)}>{showSessions === a.id ? "Hide sessions" : `Sessions (${a.activeSessions})`}</button>
            <button type="button" disabled={!!busy || !a.activeSessions} onClick={() => act(a, "revoke-sessions")}>Sign out everywhere</button>
            {a.id !== meAccountId && <button type="button" disabled={!!busy} onClick={() => act(a, a.active ? "deactivate" : "reactivate")}>{a.active ? "Deactivate" : "Reactivate"}</button>}
          </>}
          {a && pending && a.invitationExpiresAt && isAdministrator && <button type="button" disabled={!!busy} onClick={() => act(a, "deactivate")}>Cancel invitation</button>}
        </div></td>
      </tr>{a && showSessions === a.id && <tr className="session-row"><td colSpan={columns}><SessionList key={a.id} accountId={a.id} who={e.name} onChanged={() => void reload()} /></td></tr>}</Fragment>; })}
    </tbody></table></div>}
  </section>
  {isAdministrator && <><EmailLog /><BackupPanel /></>}</>;
}
