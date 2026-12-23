/**
 * The automatic daily backup. A Cron Trigger (vite.config.ts → worker/index.ts) runs it at 02:00 Oman time; MA001 can
 * also start it in Settings. It writes to a "Backups" folder next to the job folders in the connected OneDrive:
 *
 *   Backups/daily/<yyyy-mm-dd>/    database-001.sql, …, manifest.json   kept 60 days
 *   Backups/monthly/<yyyy-mm>/     the first backup of the month        kept 12 months
 *   Backups/files/<file id>        every uploaded file, copied once     never removed automatically
 *
 * manifest.json is written last, so a folder without one is an unfinished backup. scripts/backup/restore.mjs restores a
 * day (with the files folder next to it) into an empty database and checks every row count and checksum.
 *
 * Left out on purpose: the rows of the tables in OMITTED. They hold sign-in state (sessions, codes, the OneDrive token),
 * are useless after a restore and should not leave the database. After a restore everyone signs in again and MA001
 * reconnects OneDrive.
 */
import { administratorId } from "../app/authorization";
import { audit } from "./auth";
import { mailerFrom, recipientAllowed } from "./mail";
import { backupDrive, oneDriveConfig, safeMessage } from "./onedrive";

export const DAILY_DAYS = 60, MONTHLY_MONTHS = 12;
const OMITTED = ["sessions", "password_reset_codes", "auth_throttle", "onedrive_auth"];
/** One SQL file stays small enough to build in memory, and one statement below D1's 100 KB limit. */
const PART_CHARS = 6_000_000, VALUE_CHARS = 20_000, READ_BYTES = 4_000_000;
/** Cloudflare stops a scheduled run after 15 minutes. */
const TIME_BUDGET_MS = 12 * 60_000, RUNNING_MS = 15 * 60_000;
const INDEX_KEY = "backup-index.json";
const FILE_ID = /^[0-9a-f-]{36}$/i;

type Who = { accountId?: string; employeeId: string };
const SYSTEM: Who = { employeeId: "system" };
export type BackupResult = { status: "off" | "running" | "ok" | "error"; message?: string };
class BackupError extends Error {}

const omanDay = (d: Date) => new Date(d.getTime() + 4 * 3600_000).toISOString().slice(0, 10);
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (b: ArrayBuffer) => hex(await crypto.subtle.digest("SHA-256", b));
const encode = (s: string) => { const b = new TextEncoder().encode(s); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; };

/* ---------- The database as SQL ---------- */

const name = (s: string) => `"${s.replace(/"/g, '""')}"`;
const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
function literal(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return quote(v);
  if (v instanceof ArrayBuffer) return `X'${hex(v)}'`;
  if (Array.isArray(v)) return `X'${hex(new Uint8Array(v as number[]).buffer as ArrayBuffer)}'`; // D1 returns a BLOB as a list of bytes
  throw new BackupError("The database holds a value the backup does not know how to write.");
}
/** Pieces of a long value, never splitting a surrogate pair. */
function pieces(s: string) {
  const out: string[] = [];
  for (let i = 0; i < s.length;) {
    let end = Math.min(i + VALUE_CHARS, s.length);
    if (end < s.length && /[\uD800-\uDBFF]/.test(s[end - 1])) end--;
    out.push(s.slice(i, end)); i = end;
  }
  return out;
}

/** The SQL files, one at a time, so memory stays bounded; `tables` receives the number of rows written per table. */
async function* databaseParts(db: D1Database, tables: Record<string, number>): AsyncGenerator<string> {
  const { results: schema } = await db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY rowid").all<{ type: string; name: string; sql: string }>();
  const created = schema.filter((s) => s.type === "table");
  let part = created.map((s) => s.sql + ";\n").join("");
  for (const t of created) {
    tables[t.name] = 0;
    if (OMITTED.includes(t.name)) continue;
    const { results: columns } = await db.prepare(`PRAGMA table_info(${name(t.name)})`).all<{ name: string; type: string; pk: number }>();
    const keys = columns.filter((c) => c.pk), ownRowid = keys.length === 1 && keys[0].type.toUpperCase() === "INTEGER";
    const size = columns.map((c) => `COALESCE(LENGTH(CAST(${name(c.name)} AS BLOB)), 0)`).join(" + ");
    for (let after = 0; ;) {
      const { results: rows } = await db.prepare(`SELECT rowid AS r, ${size} AS n FROM ${name(t.name)} WHERE rowid > ? ORDER BY rowid LIMIT 500`).bind(after).all<{ r: number; n: number }>();
      if (!rows.length) break;
      let last = rows[0].r, bytes = rows[0].n;
      for (const row of rows.slice(1)) { if (bytes + row.n > READ_BYTES) break; bytes += row.n; last = row.r; }
      const { results } = await db.prepare(`SELECT rowid AS "vaps rowid", * FROM ${name(t.name)} WHERE rowid > ? AND rowid <= ? ORDER BY rowid`).bind(after, last).all<Record<string, unknown>>();
      for (const row of results) {
        const long: [string, string][] = [];
        const values = columns.map((c) => { const v = row[c.name]; if (typeof v === "string" && v.length > VALUE_CHARS) { long.push([c.name, v]); return "''"; } return literal(v); });
        const rowid = row["vaps rowid"] as number;
        part += `INSERT INTO ${name(t.name)} (${[...(ownRowid ? [] : ["rowid"]), ...columns.map((c) => name(c.name))].join(", ")}) VALUES (${[...(ownRowid ? [] : [rowid]), ...values].join(", ")});\n`;
        for (const [column, value] of long) for (const piece of pieces(value)) part += `UPDATE ${name(t.name)} SET ${name(column)} = ${name(column)} || ${quote(piece)} WHERE rowid = ${rowid};\n`;
        tables[t.name]++;
        if (part.length > PART_CHARS) { yield part; part = ""; }
      }
      after = last;
    }
  }
  yield part + schema.filter((s) => s.type !== "table").map((s) => s.sql + ";\n").join("");
}

/* ---------- One backup ---------- */

type LogRow = { at: string; actor_id: string; action: string; record_id: string; detail: string };
const history = async (db: D1Database, limit = 30) => (await db.prepare("SELECT at, actor_id, action, record_id, detail FROM audit_log WHERE record_type = 'backup' ORDER BY id DESC LIMIT ?").bind(limit).all<LogRow>()).results;
const running = (rows: LogRow[], now: number) => rows[0]?.action === "backup.started" && Date.parse(rows[0].at) + RUNNING_MS > now;

export async function runBackup(env: Record<string, unknown>, db: D1Database, bucket: R2Bucket | undefined, who: Who = SYSTEM, startedAt = new Date()): Promise<BackupResult> {
  const c = oneDriveConfig(env);
  if (!c) return { status: "off", message: "OneDrive is not configured on this server, so there is nowhere to keep a backup." };
  if (running(await history(db, 1), startedAt.getTime())) return { status: "running", message: "A backup is already running." };
  const day = omanDay(startedAt), month = day.slice(0, 7), began = Date.now();
  await audit(db, { ...who, action: "backup.started", target: day }, startedAt.toISOString());
  try {
    if (!bucket) throw new BackupError("The file storage is not configured on this server.");
    const drive = await backupDrive(c, db);
    const root = await drive.folder(drive.parentId, "Backups");
    const [dailyRoot, monthlyRoot, filesRoot] = [await drive.folder(root, "daily"), await drive.folder(root, "monthly"), await drive.folder(root, "files")];
    const targets = [await drive.folder(dailyRoot, day)];
    const monthFolder = await drive.folder(monthlyRoot, month);
    const monthly = !(await drive.list(monthFolder)).has("manifest.json");
    if (monthly) targets.push(monthFolder);

    // 1. The database.
    const tables: Record<string, number> = {}, parts: { file: string; sha256: string }[] = [];
    for await (const sql of databaseParts(db, tables)) {
      const file = `database-${String(parts.length + 1).padStart(3, "0")}.sql`, bytes = encode(sql);
      for (const folder of targets) await drive.put(folder, file, bytes);
      parts.push({ file, sha256: await sha256(bytes) });
    }

    // 2. The uploaded files: a stored file never changes, so one already in OneDrive with the same size is kept.
    const { results: files } = await db.prepare("SELECT id, name, size, type FROM files ORDER BY uploaded_at, id").all<{ id: string; name: string; size: number; type: string }>();
    const present = await drive.list(filesRoot), index = await (await bucket.get(INDEX_KEY))?.json<Record<string, string>>().catch(() => null) ?? {};
    const saved: { id: string; name: string; type: string; size: number; sha256: string }[] = [], missing: string[] = [];
    let copied = 0;
    try {
      for (const f of files) {
        if (Date.now() - began > TIME_BUDGET_MS) throw new BackupError(`Time ran out after ${saved.length} of ${files.length} files. The next run continues from there.`);
        const there = present.get(f.id) === f.size;
        if (!there || !index[f.id]) {
          const bytes = FILE_ID.test(f.id) ? await (await bucket.get(f.id))?.arrayBuffer() : undefined;
          if (!bytes || bytes.byteLength !== f.size) { missing.push(f.name); continue; }
          if (!there) { await drive.put(filesRoot, f.id, bytes); copied++; }
          index[f.id] = await sha256(bytes);
        }
        saved.push({ id: f.id, name: f.name, type: f.type, size: f.size, sha256: index[f.id] });
      }
    } finally { await bucket.put(INDEX_KEY, JSON.stringify(index)); }

    // 3. The manifest, last: from here on the backup counts as complete.
    const manifest = encode(JSON.stringify({
      format: "vaps-backup-1", createdAt: startedAt.toISOString(), source: { mode: "worker" },
      database: { parts, tables, omitted: OMITTED }, files: saved, ...(missing.length ? { missing } : {}),
    }, null, 2));
    for (const folder of targets) await drive.put(folder, "manifest.json", manifest);

    // 4. Old backups. Only folders named as a day or a month are ever removed.
    const oldestDay = omanDay(new Date(startedAt.getTime() - DAILY_DAYS * 86_400_000));
    const [y, m] = month.split("-").map(Number), oldestMonth = new Date(Date.UTC(y, m - 1 - MONTHLY_MONTHS, 1)).toISOString().slice(0, 7);
    let removed = 0;
    for (const n of (await drive.list(dailyRoot)).keys()) if (/^\d{4}-\d{2}-\d{2}$/.test(n) && n < oldestDay) { await drive.remove(dailyRoot, n); removed++; }
    for (const n of (await drive.list(monthlyRoot)).keys()) if (/^\d{4}-\d{2}$/.test(n) && n < oldestMonth) { await drive.remove(monthlyRoot, n); removed++; }

    const rows = Object.values(tables).reduce((a, b) => a + b, 0);
    await audit(db, { ...who, action: "backup.completed", target: day, detail: { tables: Object.keys(tables).length, rows, files: saved.length, copied, missing: missing.length, monthly, removed, seconds: Math.round((Date.now() - began) / 1000) } });
    return { status: "ok", ...(missing.length ? { message: `${missing.length} file${missing.length === 1 ? " is" : "s are"} listed in the database but not in the file storage: ${missing.slice(0, 5).join(", ")}.` } : {}) };
  } catch (e) {
    const message = e instanceof BackupError ? e.message : safeMessage(e);
    console.error("Backup failed", e instanceof Error ? e.name : "unknown");
    await audit(db, { ...who, action: "backup.failed", target: day, detail: { message } }).catch(() => {});
    return { status: "error", message };
  }
}

/** The Cron Trigger runs twice, an hour apart: the second run does nothing unless the first one failed. */
export async function scheduledBackup(env: Record<string, unknown> & { DB: D1Database; FILES?: R2Bucket }, now = new Date()): Promise<BackupResult | null> {
  const db = env.DB, day = omanDay(now);
  if (!oneDriveConfig(env)) return null;
  const today = (await history(db, 100)).filter((r) => r.record_id === day);
  if (today.some((r) => r.action === "backup.completed")) return null;
  const result = await runBackup(env, db, env.FILES, SYSTEM, now);
  const retried = today.some((r) => r.action === "backup.started");
  if (result.message && (result.status === "ok" || (result.status === "error" && retried))) await tellAdministrator(env, db, day, result).catch(() => console.error("Backup alert could not be sent"));
  return result;
}

async function tellAdministrator(env: Record<string, unknown>, db: D1Database, day: string, result: BackupResult) {
  const mailer = mailerFrom(env);
  const to = (await db.prepare("SELECT email FROM accounts WHERE employee_id = ? AND active = 1").bind(administratorId).first<{ email: string | null }>())?.email;
  if (!mailer || !to || !recipientAllowed(env, to)) return;
  const failed = result.status === "error";
  const lines = [failed ? `The daily backup for ${day} failed twice.` : `The daily backup for ${day} finished, but something needs checking.`, result.message!, "Open Settings → Sign-in accounts → Backups to see the details or to run it again."];
  const escape = (s: string) => s.replace(/[&<>]/g, (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[x]!);
  await mailer.send({ to, subject: failed ? "Workflow VAPS: the daily backup failed" : "Workflow VAPS: check the daily backup", text: lines.join("\n\n"), html: lines.map((l) => `<p>${escape(l)}</p>`).join("") });
}

/* ---------- What MA001 sees ---------- */

export type BackupStatus = { configured: boolean; running: boolean; lastSuccess: { at: string; day: string; rows: number; files: number; missing: number } | null; lastFailure: { at: string; message: string } | null };
export async function backupStatus(env: Record<string, unknown>, db: D1Database, now = Date.now()): Promise<BackupStatus> {
  const rows = await history(db, 200), ok = rows.findIndex((r) => r.action === "backup.completed"), failed = rows.findIndex((r) => r.action === "backup.failed");
  const detail = (i: number) => JSON.parse(rows[i].detail) as Record<string, number> & { message?: string };
  return {
    configured: !!oneDriveConfig(env), running: running(rows, now),
    lastSuccess: ok < 0 ? null : { at: rows[ok].at, day: rows[ok].record_id, rows: detail(ok).rows, files: detail(ok).files, missing: detail(ok).missing },
    lastFailure: failed < 0 || (ok >= 0 && ok < failed) ? null : { at: rows[failed].at, message: detail(failed).message || "The backup failed." },
  };
}
