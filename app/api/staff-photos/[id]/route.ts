import { apiEnv } from "../../../../server/env";
import { signedIn } from "../../../../server/api";
import { fail } from "../../../../server/http";
import { filesBucket } from "../../../../server/files";
import { PHOTO_MAX_BYTES, readPhoto, removePhoto, setPhoto } from "../../../../server/photos";
import { can } from "../../../../server/workspace";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };
const NOT_ALLOWED = "You do not have permission to change staff photos (Employees permission).";

/** The employee's photo (signed-in staff only). */
export function GET(request: Request, route: Context) {
  return signedIn(apiEnv(), request, async ({ db, env }) => readPhoto(db, filesBucket(env), (await route.params).id));
}
/** Sets or replaces the photo (multipart field "file"; JPEG, PNG or WebP up to 1 MB). Employees permission. */
export function PUT(request: Request, route: Context) {
  return signedIn(apiEnv(), request, async ({ db, env, ctx, actor, who }) => {
    if (!can(ctx, actor, "employees")) throw fail(403, NOT_ALLOWED);
    if (!(request.headers.get("Content-Type") || "").startsWith("multipart/form-data")) throw fail(415, "Send the photo as form data.");
    if (Number(request.headers.get("Content-Length") || 0) > PHOTO_MAX_BYTES + 20_000) throw fail(413, "Choose a photo up to 1 MB.");
    const form = await request.formData();
    return setPhoto(db, filesBucket(env), ctx, who, (await route.params).id, form.get("file"));
  });
}
/** Removes the photo; the initials show again. Employees permission. */
export function DELETE(request: Request, route: Context) {
  return signedIn(apiEnv(), request, async ({ db, env, ctx, actor, who }) => {
    if (!can(ctx, actor, "employees")) throw fail(403, NOT_ALLOWED);
    return removePhoto(db, filesBucket(env), ctx, who, (await route.params).id);
  });
}
