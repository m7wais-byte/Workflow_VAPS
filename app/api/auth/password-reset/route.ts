import { apiEnv } from "../../../../server/env";
import { database } from "../../../../server/api";
import { assertSameOrigin, authConfig, clientAddress, handle, readJson, reply, sessionCookie, deviceLabel } from "../../../../server/http";
import { resetPasswordWithCode } from "../../../../server/auth";
import { mailerFrom, passwordChangedMail, recipientAllowed } from "../../../../server/mail";
import { background } from "../../../../server/background";
import { context, employeeActive, loadRecords } from "../../../../server/workspace";
export const dynamic = "force-dynamic";
/**
 * "Forgot your password or setting it up for the first time?" step 2: { identifier, code, password }. Sets the new
 * password with the emailed code, signs out every other session and signs the employee in. Then a short "your password
 * was changed" notice goes to the account's email (best effort: a failed notice never undoes the change).
 */
export function POST(request: Request) {
  return handle(async () => {
    const env = apiEnv(), db = database(env), config = authConfig(env);
    assertSameOrigin(request, config);
    const body = await readJson<{ identifier?: unknown; code?: unknown; password?: unknown }>(request, 4000);
    const ctx = context((await loadRecords(db)).values);
    const result = await resetPasswordWithCode(db, config, { identifier: body.identifier, code: body.code, password: body.password, address: clientAddress(request), device: deviceLabel(request) }, async (id) => employeeActive(ctx, id));
    const mailer = mailerFrom(env), to = result.email;
    if (mailer && to && recipientAllowed(env, to)) background("password changed notice", () => mailer.send(passwordChangedMail({ to, at: result.changedAt })));
    return reply({ signedIn: true, mustChangePassword: false }, 200, { "Set-Cookie": sessionCookie(request, result.token, result.maxAgeSeconds) });
  });
}
