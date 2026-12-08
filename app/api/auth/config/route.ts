import { apiEnv } from "../../../../server/env";
import { reply } from "../../../../server/http";
import { turnstileSiteKey } from "../../../../server/turnstile";
export const dynamic = "force-dynamic";
/** What the sign-in page needs before anyone signs in: the public Turnstile site key, or null while Turnstile is off. */
export function GET() {
  return reply({ turnstileSiteKey: turnstileSiteKey(apiEnv()) });
}
