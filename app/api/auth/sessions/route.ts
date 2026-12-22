import { apiEnv } from "../../../../server/env";
import { signedIn } from "../../../../server/api";
import { readJson, reply } from "../../../../server/http";
import { endOtherSessions, endSession, listSessions } from "../../../../server/auth";
export const dynamic = "force-dynamic";
/** The signed-in employee's own sessions. The account always comes from the session, never from the request. */
export function GET(request: Request) {
  return signedIn(apiEnv(), request, async ({ db, config, session }) => reply({ sessions: await listSessions(db, config, session.accountId, session.idHash) }));
}
/** { sessionId } ends one other session; { others: true } ends all of them. This device is ended with Sign out. */
export function POST(request: Request) {
  return signedIn(apiEnv(), request, async ({ db, session, who }) => {
    const body = await readJson<{ sessionId?: unknown; others?: unknown }>(request, 1000);
    if (body.others === true) await endOtherSessions(db, session);
    else await endSession(db, who, session.accountId, body.sessionId, session.idHash);
    return reply({ ended: true });
  });
}
