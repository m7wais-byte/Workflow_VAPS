import { apiEnv } from "../../../server/env";
import { signedIn } from "../../../server/api";
import { reply } from "../../../server/http";
import { listPhotos } from "../../../server/photos";
export const dynamic = "force-dynamic";
/** Which employees have a profile photo: { photos: { [employeeId]: version } }. Signed-in staff only. */
export function GET(request: Request) {
  return signedIn(apiEnv(), request, async ({ db }) => reply({ photos: await listPhotos(db) }, 200, { "Cache-Control": "private, no-store" }));
}
