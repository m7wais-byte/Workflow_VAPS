/**
 * Staff profile photos. Shown instead of the initials, to signed-in staff only; never public.
 *
 * Each photo is an ordinary `files` row + R2 object (so `scripts/backup` copies it and `restore.mjs` brings it back),
 * linked to its employee in `staff_photos`. Replacing a photo stores a new object and deletes the old one, so the
 * file id doubles as the cache version in the image URL. Only JPEG, PNG and WebP up to 1 MB are accepted, decided
 * from the file's first bytes, not from its declared type. Uploading and removing need the Employees permission
 * (the same permission that edits the employee directory) and are audited.
 */
import { audit } from "./auth";
import { fail, reply } from "./http";
import type { Context } from "./workspace";

export const PHOTO_MAX_BYTES = 1024 * 1024;
type Who = { accountId: string; employeeId: string };
type Kind = { type: string; ext: string };

/** The image type from the file's first bytes, or null if it is not a JPEG, PNG or WebP image. */
export function photoKind(bytes: Uint8Array): Kind | null {
  const at = (i: number, ...v: number[]) => v.every((b, k) => bytes[i + k] === b);
  if (bytes.length > 3 && at(0, 0xff, 0xd8, 0xff)) return { type: "image/jpeg", ext: "jpg" };
  if (bytes.length > 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { type: "image/png", ext: "png" };
  if (bytes.length > 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return { type: "image/webp", ext: "webp" };
  return null;
}

const employeeIdPattern = /^[A-Za-z0-9_-]{1,40}$/;
function knownEmployee(ctx: Context, id: string) {
  if (!employeeIdPattern.test(id) || !ctx.directory?.employees.some((e) => e.id === id)) throw fail(404, "This employee is not in the directory.");
}

/** Employee id → file id (the cache version) for every employee with a photo. */
export async function listPhotos(db: D1Database): Promise<Record<string, string>> {
  const { results } = await db.prepare("SELECT employee_id, file_id FROM staff_photos").all<{ employee_id: string; file_id: string }>();
  return Object.fromEntries(results.map((r) => [r.employee_id, r.file_id]));
}

export async function readPhoto(db: D1Database, bucket: R2Bucket, employeeId: string) {
  const row = employeeIdPattern.test(employeeId) ? await db.prepare("SELECT p.file_id, f.type, f.size FROM staff_photos p JOIN files f ON f.id = p.file_id WHERE p.employee_id = ?")
    .bind(employeeId).first<{ file_id: string; type: string; size: number }>() : null;
  const object = row ? await bucket.get(row.file_id) : null;
  if (!row || !object) throw fail(404, "No photo.");
  return new Response(object.body, { headers: {
    "Content-Type": row.type, "Content-Length": String(row.size),
    // The URL carries the file id, so a replaced photo gets a new URL; the browser may keep this one for a day.
    "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'", "Content-Disposition": "inline",
  } });
}

async function forget(db: D1Database, bucket: R2Bucket, fileId: string | undefined) {
  if (!fileId) return;
  await db.prepare("DELETE FROM files WHERE id = ?").bind(fileId).run();
  await bucket.delete(fileId);
}

export async function setPhoto(db: D1Database, bucket: R2Bucket, ctx: Context, who: Who, employeeId: string, file: FormDataEntryValue | null, at = new Date().toISOString()) {
  knownEmployee(ctx, employeeId);
  if (!(file instanceof File) || file.size === 0) throw fail(400, "Choose a photo.");
  if (file.size > PHOTO_MAX_BYTES) throw fail(413, "Choose a photo up to 1 MB.");
  const bytes = new Uint8Array(await file.arrayBuffer()), kind = photoKind(bytes);
  if (!kind) throw fail(415, "Choose a JPEG, PNG or WebP photo.");
  const before = await db.prepare("SELECT file_id FROM staff_photos WHERE employee_id = ?").bind(employeeId).first<{ file_id: string }>();
  const id = crypto.randomUUID(), name = `staff-photo-${employeeId}.${kind.ext}`;
  await bucket.put(id, bytes, { httpMetadata: { contentType: kind.type } });
  await db.batch([
    db.prepare("INSERT INTO files (id, name, size, type, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, name, bytes.length, kind.type, who.employeeId, at),
    db.prepare("INSERT INTO staff_photos (employee_id, file_id, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(employee_id) DO UPDATE SET file_id = excluded.file_id, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
      .bind(employeeId, id, at, who.employeeId),
  ]);
  if (before?.file_id !== id) await forget(db, bucket, before?.file_id);
  await audit(db, { ...who, action: "employee.photo_set", target: employeeId, detail: { size: bytes.length, type: kind.type } }, at);
  return reply({ employeeId, version: id }, 201);
}

export async function removePhoto(db: D1Database, bucket: R2Bucket, ctx: Context, who: Who, employeeId: string, at = new Date().toISOString()) {
  knownEmployee(ctx, employeeId);
  const before = await db.prepare("SELECT file_id FROM staff_photos WHERE employee_id = ?").bind(employeeId).first<{ file_id: string }>();
  if (!before) return reply({ employeeId, removed: false });
  await db.prepare("DELETE FROM staff_photos WHERE employee_id = ?").bind(employeeId).run();
  await forget(db, bucket, before.file_id);
  await audit(db, { ...who, action: "employee.photo_removed", target: employeeId }, at);
  return reply({ employeeId, removed: true });
}
