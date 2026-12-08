/**
 * Cloudflare Turnstile ("Verify you are human") on sign-in and on the password-code request.
 *
 * Off unless BOTH are set: TURNSTILE_SITE_KEY (a plain variable, sent to the browser) and TURNSTILE_SECRET_KEY (a secret,
 * never sent to the browser). When on, the browser gets a one-time token from the widget and the server checks it with
 * Cloudflare (siteverify) BEFORE it looks at the password or issues a code. So a script without a token never reaches
 * the password check, and its wrong guesses never count towards an employee's sign-in lock.
 *
 * If Cloudflare cannot be reached, the request is refused (fail closed) with a "retry" message: nothing is checked or
 * sent without a verified token. https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 */
import { clientAddress, fail } from "./http";

export const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export type TurnstileAction = "login" | "password-code";
export const TURNSTILE_REQUIRED = "Complete the security check (\"Verify you are human\"), then try again.";
export const TURNSTILE_FAILED = "The security check was not accepted or has expired. Complete it again, then retry.";
export const TURNSTILE_UNAVAILABLE = "The security check could not be verified just now. Nothing was checked or sent; please retry.";

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
/** The public site key when Turnstile is on (both keys set), otherwise null. */
export function turnstileSiteKey(env: Record<string, unknown>): string | null {
  const siteKey = text(env.TURNSTILE_SITE_KEY), secret = text(env.TURNSTILE_SECRET_KEY);
  return siteKey && secret ? siteKey : null;
}

type Outcome = { success?: unknown; "error-codes"?: unknown; action?: unknown };
/** One siteverify call, 10 s timeout. Returns null when Cloudflare could not answer (network error, 5xx, internal-error). */
async function siteverify(secret: string, token: string, remoteip: string, idempotencyKey: string): Promise<Outcome | null> {
  const body = new URLSearchParams({ secret, response: token, idempotency_key: idempotencyKey });
  if (remoteip && remoteip !== "unknown") body.set("remoteip", remoteip);
  try {
    const response = await fetch(SITEVERIFY, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
    if (response.status >= 500) return null;
    const outcome = await response.json() as Outcome;
    const codes = Array.isArray(outcome["error-codes"]) ? outcome["error-codes"] : [];
    return codes.includes("internal-error") ? null : outcome;
  } catch { return null; }
}

/**
 * Throws unless the token from the widget is accepted for this action. Does nothing while Turnstile is off.
 * A failed check is not a failed sign-in: it is not audited and does not count towards any lock.
 */
export async function verifyTurnstile(env: Record<string, unknown>, request: Request, token: unknown, action: TurnstileAction): Promise<void> {
  if (!turnstileSiteKey(env)) return;
  const value = text(token);
  if (!value) throw fail(400, TURNSTILE_REQUIRED);
  if (value.length > 2048) throw fail(400, TURNSTILE_FAILED);
  const secret = text(env.TURNSTILE_SECRET_KEY), remoteip = clientAddress(request), key = crypto.randomUUID();
  // One retry with the same idempotency key when Cloudflare itself did not answer (as the docs advise).
  const outcome = (await siteverify(secret, value, remoteip, key)) ?? (await siteverify(secret, value, remoteip, key));
  if (!outcome) { console.error("Turnstile siteverify unavailable"); throw fail(503, TURNSTILE_UNAVAILABLE); }
  const codes = Array.isArray(outcome["error-codes"]) ? outcome["error-codes"].map(String) : [];
  if (codes.some((c) => c === "missing-input-secret" || c === "invalid-input-secret")) { console.error("Turnstile secret rejected", codes.join(",")); throw fail(503, TURNSTILE_UNAVAILABLE); }
  // The test secret keys omit `action`; a real token must carry the action its form asked for.
  if (outcome.success !== true || (outcome.action !== undefined && outcome.action !== action)) throw fail(400, TURNSTILE_FAILED);
}
