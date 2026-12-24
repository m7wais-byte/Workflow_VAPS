import { apiEnv } from "../../../../server/env";
import { signedIn } from "../../../../server/api";
import { fail, reply } from "../../../../server/http";
import { backupStatus, runBackup } from "../../../../server/backup";
import { administratorId } from "../../../../app/authorization";
export const dynamic = "force-dynamic";
/** Daily backup, Administrator (MA001) only. GET: the last result. POST: run a backup now and return its result. */
export function GET(request: Request) {
  return signedIn(apiEnv(), request, async ({ db, env, actor }) => {
    if (actor.id !== administratorId) throw fail(403, "Only the Administrator can see the backups.");
    return reply(await backupStatus(env, db));
  });
}
export function POST(request: Request) {
  return signedIn(apiEnv(), request, async ({ db, env, actor, who }) => {
    if (actor.id !== administratorId) throw fail(403, "Only the Administrator can run a backup.");
    const result = await runBackup(env, db, env.FILES, who);
    return reply({ result, ...(await backupStatus(env, db)) });
  });
}
