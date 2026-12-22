import { apiEnv } from "../../../../server/env";
import { database } from "../../../../server/api";
import { assertSameOrigin, authConfig, clientAddress, handle, readJson, reply, sessionCookie, deviceLabel } from "../../../../server/http";
import { signIn } from "../../../../server/auth";
import { verifyTurnstile } from "../../../../server/turnstile";
import { context, employeeActive, loadRecords } from "../../../../server/workspace";
export const dynamic = "force-dynamic";
export function POST(request: Request) {
  return handle(async () => {
    const env = apiEnv(), db = database(env), config = authConfig(env);
    assertSameOrigin(request, config);
    const body = await readJson<{ username?: unknown; password?: unknown; turnstileToken?: unknown }>(request, 8000);
    await verifyTurnstile(env, request, body.turnstileToken, "login");
    const ctx = context((await loadRecords(db)).values);
    const result = await signIn(db, config, { username: body.username, password: body.password, address: clientAddress(request), device: deviceLabel(request) }, async (id) => employeeActive(ctx, id));
    return reply({ signedIn: true, mustChangePassword: result.session.mustChangePassword }, 200, { "Set-Cookie": sessionCookie(request, result.token, result.maxAgeSeconds) });
  });
}
