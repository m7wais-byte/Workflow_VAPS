import { apiEnv } from "../../../../server/env";
import { signedIn } from "../../../../server/api";
import { fail, readJson, reply } from "../../../../server/http";
import { sendActivation } from "../../../../server/access-link";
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
    return reply(await sendActivation(env, db, who, { employee, email: body.email, group: body.group === true, origin: new URL(request.url).origin }));
  });
}
