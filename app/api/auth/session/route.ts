import { apiEnv } from "../../../../server/env";
import { signedIn, type Signed } from "../../../../server/api";
import { reply } from "../../../../server/http";
export const dynamic = "force-dynamic";
const summary = async ({ session }: Signed) => reply({ employeeId: session.employeeId, username: session.username, mustChangePassword: session.mustChangePassword, expiresAt: session.expiresAt, remainingSeconds: session.remainingSeconds, endsBy: session.endsBy });
/** Who is signed in, from the server session only. `?check=1` reads the time left without counting as activity. */
export function GET(request: Request) {
  return signedIn(apiEnv(), request, summary, { allowPasswordChange: true, renew: new URL(request.url).searchParams.get("check") === "1" ? "never" : "auto" });
}
/** "Stay signed in": counts as activity. The maximum session length does not move. */
export function POST(request: Request) {
  return signedIn(apiEnv(), request, summary, { allowPasswordChange: true, renew: "always" });
}
