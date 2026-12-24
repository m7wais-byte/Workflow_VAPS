/**
 * Temporary OneDrive for Business pilot. VAPS Central (D1 + R2) stays the system of record; OneDrive holds a copy.
 *
 *  - Parent folder: the OneDrive folder link in ONEDRIVE_PARENT_URL (private server configuration, never in the repo).
 *  - A job's first successful save creates <parent>/<Job ID>/Sampling and <parent>/<Job ID>/Lab. Existing folders are
 *    reused (a retry, a second save, or bookkeeping lost).
 *  - Job files go to Sampling or Lab by purpose (app/file-routing.ts, shared with the SharePoint pilot). A name clash
 *    keeps both files: the new copy gets a numbered name, which is recorded and shown in the job.
 *  - OneDrive unavailable: the VAPS Central save/upload still succeeds; the failure is recorded, shown in the job, and
 *    retried on the next save or by MA001.
 *
 * Authorization: delegated (Files.ReadWrite), with the VAPS Microsoft account that owns the parent folder, through the
 * device sign-in flow (microsoft.com/devicelogin). MA001 starts it in VAPS Central; the account holder signs in and
 * approves. The app registration is a public client, so there is no client secret. The refresh token is stored in D1
 * encrypted with ONEDRIVE_TOKEN_KEY (AES-GCM); access tokens live only in memory. Nothing here is sent to the browser
 * except statuses, the connected account's name and the one-time sign-in code shown to MA001.
 */
import type { JobRecord } from "../app/page";
import { audit } from "./auth";
import { filePurposes, sectionFolder, type FilePurpose, type FileSection } from "../app/file-routing";
import { isWorkbookReference, operationsFor, type Command } from "../app/operations-model";
import { fail } from "./http";

export type OneDriveConfig = { tenant: string; clientId: string; parentUrl: string; key: string; expectedAccount: string };
/** "queued": the copy continues after the reply (Microsoft was slow); the job's OneDrive panel shows the outcome. */
export type SyncStatus = { status: "off" | "ok" | "error" | "queued"; message?: string };
type Who = { accountId: string; employeeId: string };

const GRAPH = "https://graph.microsoft.com/v1.0";
/**
 * Least privilege: delegated Files.ReadWrite reaches only the signed-in account's own OneDrive, which is enough for a
 * parent folder in that OneDrive (Microsoft lists it as least privileged for /shares, folder creation and upload).
 * No admin consent is required by default. Files.ReadWrite.All would only be needed for a folder in someone else's
 * OneDrive, which this pilot does not support.
 */
const SCOPE = "offline_access User.Read Files.ReadWrite";
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/**
 * Null when the pilot is not configured: VAPS Central then works exactly as before. All five settings are required.
 * The tenant must be the VAPS directory (ID or domain): the app registration is single-tenant, so "common",
 * "organizations" and "consumers" are refused. The account is required so that only the VAPS account can connect.
 */
export function oneDriveConfig(env: Record<string, unknown>): OneDriveConfig | null {
  const clientId = text(env.ONEDRIVE_CLIENT_ID), parentUrl = text(env.ONEDRIVE_PARENT_URL), key = text(env.ONEDRIVE_TOKEN_KEY);
  const tenant = text(env.ONEDRIVE_TENANT_ID), expectedAccount = text(env.ONEDRIVE_ACCOUNT).toLowerCase();
  if (!clientId || !parentUrl || key.length < 32 || !expectedAccount.includes("@")) return null;
  if (!tenant || ["common", "organizations", "consumers"].includes(tenant.toLowerCase())) return null;
  try { if (new URL(parentUrl).protocol !== "https:") return null; } catch { return null; }
  return { tenant, clientId, parentUrl, key, expectedAccount };
}

class GraphError extends Error { constructor(readonly status: number, message: string) { super(message); } }
const NOT_CONNECTED = "OneDrive is not connected. MA001 must connect the VAPS Microsoft account in VAPS Central.";
/** Messages shown to employees never include tokens, codes, IDs, the folder link or Graph response bodies. */
export const safeMessage = (e: unknown) => e instanceof GraphError
  ? (e.status === 412 ? NOT_CONNECTED : e.status === 401 || e.status === 403 ? "OneDrive refused access (the connected account cannot write to the pilot folder, or its sign-in has expired)." : e.status === 404 ? "The OneDrive pilot folder was not found. It must be a folder in the connected account's own OneDrive (check the folder link in the server settings)." : `OneDrive returned an error (${e.status}).`)
  : "OneDrive could not be reached.";

/* ---------- Token storage (refresh token encrypted at rest) ---------- */

const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function aesKey(secret: string) { return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)), "AES-GCM", false, ["encrypt", "decrypt"]); }
async function seal(secret: string, plain: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return b64(iv) + "." + b64(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), new TextEncoder().encode(plain)));
}
async function open(secret: string, sealed: string) {
  const [iv, data] = sealed.split(".");
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(secret), unb64(data)));
}

type AuthRow = { status: string; account: string | null; sealed: string | null; pending: string | null; pending_expires: string | null; pending_interval: number | null; connected_at: string | null; last_error: string | null };
const authRow = (db: D1Database) => db.prepare("SELECT status, account, sealed, pending, pending_expires, pending_interval, connected_at, last_error FROM onedrive_auth WHERE id = 'default'").first<AuthRow>();
async function saveAuth(db: D1Database, fields: Partial<AuthRow>, at: string) {
  // status is NOT NULL and SQLite checks that before ON CONFLICT: the insert always carries one, but only the fields
  // given are updated (a token rotation or a second sign-in must not change the stored status).
  const cols = Object.keys(fields) as (keyof AuthRow)[], insert = cols.includes("status") ? cols : [...cols, "status" as const];
  await db.prepare(`INSERT INTO onedrive_auth (id, ${insert.join(", ")}, updated_at) VALUES ('default', ${insert.map(() => "?").join(", ")}, ?) ON CONFLICT(id) DO UPDATE SET ${cols.map((k) => `${k} = excluded.${k}`).join(", ")}, updated_at = excluded.updated_at`)
    .bind(...insert.map((k) => k === "status" ? fields.status ?? "not-connected" : fields[k] ?? null), at).run();
}

const tokenUrl = (c: OneDriveConfig) => `https://login.microsoftonline.com/${encodeURIComponent(c.tenant)}/oauth2/v2.0/token`;
async function tokenRequest(c: OneDriveConfig, params: Record<string, string>) {
  const r = await fetch(tokenUrl(c), { method: "POST", body: new URLSearchParams({ client_id: c.clientId, ...params }), signal: AbortSignal.timeout(15_000) });
  return { ok: r.ok, data: await r.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string } };
}

let cached: { key: string; token: string; expires: number } | null = null;
/** A current access token from the stored refresh token; the rotated refresh token is stored again, encrypted. */
async function accessToken(c: OneDriveConfig, db: D1Database): Promise<string> {
  // The stored connection is checked on every use, so "Disconnect" in one Worker instance also stops every other
  // instance at once, even one still holding a valid access token in memory.
  const row = await authRow(db);
  if (!row?.sealed || row.status !== "connected") { cached = null; throw new GraphError(412, "not connected"); }
  if (cached && cached.key === c.clientId && cached.expires > Date.now() + 60_000) return cached.token;
  const { ok, data } = await tokenRequest(c, { grant_type: "refresh_token", refresh_token: await open(c.key, row.sealed), scope: SCOPE });
  if (!ok || !data.access_token) {
    // Revoked, expired or consent withdrawn: the account must sign in again. Nothing else is changed.
    if (data.error === "invalid_grant" || data.error === "interaction_required") { await saveAuth(db, { status: "expired", sealed: null, last_error: "The Microsoft sign-in expired or was revoked. MA001 must connect OneDrive again." }, new Date().toISOString()); throw new GraphError(412, "expired"); }
    throw new GraphError(503, "token");
  }
  if (data.refresh_token) await saveAuth(db, { sealed: await seal(c.key, data.refresh_token) }, new Date().toISOString());
  cached = { key: c.clientId, token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return data.access_token;
}

/**
 * One Graph call. `resend: false` (file uploads) never repeats a request that may already have reached OneDrive:
 * a 429/5xx or timeout after OneDrive stored the file would otherwise create a second, renamed copy.
 */
async function graph<T = Record<string, unknown>>(c: OneDriveConfig, db: D1Database, method: string, path: string, body?: unknown, options: { resend?: boolean } = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const raw = body instanceof ArrayBuffer;
    const r = await fetch(GRAPH + path, {
      method, signal: AbortSignal.timeout(raw ? 25_000 : 15_000), body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      headers: { Authorization: "Bearer " + await accessToken(c, db), ...(body === undefined ? {} : { "Content-Type": raw ? "application/octet-stream" : "application/json" }) },
    });
    if (r.status === 401 && attempt === 0) { cached = null; continue; } // Access token expired early: refresh once (401: nothing was stored).
    if ((r.status === 429 || r.status >= 500) && attempt === 0 && options.resend !== false) { await new Promise((ok) => setTimeout(ok, Math.min(2000, 1000 * Number(r.headers.get("Retry-After") || 1)))); continue; }
    if (!r.ok) throw new GraphError(r.status, `${method} ${path.split("?")[0]}`);
    return (r.status === 204 ? {} : await r.json()) as T;
  }
}

/* ---------- Connecting the VAPS Microsoft account (MA001) ---------- */

export type ConnectionStatus = { configured: boolean; status: "off" | "not-connected" | "pending" | "connected" | "expired"; account: string | null; connectedAt: string | null; error: string | null; signIn?: { url: string; code: string; expiresAt: string } };

export async function connectionStatus(env: Record<string, unknown>, db: D1Database): Promise<ConnectionStatus> {
  const c = oneDriveConfig(env);
  if (!c) return { configured: false, status: "off", account: null, connectedAt: null, error: null };
  const row = await authRow(db);
  const status = (row?.status as ConnectionStatus["status"]) || "not-connected";
  return { configured: true, status, account: row?.account ?? null, connectedAt: row?.connected_at ?? null, error: row?.last_error ?? null };
}

/** Starts the device sign-in. Returns the address and the one-time code to show to MA001 (the code alone grants nothing). */
export async function startSignIn(env: Record<string, unknown>, db: D1Database, who: Who, at = new Date().toISOString()): Promise<ConnectionStatus> {
  const c = oneDriveConfig(env);
  if (!c) return connectionStatus(env, db);
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(c.tenant)}/oauth2/v2.0/devicecode`, { method: "POST", body: new URLSearchParams({ client_id: c.clientId, scope: SCOPE }), signal: AbortSignal.timeout(15_000) });
  const data = await r.json().catch(() => ({})) as { device_code?: string; user_code?: string; verification_uri?: string; expires_in?: number; interval?: number; error?: string };
  if (!r.ok || !data.device_code || !data.user_code) {
    const message = data.error === "unauthorized_client" || data.error === "invalid_client" ? "The app registration does not allow device sign-in. In Entra ID → Authentication, set 'Allow public client flows' to Yes." : "Microsoft sign-in could not be started. Check ONEDRIVE_CLIENT_ID and ONEDRIVE_TENANT_ID.";
    await saveAuth(db, { status: (await authRow(db))?.status || "not-connected", last_error: message }, at);
    return { ...(await connectionStatus(env, db)), error: message };
  }
  const expiresAt = new Date(Date.parse(at) + (data.expires_in || 900) * 1000).toISOString();
  await saveAuth(db, { pending: await seal(c.key, data.device_code), pending_expires: expiresAt, pending_interval: data.interval || 5, ...((await authRow(db))?.status === "connected" ? {} : { status: "pending" }), last_error: null }, at);
  await audit(db, { ...who, action: "onedrive.signin-started", target: "onedrive", detail: {} }, at);
  return { ...(await connectionStatus(env, db)), status: "pending", signIn: { url: data.verification_uri || "https://microsoft.com/devicelogin", code: data.user_code, expiresAt } };
}

/** Checks once whether the account holder has signed in and approved. On success the refresh token is stored encrypted. */
export async function pollSignIn(env: Record<string, unknown>, db: D1Database, who: Who, at = new Date().toISOString()): Promise<ConnectionStatus> {
  const c = oneDriveConfig(env), row = await authRow(db);
  if (!c || !row?.pending) return connectionStatus(env, db);
  if (row.pending_expires && Date.parse(row.pending_expires) < Date.parse(at)) { await saveAuth(db, { pending: null, pending_expires: null, status: row.sealed ? "connected" : "not-connected", last_error: "The sign-in code expired before it was approved. Start again." }, at); return connectionStatus(env, db); }
  const { ok, data } = await tokenRequest(c, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: await open(c.key, row.pending) });
  if (!ok || !data.access_token || !data.refresh_token) {
    if (data.error === "authorization_pending" || data.error === "slow_down") return { ...(await connectionStatus(env, db)), status: "pending" };
    const message = data.error === "authorization_declined" ? "The sign-in was declined." : data.error === "expired_token" ? "The sign-in code expired before it was approved. Start again." : "Microsoft did not approve the sign-in (the tenant may require an administrator to approve this app).";
    await saveAuth(db, { pending: null, pending_expires: null, status: row.sealed ? "connected" : "not-connected", last_error: message }, at);
    return connectionStatus(env, db);
  }
  // Which account approved: only the configured VAPS account may connect (when ONEDRIVE_ACCOUNT is set).
  type Me = { userPrincipalName?: string; mail?: string };
  const me: Me = await fetch(GRAPH + "/me?$select=userPrincipalName,mail", { headers: { Authorization: "Bearer " + data.access_token }, signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.json() : {}) as Promise<Me>).catch(() => ({}));
  const account = (me.userPrincipalName || me.mail || "").toLowerCase();
  if (c.expectedAccount && account !== c.expectedAccount) {
    await saveAuth(db, { pending: null, pending_expires: null, status: row.sealed ? "connected" : "not-connected", last_error: "A different Microsoft account approved the sign-in. Sign in with the VAPS account configured for this pilot." }, at);
    return connectionStatus(env, db);
  }
  await saveAuth(db, { status: "connected", account: account || "Microsoft account", sealed: await seal(c.key, data.refresh_token), pending: null, pending_expires: null, connected_at: at, last_error: null }, at);
  cached = { key: c.clientId, token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  parent = null;
  await audit(db, { ...who, action: "onedrive.connected", target: "onedrive", detail: { account } }, at);
  return connectionStatus(env, db);
}

/** Removes the stored refresh token (also revoke the app at myaccount.microsoft.com → Apps to end it on Microsoft's side). */
export async function disconnect(db: D1Database, who: Who, at = new Date().toISOString()) {
  await saveAuth(db, { status: "not-connected", sealed: null, pending: null, pending_expires: null, account: null, connected_at: null, last_error: null }, at);
  cached = null; parent = null;
  await audit(db, { ...who, action: "onedrive.disconnected", target: "onedrive", detail: {} }, at);
}

/* ---------- Folders ---------- */

type Item = { id: string; name: string; webUrl?: string; folder?: unknown; parentReference?: { driveId?: string } };
const seg = (s: string) => encodeURIComponent(s);
let parent: { url: string; driveId: string; id: string } | null = null;

/** The parent folder from its sharing link (GET /shares/u!<base64url>/driveItem), resolved once per Worker instance. */
async function parentFolder(c: OneDriveConfig, db: D1Database) {
  if (parent?.url === c.parentUrl) return parent;
  const share = "u!" + btoa(c.parentUrl).replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
  const item = await graph<Item>(c, db, "GET", `/shares/${share}/driveItem?$select=id,name,folder,parentReference`);
  if (!item.folder || !item.parentReference?.driveId) throw new GraphError(404, "parent is not a folder");
  parent = { url: c.parentUrl, driveId: item.parentReference.driveId, id: item.id };
  return parent;
}

/** Creates a folder, or reuses the one already there (a retry, or a second save racing the first). */
async function ensureFolder(c: OneDriveConfig, db: D1Database, driveId: string, parentId: string, name: string): Promise<Item> {
  try { return await graph<Item>(c, db, "POST", `/drives/${driveId}/items/${parentId}/children`, { name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }); }
  catch (e) {
    if (!(e instanceof GraphError && e.status === 409)) throw e;
    const existing = await graph<Item>(c, db, "GET", `/drives/${driveId}/items/${parentId}:/${seg(name)}?$select=id,name,webUrl,folder`);
    if (!existing.folder) throw new GraphError(409, "a file has the folder's name");
    return existing;
  }
}

/**
 * The folder operations the daily backup needs (server/backup.ts), in the same connected OneDrive. Unlike job files,
 * a backup file has a fixed name, so writing it again replaces it.
 */
export async function backupDrive(c: OneDriveConfig, db: D1Database) {
  const { driveId, id: parentId } = await parentFolder(c, db);
  const item = (id: string) => `/drives/${driveId}/items/${id}`;
  return {
    parentId,
    folder: async (inside: string, name: string) => (await ensureFolder(c, db, driveId, inside, name)).id,
    /** Everything in a folder: name → size. */
    async list(folder: string) {
      const out = new Map<string, number>();
      type Page = { value: { name: string; size?: number }[]; "@odata.nextLink"?: string };
      for (let path: string | undefined = `${item(folder)}/children?$select=name,size&$top=200`; path;) {
        const page: Page = await graph<Page>(c, db, "GET", path);
        for (const f of page.value) out.set(f.name, f.size ?? 0);
        const next = page["@odata.nextLink"];
        if (next && !next.startsWith(GRAPH + "/")) throw new GraphError(502, "next page");
        path = next?.slice(GRAPH.length);
      }
      return out;
    },
    async put(folder: string, name: string, bytes: ArrayBuffer) {
      const saved = await graph<{ size?: number }>(c, db, "PUT", `${item(folder)}:/${seg(name)}:/content?@microsoft.graph.conflictBehavior=replace`, bytes);
      if (saved.size !== bytes.byteLength) throw new GraphError(502, "size after upload");
    },
    /** Moves one item to the OneDrive recycle bin. */
    remove: async (folder: string, name: string) => { await graph(c, db, "DELETE", `${item(folder)}:/${seg(name)}`); },
  };
}

const folderName = (jobId: string) => { if (!/^[A-Za-z0-9][A-Za-z0-9._~-]{0,120}$/.test(jobId)) throw new GraphError(400, "job id"); return jobId; };

type JobRow = { folder_id: string | null; sampling_id: string | null; lab_id: string | null; folder_url: string | null };
async function saveJobRow(db: D1Database, id: string, fields: Partial<JobRow> & { status: string; last_error: string | null }, at: string) {
  const cols = Object.keys(fields) as (keyof typeof fields)[];
  await db.prepare(`INSERT INTO onedrive_jobs (job_id, ${cols.join(", ")}, updated_at) VALUES (?, ${cols.map(() => "?").join(", ")}, ?) ON CONFLICT(job_id) DO UPDATE SET ${cols.map((k) => `${k} = excluded.${k}`).join(", ")}, updated_at = excluded.updated_at`)
    .bind(id, ...cols.map((k) => fields[k] ?? null), at).run();
}

/** The job's folders: from D1 when already created, otherwise created (or found) in OneDrive and recorded. */
async function jobFolders(c: OneDriveConfig, db: D1Database, jobId: string, at: string) {
  const { driveId, id: parentId } = await parentFolder(c, db);
  const row = await db.prepare("SELECT folder_id, sampling_id, lab_id, folder_url, status FROM onedrive_jobs WHERE job_id = ?").bind(jobId).first<JobRow & { status: string }>();
  if (row?.folder_id && row.sampling_id && row.lab_id) {
    // OneDrive answered again after an earlier failure (for example a save while disconnected): clear the job's error.
    if (row.status !== "ok") await saveJobRow(db, jobId, { status: "ok", last_error: null }, at);
    return { driveId, row };
  }
  const root = await ensureFolder(c, db, driveId, parentId, folderName(jobId));
  const sampling = await ensureFolder(c, db, driveId, root.id, sectionFolder.sampling), lab = await ensureFolder(c, db, driveId, root.id, sectionFolder.lab);
  const fields = { folder_id: root.id, sampling_id: sampling.id, lab_id: lab.id, folder_url: root.webUrl || null };
  await saveJobRow(db, jobId, { ...fields, status: "ok", last_error: null }, at);
  return { driveId, row: fields };
}

/* ---------- Files ---------- */

type ScopeAttachment = { name?: string; dataUrl?: string };
const sha256 = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Records that an uploaded file belongs to a job, before it is copied (so a failed copy can be retried). */
export async function routeFile(db: D1Database, fileId: string, jobId: string, purpose: FilePurpose, name: string, at: string) {
  await db.prepare("INSERT INTO onedrive_files (file_id, job_id, purpose, section, source, name, status, updated_at) VALUES (?, ?, ?, ?, 'upload', ?, 'pending', ?) ON CONFLICT(file_id) DO NOTHING")
    .bind(fileId, jobId, purpose, filePurposes[purpose].section, name, at).run();
}
export const routedFile = (db: D1Database, jobId: string, purpose: FilePurpose, name: string) =>
  db.prepare("SELECT file_id FROM onedrive_files WHERE job_id = ? AND purpose = ? AND name = ?").bind(jobId, purpose, name).first<{ file_id: string }>();

/** The scope-of-work attachment lives in the job record (data URL). Each distinct attachment is routed once to Sampling. */
async function routeScopeAttachment(db: D1Database, job: JobRecord, at: string) {
  const a = job.scopeOfWorkAttachment as ScopeAttachment | undefined;
  if (!a?.dataUrl || !/^data:[^,]*;base64,/.test(a.dataUrl)) return;
  await db.prepare("INSERT INTO onedrive_files (file_id, job_id, purpose, section, source, name, status, updated_at) VALUES (?, ?, 'scope-of-work', 'sampling', 'job', ?, 'pending', ?) ON CONFLICT(file_id) DO NOTHING")
    .bind("scope-" + (await sha256(a.dataUrl)).slice(0, 40), job.id, String(a.name || "Scope of work").slice(0, 200), at).run();
}
async function scopeBytes(db: D1Database, jobId: string, fileId: string): Promise<ArrayBuffer | null> {
  const row = await db.prepare("SELECT payload FROM jobs WHERE id = ?").bind(jobId).first<{ payload: string }>();
  const a = row && (JSON.parse(row.payload) as JobRecord).scopeOfWorkAttachment as ScopeAttachment | undefined;
  if (!a?.dataUrl || "scope-" + (await sha256(a.dataUrl)).slice(0, 40) !== fileId) return null;
  return unb64(a.dataUrl.slice(a.dataUrl.indexOf(",") + 1)).buffer as ArrayBuffer;
}

const safeName = (n: string) => n.replace(/["*:<>?/\\|#%]/g, "_").replace(/^[.\s~$]+/, "_");
export type FileStatus = SyncStatus & { name?: string; renamed?: boolean; savedInVaps?: boolean };

const REPLACED = "This version is no longer in VAPS Central (it was replaced), so it was not copied.";
/** A copy that started but never finished (the Worker stopped mid-copy) is picked up again after this long. */
export const STALE_COPY_MS = 2 * 60_000;
/** The upload may have reached OneDrive (no answer, timeout, 5xx): the next attempt checks the folder before uploading. */
class UploadUncertain extends Error {}

/**
 * Copies one routed file to <Job ID>/<Sampling|Lab>, at most once:
 *  - The row is claimed first ("copying"), so a Retry and a save at the same moment cannot both upload it.
 *  - The upload is never re-sent automatically. If its outcome is unknown, the row becomes "uncertain" and the next
 *    attempt first looks in the folder for the same name and size, and records that file instead of uploading again.
 *  - `conflictBehavior=rename` keeps any different file with the same name; this copy gets a numbered name, which is
 *    stored and returned (never a silent overwrite).
 */
export async function mirrorFile(env: Record<string, unknown>, db: D1Database, bucket: R2Bucket | undefined, fileId: string, who: Who, at = new Date().toISOString()): Promise<FileStatus> {
  const c = oneDriveConfig(env);
  if (!c) return { status: "off" };
  type Routed = { job_id: string; section: FileSection; source: string; status: string; name: string; copy_name: string | null };
  let routed: Routed | null = null;
  try {
    routed = await db.prepare("SELECT job_id, section, source, status, name, copy_name FROM onedrive_files WHERE file_id = ?").bind(fileId).first<Routed>();
    if (!routed) return { status: "off" };
    if (routed.status === "ok") return { status: "ok", name: routed.copy_name || routed.name, renamed: !!routed.copy_name && routed.copy_name !== safeName(routed.name), savedInVaps: true };
    if (routed.status === "replaced") return { status: "error", message: REPLACED, savedInVaps: true };
    const now = new Date().toISOString(), staleBefore = new Date(Date.now() - STALE_COPY_MS).toISOString();
    const claim = await db.prepare("UPDATE onedrive_files SET status = 'copying', updated_at = ? WHERE file_id = ? AND (status IN ('pending', 'error', 'uncertain') OR (status = 'copying' AND updated_at < ?))").bind(now, fileId, staleBefore).run();
    if (claim.meta.changes !== 1) return { status: "queued", message: "The OneDrive copy is already in progress.", savedInVaps: true };
    const checkFirst = routed.status === "uncertain" || routed.status === "copying";
    const { driveId, row } = await jobFolders(c, db, routed.job_id, at);
    const bytes = routed.source === "job" ? await scopeBytes(db, routed.job_id, fileId) : await (await bucket?.get(fileId))?.arrayBuffer();
    if (!bytes) throw new GraphError(410, "file bytes");
    const name = safeName(routed.name), section = routed.section;
    const folderOf = (f: typeof row) => (section === "lab" ? f.lab_id : f.sampling_id);
    // After an unknown outcome: the same name and size already in the folder is the earlier upload.
    const earlier = async (f: typeof row) => {
      try { const it = await graph<Item & { size?: number; file?: unknown }>(c, db, "GET", `/drives/${driveId}/items/${folderOf(f)}:/${seg(name)}?$select=id,name,size,file`); return it.file && it.size === bytes.byteLength ? it : null; }
      catch (e) { if (e instanceof GraphError && e.status === 404) return null; throw e; }
    };
    const put = async (f: typeof row) => {
      try { return await graph<Item>(c, db, "PUT", `/drives/${driveId}/items/${folderOf(f)}:/${seg(name)}:/content?@microsoft.graph.conflictBehavior=rename`, bytes, { resend: false }); }
      catch (e) { if (!(e instanceof GraphError) || e.status >= 500) throw new UploadUncertain(); throw e; }
    };
    const copy = async (f: typeof row) => (checkFirst ? await earlier(f) : null) ?? await put(f);
    let item: Item;
    try { item = await copy(row); }
    catch (e) {
      // The recorded folder was deleted or moved in OneDrive: forget it, find or re-create the job folders, try once more.
      if (!(e instanceof GraphError && e.status === 404)) throw e;
      await db.prepare("DELETE FROM onedrive_jobs WHERE job_id = ?").bind(routed.job_id).run();
      parent = null;
      item = await copy((await jobFolders(c, db, routed.job_id, at)).row);
    }
    await db.prepare("UPDATE onedrive_files SET status = 'ok', item_id = ?, copy_name = ?, last_error = NULL, updated_at = ? WHERE file_id = ?").bind(item.id, item.name, new Date().toISOString(), fileId).run();
    const renamed = item.name !== name;
    // The copy is recorded; a failure to audit it must not mark it for copying again.
    await audit(db, { ...who, action: "onedrive.file.copied", target: fileId, detail: { jobId: routed.job_id, section, name: item.name, renamed } }, at).catch(() => {});
    return { status: "ok", name: item.name, renamed, savedInVaps: true };
  } catch (e) {
    const replaced = e instanceof GraphError && e.status === 410, unsure = e instanceof UploadUncertain;
    const message = replaced ? REPLACED : unsure ? "OneDrive did not confirm the copy. It is checked and finished on the next save or Retry, without a second copy." : safeMessage(e);
    if (routed) await db.prepare("UPDATE onedrive_files SET status = ?, last_error = ?, updated_at = ? WHERE file_id = ?").bind(replaced ? "replaced" : unsure ? "uncertain" : "error", message, new Date().toISOString(), fileId).run().catch(() => {});
    return { status: "error", message, savedInVaps: true };
  }
}

/**
 * After a job is saved in D1: ensure its folders (first save creates them), route its scope-of-work attachment, then
 * copy its files that have not reached OneDrive yet, within a time budget (the rest wait for the next save or Retry).
 * Never throws; returns a status for the API reply.
 */
export async function syncJob(env: Record<string, unknown>, db: D1Database, bucket: R2Bucket | undefined, job: JobRecord, who: Who, at = new Date().toISOString(), budgetMs = 20_000): Promise<SyncStatus> {
  const started = Date.now();
  await routeScopeAttachment(db, job, at).catch(() => {});
  const c = oneDriveConfig(env);
  if (!c) return { status: "off" };
  try { await jobFolders(c, db, job.id, at); }
  catch (e) {
    const message = safeMessage(e);
    await saveJobRow(db, job.id, { status: "error", last_error: message }, at).catch(() => {});
    await audit(db, { ...who, action: "onedrive.failed", target: job.id, detail: { step: "folders", message } }, at).catch(() => {});
    return { status: "error", message: message + " The job was saved in VAPS Central; OneDrive will be retried on the next save." };
  }
  try {
    const staleBefore = new Date(Date.now() - STALE_COPY_MS).toISOString();
    const { results } = await db.prepare("SELECT file_id FROM onedrive_files WHERE job_id = ? AND (status IN ('pending', 'error', 'uncertain') OR (status = 'copying' AND updated_at < ?)) ORDER BY updated_at LIMIT 20").bind(job.id, staleBefore).all<{ file_id: string }>();
    let failed = 0, left = 0;
    for (const f of results) {
      if (Date.now() - started > budgetMs) { left++; continue; }
      if ((await mirrorFile(env, db, bucket, f.file_id, who, at)).status === "error") failed++;
    }
    if (failed) return { status: "error", message: `${failed} file${failed === 1 ? "" : "s"} could not be copied to OneDrive. The originals are saved in VAPS Central.` };
    return left ? { status: "queued", message: `${left} file${left === 1 ? "" : "s"} will be copied to OneDrive on the next save or Retry.` } : { status: "ok" };
  } catch (e) { return { status: "error", message: safeMessage(e) + " The originals are saved in VAPS Central." }; }
}

/** Commands that close a job for good. Earlier steps never wait for OneDrive (owner decision, 21 Dec). */
const closingCommands: Command["type"][] = ["client-disposal", "final-close", "correction-close"];

/** Every file the job record holds, all versions included, with the purpose that decides its folder. An upload that was never attached is not one of them, nor is a test marked done without a file ("checked in place"). */
function attachedFiles(job: JobRecord) {
  const o = operationsFor(job), out = new Map<string, { name: string; purpose: FilePurpose }>();
  const add = (f: { id: string; name: string; type?: string } | undefined, purpose: FilePurpose) => { if (f?.id && !isWorkbookReference(f) && !out.has(f.id)) out.set(f.id, { name: f.name, purpose }); };
  for (const r of o.samplingReports) add(r.file, "sampling-sheet");
  for (const a of o.activities) for (const f of a.files || []) add(f, a.external ? "external-results" : "lab-workbook");
  for (const r of o.finalReports) add(r.file, "final-report");
  return out;
}

/**
 * The job's files that OneDrive has not confirmed, after one more try at copying each of them. Required files are the
 * ones attached to the job record, its scope-of-work attachment, and any sampling report PDF someone sent to OneDrive.
 * A file from before the OneDrive connection has no row yet: it is routed here, so it is copied rather than blocking for ever.
 */
export async function unconfirmedCopies(env: Record<string, unknown>, db: D1Database, bucket: R2Bucket | undefined, job: JobRecord, who: Who, at = new Date().toISOString(), budgetMs = 15_000): Promise<{ name: string; message: string }[]> {
  if (!oneDriveConfig(env)) return [];
  const started = Date.now(), attached = attachedFiles(job);
  await routeScopeAttachment(db, job, at);
  for (const [fileId, f] of attached) await routeFile(db, fileId, job.id, f.purpose, f.name, at);
  const a = job.scopeOfWorkAttachment as ScopeAttachment | undefined;
  const scopeId = a?.dataUrl ? "scope-" + (await sha256(a.dataUrl)).slice(0, 40) : "";
  const { results } = await db.prepare("SELECT file_id, name, purpose, status FROM onedrive_files WHERE job_id = ? AND status <> 'ok' ORDER BY updated_at, file_id").bind(job.id).all<{ file_id: string; name: string; purpose: FilePurpose; status: string }>();
  const missing: { name: string; message: string }[] = [];
  for (const f of results.filter((r) => attached.has(r.file_id) || r.file_id === scopeId || r.purpose === "sampling-report")) {
    const copy: FileStatus = Date.now() - started > budgetMs ? { status: "queued", message: "Not copied yet." } : await mirrorFile(env, db, bucket, f.file_id, who, at);
    if (copy.status !== "ok") missing.push({ name: f.name, message: copy.message || "OneDrive did not confirm the copy." });
  }
  return missing;
}

/** Refuses the closing step while a required file is not confirmed on OneDrive. Nothing is written when it refuses. */
export const closingGate = (env: Record<string, unknown>, db: D1Database, bucket: R2Bucket | undefined, who: Who) => async (job: JobRecord, commands: Command[]) => {
  if (!commands.some((c) => closingCommands.includes(c.type))) return;
  const missing = await unconfirmedCopies(env, db, bucket, job, who);
  if (!missing.length) return;
  const names = missing.slice(0, 5).map((f) => f.name).join(", ") + (missing.length > 5 ? ` and ${missing.length - 5} more` : "");
  throw fail(422, `This cannot be closed yet: ${missing.length} file${missing.length === 1 ? " is" : "s are"} not confirmed on OneDrive (${names}). ${missing[0].message} The files are safe in VAPS Central. Try again in a few minutes; the copy is retried each time.`);
};

/** What the job page shows. The folder link is shown only to people who can open the job; OneDrive's own sharing decides who can open it. */
export async function jobSyncStatus(env: Record<string, unknown>, db: D1Database, jobId: string) {
  const job = await db.prepare("SELECT status, last_error, folder_url, updated_at FROM onedrive_jobs WHERE job_id = ?").bind(jobId).first<{ status: string; last_error: string | null; folder_url: string | null; updated_at: string }>();
  const { results } = await db.prepare("SELECT file_id, purpose, section, name, status, copy_name, last_error, updated_at FROM onedrive_files WHERE job_id = ? ORDER BY updated_at, file_id").bind(jobId).all<{ file_id: string; purpose: FilePurpose; section: FileSection; name: string; status: string; copy_name: string | null; last_error: string | null; updated_at: string }>();
  const connection = await connectionStatus(env, db);
  return {
    configured: connection.configured, connected: connection.status === "connected",
    job: job ? { status: job.status, error: job.last_error, folderUrl: job.folder_url, updatedAt: job.updated_at } : null,
    files: results.map((f) => ({ id: f.file_id, purpose: f.purpose, section: f.section, folder: sectionFolder[f.section], name: f.name, status: f.status, copyName: f.copy_name, renamed: !!f.copy_name && f.copy_name !== safeName(f.name), error: f.last_error, savedInVaps: f.status !== "replaced", updatedAt: f.updated_at })),
  };
}

/** Test hook: forget cached tokens and the resolved parent folder. */
export const resetOneDriveCache = () => { cached = null; parent = null; };
