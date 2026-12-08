import { apiEnv } from "../../../../server/env";
import { database } from "../../../../server/api";
import { assertSameOrigin, authConfig, clientAddress, handle, isLocalRequest, readJson, reply } from "../../../../server/http";
import { audit, requestPasswordCode, RESET_CODE_MINUTES, RESET_CODE_SENT } from "../../../../server/auth";
import { isUncertain, mailerFrom, passwordCodeMail, recipientAllowed } from "../../../../server/mail";
import { background } from "../../../../server/background";
import { verifyTurnstile } from "../../../../server/turnstile";
import { context, employeeActive, loadRecords } from "../../../../server/workspace";
export const dynamic = "force-dynamic";
/**
 * "Forgot your password or setting it up for the first time?" step 1: { identifier } (work email, employee ID or
 * username). Always the same 202 reply, whether or not a code was issued, so the reply never reveals an account.
 * The code goes only to the account's sign-in email, directly through the mail provider (never the mail_outbox), after
 * the reply, so the reply also takes the same time either way. In test mail mode the code is returned for the screen,
 * but only to a request made on this computer (localhost): unlike an invitation link, it goes to anyone who asks, so a
 * deployed site or another machine on the network never receives it, even if test mode were switched on by mistake.
 * With Turnstile on, the security-check token is verified first (server/turnstile.ts), before any lookup or limit.
 */
export function POST(request: Request) {
  return handle(async () => {
    const env = apiEnv(), db = database(env), config = authConfig(env);
    assertSameOrigin(request, config);
    const body = await readJson<{ identifier?: unknown; turnstileToken?: unknown }>(request, 6000);
    await verifyTurnstile(env, request, body.turnstileToken, "password-code");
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
    return reply({ sent: true, message: RESET_CODE_SENT, ...(issued && mailer?.mode === "test" && isLocalRequest(request) ? { testCode: issued.code } : {}) }, 202);
  });
}
