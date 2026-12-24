/**
 * Sends a one-time access link by email: an invitation to a new employee, or an activation link to an existing account.
 * Both follow the same rules: links open APP_ORIGIN, the result is recorded without the link, and a link whose email was
 * not certainly sent is withdrawn.
 */
import { fail } from "./http";
import { cancelInvitation, normalizeEmail, validEmail } from "./auth";
import { mailerFrom, recipientAllowed, RECIPIENT_BLOCKED, type Mail } from "./mail";
import { deliver, invitationResults, recordInvitation, type LinkEvent } from "./notify";

type Env = Record<string, unknown>;
export const linkHours = (env: Env) => { const n = Number(env.INVITE_TTL_HOURS); return Number.isFinite(n) && n >= 1 && n <= 336 ? n : 72; };

/** Everything that must be true before a link is created. Returns the mail mode and the address the link opens. */
export async function prepareAccessLink(env: Env, db: D1Database, request: Request, q: { event: LinkEvent; employee: { id: string; name: string }; email: unknown; subject: string; group: boolean }) {
  const noun = q.event;
  const mailer = mailerFrom(env);
  if (!mailer) throw fail(503, `Email is not configured on this server, so no ${noun} was sent. See AUTHENTICATION.md → Email for invitations.`);
  const configured = String(env.APP_ORIGIN || "").split(",")[0].trim().replace(/\/$/, "");
  if (!configured && mailer.mode !== "test") throw fail(503, `APP_ORIGIN (the dashboard address) is not configured, so no ${noun} was sent.`);
  const unknown = ["uncertain", "sending"].includes((await invitationResults(db, q.employee.id))[0]?.status);
  if (q.group && unknown) throw fail(409, `It is not known whether the last ${noun} to ${q.employee.name} was sent, so the group did not send another. Use Resend ${noun} for this employee.`);
  if (mailer.mode !== "test" && typeof q.email === "string" && !recipientAllowed(env, q.email)) {
    // An earlier result that is still unknown stays on record until someone has checked it.
    if (!unknown && validEmail(normalizeEmail(q.email))) await recordInvitation(db, { event: q.event, employeeId: q.employee.id, recipient: q.email, subject: q.subject, status: "blocked", error: RECIPIENT_BLOCKED });
    throw fail(403, `${RECIPIENT_BLOCKED} No ${noun} was issued.`);
  }
  return { mailer, dashboard: configured || new URL(request.url).origin };
}

/** Sends the email of a link that was just created; withdraws the link when it was not certainly sent. */
export async function sendAccessLink(env: Env, db: D1Database, mailer: NonNullable<ReturnType<typeof mailerFrom>>, q: { event: LinkEvent; employeeId: string; accountId: string; token: string; mail: Mail }) {
  const noun = q.event, Noun = noun[0].toUpperCase() + noun.slice(1);
  if (mailer.mode === "test") {
    try { await mailer.send(q.mail); await recordInvitation(db, { event: q.event, employeeId: q.employeeId, recipient: q.mail.to, subject: q.mail.subject, status: "sent" }); } catch (error) { await cancelInvitation(db, q.token); throw error; }
    return;
  }
  // Recorded in the send log without its body: the one-time link is never stored.
  const sent = await deliver(env, db, { dedupeKey: `invite:${q.accountId}:${crypto.randomUUID()}`, audience: "invite", event: q.event, employeeId: q.employeeId, mail: q.mail, keepBody: false });
  if (sent.status === "sent") return;
  await cancelInvitation(db, q.token);
  // Outcome unknown: the email may still arrive, but its link no longer works. Never re-sent automatically.
  if (sent.status === "uncertain") throw fail(502, `Microsoft 365 did not confirm the ${noun} email. The ${noun} was cancelled, so if that email arrives its link will not work. Send a new ${noun} when ready.`);
  throw fail(sent.status === "blocked" ? 403 : 502, `${sent.last_error || `The ${noun} email could not be sent.`} ${noun === "invitation" ? "No invitation was issued" : `${Noun} link withdrawn`}; please retry.`);
}
