import { apiEnv } from "../../../../server/env";
import { signedIn } from "../../../../server/api";
import { fail, readJson, reply } from "../../../../server/http";
import { audit, createActivation } from "../../../../server/auth";
import { linkHours, prepareAccessLink, sendAccessLink } from "../../../../server/access-link";
import { ACTIVATION_SUBJECT, activationMail } from "../../../../server/mail";
import { administratorId } from "../../../authorization";
export const dynamic = "force-dynamic";
/**
 * Send activation email (Administrator only): { employeeId, email, group? } for an existing account whose trial password
 * was cancelled. `email` is the address the Administrator saw; the message goes to the address saved on the account, and
 * nothing is sent if the two differ. The account is not changed until the employee uses the link.
 * `group` never replaces a working link and never sends again while the last result is unknown; without it, a new link
 * replaces the old one. New employees are invited through /api/admin/invitations instead.
 */
export function POST(request: Request) {
  return signedIn(apiEnv(), request, async ({ db, env, ctx, who }) => {
    if (who.employeeId !== administratorId) throw fail(403, "Only the Administrator can send activation emails.");
    const body = await readJson<{ employeeId?: unknown; email?: unknown; group?: unknown }>(request, 2000);
    const employee = ctx.directory?.employees.find((e) => e.id === body.employeeId && e.active);
    if (!employee || employee.id === administratorId) throw fail(400, "Choose an active employee from the directory.");
    const group = body.group === true;
    const { mailer, dashboard } = await prepareAccessLink(env, db, request, { event: "activation", employee, email: body.email, subject: ACTIVATION_SUBJECT, group });
    const activation = await createActivation(db, who, { employeeId: employee.id, expectedEmail: body.email, onlyIfNone: group }, linkHours(env));
    // The token travels only in the link's #fragment, which browsers never send to a server or in a Referer.
    const link = `${dashboard}/#invite=${activation.token}`;
    await sendAccessLink(env, db, mailer, { event: "activation", employeeId: employee.id, accountId: activation.accountId, token: activation.token, mail: activationMail({ to: activation.email, name: employee.name, employeeId: employee.id, link, expiresAt: activation.expiresAt, dashboard }) });
    await audit(db, { ...who, action: "account.activation_sent", target: activation.accountId, detail: { employeeId: employee.id, email: activation.email, expiresAt: activation.expiresAt, mail: mailer.mode } });
    return reply({ accountId: activation.accountId, employeeId: employee.id, email: activation.email, expiresAt: activation.expiresAt, mail: mailer.mode, ...(mailer.mode === "test" ? { testLink: link } : {}) });
  });
}
