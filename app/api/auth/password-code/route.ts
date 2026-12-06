import { apiEnv } from "../../../../server/env";
import { database } from "../../../../server/api";
import { assertSameOrigin, authConfig, clientAddress, handle, readJson, reply } from "../../../../server/http";
import { audit, requestPasswordCode, RESET_CODE_MINUTES, RESET_CODE_SENT } from "../../../../server/auth";
import { isUncertain, mailerFrom, passwordCodeMail, recipientAllowed } from "../../../../server/mail";
import { background } from "../../../../server/background";
import { context, employeeActive, loadRecords } from "../../../../server/workspace";
export const dynamic = "force-dynamic";
/**
 * "Forgot your password or setting it up for the first time?" step 1: { identifier } (work email, employee ID or
 * username). Always the same 202 reply, whether or not a code was issued, so the reply never reveals an account.
 * The code goes only to the account's sign-in email, directly through the mail provider (never the mail_outbox), after
 * the reply, so the reply also takes the same time either way. In test mail mode (local development only) the code is
 * returned for the screen, as invitations return their link.
 */
export function POST(request: Request) {
  return handle(async () => {
    const env = apiEnv(), db = database(env), config = authConfig(env);
    assertSameOrigin(request, config);
    const body = await readJson<{ identifier?: unknown }>(request, 2000);
    const ctx = context((await loadRecords(db)).values);
    const mailer = mailerFrom(env);
    const issued = await requestPasswordCode(db, { identifier: body.identifier, address: clientAddress(request) }, async (id) => employeeActive(ctx, id), { mode: mailer?.mode ?? null, allowed: (to) => recipientAllowed(env, to) });
    if (issued && mailer) {
      const who = { accountId: issued.accountId, employeeId: issued.employeeId };
      background("password code", async () => {
        try {
          await mailer.send(passwordCodeMail({ to: issued.to, code: issued.code, minutes: RESET_CODE_MINUTES }));
          await audit(db, { ...who, action: "auth.reset_code_sent", target: issued.accountId, detail: { to: issued.to, mail: mailer.mode, expiresAt: issued.expiresAt } });
        } catch (error) {
          await audit(db, { ...who, action: "auth.reset_code_failed", target: issued.accountId, detail: { to: issued.to, mail: mailer.mode, outcome: isUncertain(error) ? "unknown" : "not sent", error: error instanceof Error ? error.message : "unknown" } });
        }
      });
    }
    return reply({ sent: true, message: RESET_CODE_SENT, ...(issued && mailer?.mode === "test" ? { testCode: issued.code } : {}) }, 202);
  });
}
