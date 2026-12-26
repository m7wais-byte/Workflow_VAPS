import { apiEnv } from "../../../../server/env";
import { signedIn } from "../../../../server/api";
import { fail, readJson, reply } from "../../../../server/http";
import { audit, createInvitation } from "../../../../server/auth";
import { linkHours, prepareAccessLink, sendAccessLink } from "../../../../server/access-link";
import { INVITATION_SUBJECT, invitationMail, mailerFrom } from "../../../../server/mail";
import { dashboardOrigin, invitationResults } from "../../../../server/notify";
import { administratorId } from "../../../authorization";
export const dynamic = "force-dynamic";
/** The recorded result of each employee's latest invitation or activation email, and the address the links open (Administrator only). */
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
    const group = body.group === true;
    const { mailer, dashboard } = await prepareAccessLink(env, db, new URL(request.url).origin, { event: "invitation", employee, email: body.email, subject: INVITATION_SUBJECT, group });
    const invitation = await createInvitation(db, who, { employeeId: employee.id, employeeName: employee.name, email: body.email, onlyIfNone: group }, linkHours(env));
    // The token travels only in the link's #fragment, which browsers never send to a server or in a Referer.
    const link = `${dashboard}/#invite=${invitation.token}`;
    const mail = invitationMail({ to: invitation.email, name: employee.name, employeeId: employee.id, link, expiresAt: invitation.expiresAt, dashboard });
    await sendAccessLink(env, db, mailer, { event: "invitation", employeeId: employee.id, accountId: invitation.accountId, token: invitation.token, mail });
    await audit(db, { ...who, action: "account.invited", target: invitation.accountId, detail: { employeeId: employee.id, email: invitation.email, expiresAt: invitation.expiresAt, mail: mailer.mode } });
    return reply({ accountId: invitation.accountId, employeeId: employee.id, email: invitation.email, expiresAt: invitation.expiresAt, mail: mailer.mode, ...(mailer.mode === "test" ? { testLink: link } : {}) });
  });
}
