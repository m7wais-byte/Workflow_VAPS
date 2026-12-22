import { apiEnv } from "../../../../server/env";
import { signedIn } from "../../../../server/api";
import { fail, readJson, reply } from "../../../../server/http";
import { audit, cancelInvitation, createInvitation, normalizeEmail, validEmail } from "../../../../server/auth";
import { INVITATION_SUBJECT, invitationMail, mailerFrom, recipientAllowed, RECIPIENT_BLOCKED } from "../../../../server/mail";
import { dashboardOrigin, deliver, invitationResults, recordInvitation } from "../../../../server/notify";
import { administratorId } from "../../../authorization";
export const dynamic = "force-dynamic";
const ttlHours = (env: Record<string, unknown>) => { const n = Number(env.INVITE_TTL_HOURS); return Number.isFinite(n) && n >= 1 && n <= 336 ? n : 72; };
/** The recorded result of each employee's latest invitation email, and the address the links open (Administrator only). */
export function GET(request: Request) {
  return signedIn(apiEnv(), request, async ({ db, env, who }) => {
    if (who.employeeId !== administratorId) throw fail(403, "Only the Administrator can view invitations.");
    return reply({ results: await invitationResults(db), dashboard: dashboardOrigin(env) || null, mail: mailerFrom(env)?.mode || null });
  });
}
/**
 * Send invitation (Administrator only): { employeeId, email, group? }. `group` is used when several employees are
 * invited together (one request each): it never replaces a working link, and never sends again while it is not known
 * whether the last invitation email went out. Without it, a new invitation replaces the old one.
 * Creates or updates the not-yet-active account for that employee and emails a one-time link to set a password. Public registration does not exist: only this route issues links.
 */
export function POST(request: Request) {
  return signedIn(apiEnv(), request, async ({ db, env, ctx, who }) => {
    if (who.employeeId !== administratorId) throw fail(403, "Only the Administrator can send invitations.");
    const body = await readJson<{ employeeId?: unknown; email?: unknown; group?: unknown }>(request, 2000);
    const employee = ctx.directory?.employees.find((e) => e.id === body.employeeId && e.active);
    if (!employee) throw fail(400, "Choose an active employee from the directory.");
    const mailer = mailerFrom(env);
    if (!mailer) throw fail(503, "Email is not configured on this server, so no invitation was sent. See AUTHENTICATION.md → Email for invitations.");
    const configured = String(env.APP_ORIGIN || "").split(",")[0].trim().replace(/\/$/, "");
    if (!configured && mailer.mode !== "test") throw fail(503, "APP_ORIGIN (the dashboard address) is not configured, so no invitation was sent.");
    const dashboard = configured || new URL(request.url).origin;
    const group = body.group === true, unknown = ["uncertain", "sending"].includes((await invitationResults(db, employee.id))[0]?.status);
    if (group && unknown) throw fail(409, `It is not known whether the last invitation to ${employee.name} was sent, so the group did not send another. Use Resend invitation for this employee.`);
    if (mailer.mode !== "test" && typeof body.email === "string" && !recipientAllowed(env, body.email)) {
      // An earlier result that is still unknown stays on record until someone has checked it.
      if (!unknown && validEmail(normalizeEmail(body.email))) await recordInvitation(db, { employeeId: employee.id, recipient: body.email, subject: INVITATION_SUBJECT, status: "blocked", error: RECIPIENT_BLOCKED });
      throw fail(403, RECIPIENT_BLOCKED + " No invitation was issued.");
    }
    const invitation = await createInvitation(db, who, { employeeId: employee.id, employeeName: employee.name, email: body.email, onlyIfNone: group }, ttlHours(env));
    // The token travels only in the link's #fragment, which browsers never send to a server or in a Referer.
    const link = `${dashboard}/#invite=${invitation.token}`;
    const mail = invitationMail({ to: invitation.email, name: employee.name, employeeId: employee.id, link, expiresAt: invitation.expiresAt, dashboard });
    if (mailer.mode === "test") {
      try { await mailer.send(mail); await recordInvitation(db, { employeeId: employee.id, recipient: mail.to, subject: mail.subject, status: "sent" }); } catch (error) { await cancelInvitation(db, invitation.token); throw error; }
    } else {
      // Recorded in the send log without its body: the one-time link is never stored.
      const sent = await deliver(env, db, { dedupeKey: `invite:${invitation.accountId}:${crypto.randomUUID()}`, audience: "invite", event: "invitation", employeeId: employee.id, mail, keepBody: false });
      if (sent.status !== "sent") {
        await cancelInvitation(db, invitation.token);
        // Outcome unknown: the email may still arrive, but its link no longer works. Never re-sent automatically.
        if (sent.status === "uncertain") throw fail(502, "Microsoft 365 did not confirm the invitation email. The invitation was cancelled, so if that email arrives its link will not work. Send a new invitation when ready.");
        throw fail(sent.status === "blocked" ? 403 : 502, (sent.last_error || "The invitation email could not be sent.") + " No invitation was issued; please retry.");
      }
    }
    await audit(db, { ...who, action: "account.invited", target: invitation.accountId, detail: { employeeId: employee.id, email: invitation.email, expiresAt: invitation.expiresAt, mail: mailer.mode } });
    return reply({ accountId: invitation.accountId, employeeId: employee.id, email: invitation.email, expiresAt: invitation.expiresAt, mail: mailer.mode, ...(mailer.mode === "test" ? { testLink: link } : {}) });
  });
}
