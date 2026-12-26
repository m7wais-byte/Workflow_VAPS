/**
 * Employee sign-in: accounts, server sessions, failed-attempt throttling and password changes (Cloudflare D1).
 * The acting employee is always taken from the session row, never from the request body, URL or browser storage.
 */
import { burnPasswordCheck, hashPassword, needsRehash, passwordProblem, randomToken, sha256Hex, sixDigitCode, temporaryPassword, verifyPassword } from "./passwords";
import { fail, readCookie, cookieName, type AuthConfig } from "./http";

export type AccountRow = { id: string; username: string; email: string | null; employee_id: string; password_hash: string; must_change_password: number; active: number; activated_at: string | null; password_changed_at: string | null; created_at: string; updated_at: string };
export type Session = { idHash: string; accountId: string; username: string; employeeId: string; mustChangePassword: boolean; expiresAt: string; /** Until the server ends the session: idle limit or maximum length, whichever is first. */remainingSeconds: number; endsBy: "idle" | "maximum" };
/** Whether a request counts as activity: `auto` renews at most every few minutes, `never` only looks, `always` renews now. */
export type Renew = "auto" | "never" | "always";
/** Time left in a session. */
function timeLeft(config: AuthConfig, expiresAt: string, lastSeenAt: string, now: number): Pick<Session, "remainingSeconds" | "endsBy"> {
  const maximum = Date.parse(expiresAt) - now, idle = Date.parse(lastSeenAt) + minutes(config.sessionIdleMinutes) - now;
  return { remainingSeconds: Math.max(0, Math.floor(Math.min(maximum, idle) / 1000)), endsBy: maximum <= idle ? "maximum" : "idle" };
}

/** One message for every failed sign-in: it never reveals whether the username exists, is inactive or is locked. */
export const SIGN_IN_FAILED = "Sign-in failed. Check your work email or employee ID and your password and try again. After several failed attempts, sign-in is paused for 15 minutes.";

const USER_LIMIT = 5, ADDRESS_LIMIT = 30, WINDOW_MINUTES = 15, LOCK_MINUTES = 15;
const TOUCH_MINUTES = 5;
const minutes = (n: number) => n * 60_000;

export const normalizeUsername = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
export const validUsername = (u: string) => /^[a-z0-9][a-z0-9._-]{2,39}$/.test(u);
/** Emails are compared and stored trimmed and lower-case, so capitalisation never creates a second address. */
export const normalizeEmail = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
export const validEmail = (e: string) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
/**
 * The account for a sign-in name: a work email (contains "@"), an employee ID (any capitalisation), or the username
 * of an account created before invitations. The employee ID is checked first, so it always means that employee.
 */
async function findAccount(db: D1Database, identifier: string) {
  if (identifier.includes("@")) return db.prepare("SELECT * FROM accounts WHERE email = ?").bind(identifier).first<AccountRow>();
  return (await db.prepare("SELECT * FROM accounts WHERE lower(employee_id) = ?").bind(identifier).first<AccountRow>())
    ?? db.prepare("SELECT * FROM accounts WHERE username = ?").bind(identifier).first<AccountRow>();
}

export type AuditInput = { accountId?: string | null; employeeId?: string | null; action: string; target?: string | null; detail?: unknown };
const auditSql = (afterChange: boolean) => "INSERT INTO audit_log (at, actor_id, action, record_type, record_id, detail, account_id) " + (afterChange ? "SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1" : "VALUES (?, ?, ?, ?, ?, ?, ?)");
/**
 * One audit_log row (the append-only trail from the data layer). `actor_id` is the session's employee, or
 * "anonymous" for a sign-in attempt with no known account; `record_type` is the action's prefix (auth, account, job …).
 * With `afterChange`, the row is written only if the preceding statement in the same batch changed exactly one row.
 */
export function auditStatement(db: D1Database, entry: AuditInput, at = new Date().toISOString(), afterChange = false) {
  return db.prepare(auditSql(afterChange)).bind(at, entry.employeeId || "anonymous", entry.action, entry.action.split(".")[0], entry.target || entry.accountId || "-", JSON.stringify(entry.detail ?? {}).slice(0, 1_000_000), entry.accountId ?? null);
}
export async function audit(db: D1Database, entry: AuditInput, at = new Date().toISOString()) { await auditStatement(db, entry, at).run(); }

async function throttleState(db: D1Database, key: string, now: number, windowMinutes = WINDOW_MINUTES) {
  const row = await db.prepare("SELECT failures, window_started_at, locked_until FROM auth_throttle WHERE key = ?").bind(key).first<{ failures: number; window_started_at: string; locked_until: string | null }>();
  if (!row) return { failures: 0, locked: false };
  const locked = !!row.locked_until && Date.parse(row.locked_until) > now;
  const fresh = Date.parse(row.window_started_at) + minutes(windowMinutes) > now;
  return { failures: fresh ? row.failures : 0, locked };
}
async function recordFailure(db: D1Database, key: string, limit: number, now: number, windowMinutes = WINDOW_MINUTES) {
  const state = await throttleState(db, key, now, windowMinutes);
  const failures = state.failures + 1;
  const windowStart = state.failures ? undefined : new Date(now).toISOString();
  const lockedUntil = failures >= limit ? new Date(now + minutes(LOCK_MINUTES)).toISOString() : null;
  await db.prepare(`INSERT INTO auth_throttle (key, failures, window_started_at, locked_until) VALUES (?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET failures = excluded.failures, window_started_at = COALESCE(?, auth_throttle.window_started_at), locked_until = COALESCE(excluded.locked_until, auth_throttle.locked_until)`)
    .bind(key, failures, windowStart || new Date(now).toISOString(), lockedUntil, windowStart || null).run();
}

export type EmployeeCheck = (employeeId: string) => Promise<boolean>;

/** Verifies a username and password. Unknown, inactive and locked accounts all fail with the same message and timing. */
export async function signIn(db: D1Database, config: AuthConfig, input: { username: unknown; password: unknown; address: string; device?: string | null }, employeeActive: EmployeeCheck, nowDate = new Date()) {
  const now = nowDate.getTime(), at = nowDate.toISOString();
  // The sign-in name is a username or the account's email (either form, any capitalisation).
  const username = normalizeUsername(input.username);
  const password = typeof input.password === "string" ? input.password : "";
  if (!username || username.length > 254 || !password || password.length > 256) { await burnPasswordCheck(password || "x"); throw fail(401, SIGN_IN_FAILED); }
  const account = await findAccount(db, username);
  // Failed attempts count per account, so the username and the email share one limit; unknown names count by name.
  const userKey = account ? "account:" + account.id : "user:" + username, addressKey = "addr:" + input.address;
  const [user, address] = await Promise.all([throttleState(db, userKey, now), throttleState(db, addressKey, now)]);
  if (user.locked || address.locked) { await burnPasswordCheck(password); await audit(db, { accountId: account?.id, employeeId: account?.employee_id, action: "auth.sign_in_blocked", target: username }, at); throw fail(429, SIGN_IN_FAILED); }
  const ok = account ? await verifyPassword(password, account.password_hash) : (await burnPasswordCheck(password), false);
  if (!account || !ok || !account.active || !(await employeeActive(account.employee_id))) {
    await recordFailure(db, userKey, USER_LIMIT, now); await recordFailure(db, addressKey, ADDRESS_LIMIT, now);
    await audit(db, { accountId: account?.id, employeeId: account?.employee_id, action: "auth.sign_in_failed", target: username, detail: { reason: !account ? "unknown" : !ok ? "password" : "inactive" } }, at);
    throw fail(401, SIGN_IN_FAILED);
  }
  await db.prepare("DELETE FROM auth_throttle WHERE key = ?").bind(userKey).run();
  if (needsRehash(account.password_hash)) await db.prepare("UPDATE accounts SET password_hash = ?, updated_at = ? WHERE id = ?").bind(await hashPassword(password), at, account.id).run();
  const signedIn = await startSession(db, config, account, nowDate, input.device);
  await audit(db, { accountId: account.id, employeeId: account.employee_id, action: "auth.sign_in", detail: { with: username.includes("@") ? "email" : account.employee_id.toLowerCase() === username ? "employee ID" : "username" } }, at);
  return signedIn;
}

/** A new server session for an account (sign-in, or the end of an invitation). Records the last sign-in time. */
async function startSession(db: D1Database, config: AuthConfig, account: AccountRow, nowDate: Date, device?: string | null) {
  const at = nowDate.toISOString(), token = randomToken(), idHash = await sha256Hex(token);
  const expiresAt = new Date(nowDate.getTime() + config.sessionMaxHours * 3_600_000).toISOString();
  await db.batch([
    db.prepare("INSERT INTO sessions (id_hash, account_id, created_at, last_seen_at, expires_at, device) VALUES (?, ?, ?, ?, ?, ?)").bind(idHash, account.id, at, at, expiresAt, device || null),
    db.prepare("UPDATE accounts SET last_sign_in_at = ? WHERE id = ?").bind(at, account.id),
  ]);
  return { token, maxAgeSeconds: config.sessionMaxHours * 3600, session: { idHash, accountId: account.id, username: account.username, employeeId: account.employee_id, mustChangePassword: !!account.must_change_password, expiresAt, ...timeLeft(config, expiresAt, at, nowDate.getTime()) } satisfies Session };
}

export type SessionResult = { session: Session } | { session: null; reason: "missing" | "expired" | "revoked" | "inactive" };

/** Resolves the session cookie. Expired (absolute or idle), revoked and deactivated sessions are refused. */
export async function readSession(db: D1Database, config: AuthConfig, request: Request, employeeActive: EmployeeCheck, nowDate = new Date(), renew: Renew = "auto"): Promise<SessionResult> {
  const token = readCookie(request, cookieName(request));
  if (!/^[a-f0-9]{64}$/.test(token)) return { session: null, reason: "missing" };
  const idHash = await sha256Hex(token);
  const row = await db.prepare(`SELECT s.id_hash, s.account_id, s.last_seen_at, s.expires_at, s.revoked_at, a.username, a.employee_id, a.must_change_password, a.active
    FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id_hash = ?`).bind(idHash).first<{ id_hash: string; account_id: string; last_seen_at: string; expires_at: string; revoked_at: string | null; username: string; employee_id: string; must_change_password: number; active: number }>();
  if (!row) return { session: null, reason: "missing" };
  if (row.revoked_at) return { session: null, reason: "revoked" };
  const now = nowDate.getTime();
  if (Date.parse(row.expires_at) <= now || Date.parse(row.last_seen_at) + minutes(config.sessionIdleMinutes) <= now) {
    await db.prepare("UPDATE sessions SET revoked_at = ?, revoke_reason = 'expired' WHERE id_hash = ? AND revoked_at IS NULL").bind(nowDate.toISOString(), idHash).run();
    return { session: null, reason: "expired" };
  }
  if (!row.active || !(await employeeActive(row.employee_id))) return { session: null, reason: "inactive" };
  const touch = renew === "always" || (renew === "auto" && Date.parse(row.last_seen_at) + minutes(TOUCH_MINUTES) <= now);
  if (touch) await db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").bind(nowDate.toISOString(), idHash).run();
  return { session: { idHash, accountId: row.account_id, username: row.username, employeeId: row.employee_id, mustChangePassword: !!row.must_change_password, expiresAt: row.expires_at, ...timeLeft(config, row.expires_at, touch ? nowDate.toISOString() : row.last_seen_at, now) } };
}

export async function revokeSession(db: D1Database, idHash: string, reason: string, at = new Date().toISOString()) {
  await db.prepare("UPDATE sessions SET revoked_at = ?, revoke_reason = ? WHERE id_hash = ? AND revoked_at IS NULL").bind(at, reason, idHash).run();
}
/** Revokes every session of an account, optionally keeping one (the session that changed its own password). */
export async function revokeAccountSessions(db: D1Database, accountId: string, reason: string, keepIdHash?: string, at = new Date().toISOString()) {
  await db.prepare("UPDATE sessions SET revoked_at = ?, revoke_reason = ? WHERE account_id = ? AND revoked_at IS NULL AND id_hash <> ?").bind(at, reason, accountId, keepIdHash || "").run();
}

/* ---------- Viewing and ending sessions ---------- */

/** A session readSession would still accept: not ended, inside the absolute limit and inside the idle limit. Binds: now, idle cutoff. */
const LIVE_SESSION = "s.revoked_at IS NULL AND s.expires_at > ? AND s.last_seen_at > ?";
const idleCutoff = (config: AuthConfig, now: Date) => new Date(now.getTime() - minutes(config.sessionIdleMinutes)).toISOString();
/** Sessions are named by the start of their stored hash: enough to pick one within an account, useless for signing in. */
const SESSION_ID_LENGTH = 16;
export const sessionId = (idHash: string) => idHash.slice(0, SESSION_ID_LENGTH);
export type SessionSummary = { id: string; device: string | null; signedInAt: string; lastSeenAt: string; expiresAt: string; /** The session making this request. */current: boolean };

export async function listSessions(db: D1Database, config: AuthConfig, accountId: string, currentIdHash: string, now = new Date()): Promise<SessionSummary[]> {
  const { results } = await db.prepare(`SELECT s.id_hash, s.device, s.created_at, s.last_seen_at, s.expires_at FROM sessions s WHERE s.account_id = ? AND ${LIVE_SESSION} ORDER BY s.last_seen_at DESC, s.created_at DESC`)
    .bind(accountId, now.toISOString(), idleCutoff(config, now)).all<{ id_hash: string; device: string | null; created_at: string; last_seen_at: string; expires_at: string }>();
  return results.map((s) => ({ id: sessionId(s.id_hash), device: s.device, signedInAt: s.created_at, lastSeenAt: s.last_seen_at, expiresAt: s.expires_at, current: s.id_hash === currentIdHash }));
}

/** Ends one session of one account. The current session is refused: Sign out saves waiting edits first. */
export async function endSession(db: D1Database, by: Admin, accountId: string, id: unknown, currentIdHash: string, at = new Date().toISOString()) {
  if (typeof id !== "string" || !new RegExp(`^[a-f0-9]{${SESSION_ID_LENGTH}}$`).test(id)) throw fail(400, "Choose a session to end.");
  if (id === sessionId(currentIdHash)) throw fail(400, "This is the session you are using. Use Sign out instead.");
  const own = accountId === by.accountId;
  const ended = await db.prepare(`UPDATE sessions SET revoked_at = ?, revoke_reason = ? WHERE account_id = ? AND substr(id_hash, 1, ${SESSION_ID_LENGTH}) = ? AND revoked_at IS NULL RETURNING device, created_at`)
    .bind(at, own ? "ended_by_owner" : "revoked_by_administrator", accountId, id).first<{ device: string | null; created_at: string }>();
  if (!ended) throw fail(404, "This session has already ended.");
  await audit(db, { ...by, action: own ? "auth.session_ended" : "account.session_ended", target: accountId, detail: { device: ended.device, signedInAt: ended.created_at } }, at);
}

/** Ends every other session of the signed-in employee's own account. */
export async function endOtherSessions(db: D1Database, session: Session, at = new Date().toISOString()) {
  await revokeAccountSessions(db, session.accountId, "ended_by_owner", session.idHash, at);
  await audit(db, { accountId: session.accountId, employeeId: session.employeeId, action: "auth.other_sessions_ended", target: session.accountId }, at);
}

/** Changes the signed-in employee's own password after verifying the current one; all other sessions are revoked. */
export async function changeOwnPassword(db: D1Database, session: Session, input: { currentPassword?: unknown; newPassword?: unknown }, at = new Date().toISOString()) {
  const account = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(session.accountId).first<AccountRow>();
  if (!account || !account.active) throw fail(401, "Your session has ended. Sign in again.");
  if (typeof input.currentPassword !== "string" || !(await verifyPassword(input.currentPassword, account.password_hash))) {
    await audit(db, { accountId: account.id, employeeId: account.employee_id, action: "auth.password_change_failed" }, at);
    throw fail(400, "The current password is not correct.");
  }
  const problem = passwordProblem(input.newPassword, account.username);
  if (problem) throw fail(400, problem);
  if (await verifyPassword(input.newPassword as string, account.password_hash)) throw fail(400, "Choose a password different from the current one.");
  await db.prepare("UPDATE accounts SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ?").bind(await hashPassword(input.newPassword as string), at, at, account.id).run();
  await revokeAccountSessions(db, account.id, "password_changed", session.idHash, at);
  await audit(db, { accountId: account.id, employeeId: account.employee_id, action: "auth.password_changed" }, at);
}

/* ---------- Administrator account management ---------- */

/**
 * An existing account whose trial password was cancelled and whose employee has not chosen a password since. Every way of
 * choosing one (activation link, emailed code, own change) sets password_changed_at, which ends this. Table alias: a.
 */
const PASSWORD_CANCELLED = "(a.activated_at IS NOT NULL AND a.password_cancelled_at IS NOT NULL AND a.password_cancelled_at > coalesce(a.password_changed_at, ''))";
/** May receive an activation link: the above, not deactivated, with a sign-in email. */
const NEEDS_ACTIVATION = `(a.active = 1 AND a.email IS NOT NULL AND ${PASSWORD_CANCELLED})`;

export type AccountSummary = { id: string; username: string; email: string | null; employeeId: string; active: boolean; mustChangePassword: boolean; passwordChangedAt: string | null; createdAt: string; activeSessions: number;
  /** Null while the employee has not yet set a password from an invitation. */activatedAt: string | null; /** Sign-ins before the trial password was cancelled are not counted. */firstSignInAt: string | null; lastSignInAt: string | null; /** The trial password was cancelled and the employee has not chosen a password since. */passwordCancelled: boolean; invitedAt: string | null; /** Expiry of the current unused invitation link, if any. */invitationExpiresAt: string | null };
export async function listAccounts(db: D1Database, config: AuthConfig, nowDate = new Date()): Promise<AccountSummary[]> {
  const now = nowDate.toISOString();
  const { results } = await db.prepare(`SELECT a.id, a.username, a.email, a.employee_id, a.active, a.must_change_password, a.password_changed_at, a.created_at, a.activated_at, a.last_sign_in_at, a.invited_at,
    (SELECT COUNT(*) FROM sessions s WHERE s.account_id = a.id AND ${LIVE_SESSION}) AS active_sessions,
    (SELECT MAX(i.expires_at) FROM invitations i WHERE i.account_id = a.id AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?) AS invitation_expires_at,
    ${PASSWORD_CANCELLED} AS password_cancelled,
    (SELECT MIN(s.created_at) FROM sessions s WHERE s.account_id = a.id AND s.created_at > coalesce(a.password_cancelled_at, '')) AS first_sign_in_at,
    CASE WHEN a.last_sign_in_at > coalesce(a.password_cancelled_at, '') THEN a.last_sign_in_at END AS own_last_sign_in_at
    FROM accounts a ORDER BY a.username`).bind(now, idleCutoff(config, nowDate), now).all<{ id: string; username: string; email: string | null; employee_id: string; active: number; must_change_password: number; password_changed_at: string | null; created_at: string; activated_at: string | null; last_sign_in_at: string | null; invited_at: string | null; active_sessions: number; invitation_expires_at: string | null; password_cancelled: number; first_sign_in_at: string | null; own_last_sign_in_at: string | null }>();
  return results.map((r) => ({ id: r.id, username: r.username, email: r.email, employeeId: r.employee_id, active: !!r.active, mustChangePassword: !!r.must_change_password, passwordChangedAt: r.password_changed_at, createdAt: r.created_at, activeSessions: r.active_sessions, activatedAt: r.activated_at, lastSignInAt: r.own_last_sign_in_at, firstSignInAt: r.first_sign_in_at, passwordCancelled: !!r.password_cancelled, invitedAt: r.invited_at, invitationExpiresAt: r.invitation_expires_at }));
}

type Admin = { accountId: string; employeeId: string };
/** Creates an account for an existing employee record and returns a one-time temporary password. */
export async function createAccount(db: D1Database, admin: Admin, input: { username?: unknown; employeeId?: unknown; email?: unknown }, employeeExists: (id: string) => boolean, at = new Date().toISOString()) {
  const username = normalizeUsername(input.username), employeeId = typeof input.employeeId === "string" ? input.employeeId : "";
  const email = emailInput(input.email);
  if (!validUsername(username)) throw fail(400, "Usernames are 3–40 characters: letters, digits, dot, hyphen or underscore.");
  if (!employeeExists(employeeId)) throw fail(400, "Choose an active employee from the directory.");
  if (await db.prepare("SELECT id FROM accounts WHERE username = ?").bind(username).first()) throw fail(409, "That username is already in use.");
  if (await db.prepare("SELECT id FROM accounts WHERE employee_id = ?").bind(employeeId).first()) throw fail(409, "This employee already has an account. Reset its password instead.");
  const id = crypto.randomUUID(), temporary = temporaryPassword();
  try {
    await db.prepare("INSERT INTO accounts (id, username, email, employee_id, password_hash, must_change_password, active, created_at, created_by, updated_at, activated_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)")
      .bind(id, username, email, employeeId, await hashPassword(temporary), at, admin.accountId, at, at).run();
  } catch (error) { throw uniqueFailure(error); }
  await audit(db, { ...admin, action: "account.created", target: id, detail: { username, employeeId, email } }, at);
  return { id, username, email, employeeId, temporaryPassword: temporary };
}

/** An email from the request: "" or missing clears it; anything else must be a valid address. */
function emailInput(value: unknown): string | null {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
  const email = normalizeEmail(value);
  if (!validEmail(email)) throw fail(400, "Enter a valid email address, or leave it empty.");
  return email;
}
/** The database refuses a second account with the same username, employee or email (unique indexes): report which. */
function uniqueFailure(error: unknown) {
  const text = error instanceof Error ? error.message : "";
  if (/UNIQUE/i.test(text) && /email/i.test(text)) return fail(409, "That email address is already used by another account.");
  if (/UNIQUE/i.test(text)) return fail(409, "That username or employee already has an account.");
  return error;
}

/** Adds, changes or removes an account's sign-in email. The username keeps working either way. */
export async function setAccountEmail(db: D1Database, admin: Admin, accountId: string, value: unknown, at = new Date().toISOString()) {
  const email = emailInput(value);
  const before = await db.prepare("SELECT email FROM accounts WHERE id = ?").bind(accountId).first<{ email: string | null }>();
  if (!before) throw fail(404, "Account not found.");
  if (before.email === email) return { id: accountId, email };
  try { await db.prepare("UPDATE accounts SET email = ?, updated_at = ? WHERE id = ?").bind(email, at, accountId).run(); }
  catch (error) { throw uniqueFailure(error); }
  // A link already sent to the old address must stop working, and must never write that address back.
  await revokeInvitations(db, accountId, at);
  await audit(db, { ...admin, action: "account.email_changed", target: accountId, detail: { before: before.email, after: email } }, at);
  return { id: accountId, email };
}

/** Issues a new temporary password: the account must change it at next sign-in and every session is revoked. */
export async function resetAccountPassword(db: D1Database, admin: Admin, accountId: string, at = new Date().toISOString()) {
  const account = await db.prepare("SELECT id, username, activated_at FROM accounts WHERE id = ?").bind(accountId).first<{ id: string; username: string; activated_at: string | null }>();
  if (!account) throw fail(404, "Account not found.");
  if (!account.activated_at) throw fail(409, "This employee has not activated the account yet. Send the invitation again instead.");
  const temporary = temporaryPassword();
  await db.prepare("UPDATE accounts SET password_hash = ?, must_change_password = 1, updated_at = ? WHERE id = ?").bind(await hashPassword(temporary), at, accountId).run();
  await db.prepare("DELETE FROM auth_throttle WHERE key IN (?, ?)").bind("account:" + account.id, "user:" + account.username).run();
  await revokeAccountSessions(db, accountId, "password_reset", undefined, at);
  await revokeInvitations(db, accountId, at);
  await audit(db, { ...admin, action: "account.password_reset", target: accountId }, at);
  return { id: accountId, username: account.username, temporaryPassword: temporary };
}

export async function setAccountActive(db: D1Database, admin: Admin, accountId: string, active: boolean, at = new Date().toISOString()) {
  if (accountId === admin.accountId && !active) throw fail(400, "You cannot deactivate your own account.");
  // An invited account becomes active only when the employee sets a password; it cannot be switched on here.
  const result = await db.prepare("UPDATE accounts SET active = ?, updated_at = ? WHERE id = ? AND (? = 0 OR activated_at IS NOT NULL)").bind(active ? 1 : 0, at, accountId, active ? 1 : 0).run();
  if (!result.meta.changes) throw fail(active ? 409 : 404, active ? "This employee has not activated the account yet. Send the invitation again instead." : "Account not found.");
  if (!active) { await revokeAccountSessions(db, accountId, "deactivated", undefined, at); await revokeInvitations(db, accountId, at); }
  await audit(db, { ...admin, action: active ? "account.reactivated" : "account.deactivated", target: accountId }, at);
}

export async function revokeSessionsByAdmin(db: D1Database, admin: Admin, accountId: string, at = new Date().toISOString()) {
  await revokeAccountSessions(db, accountId, "revoked_by_administrator", undefined, at);
  await audit(db, { ...admin, action: "account.sessions_revoked", target: accountId }, at);
}

/* ---------- Invitations ---------- */

export const INVITATION_INVALID = "This link is not valid any more: it was already used, it expired, or a newer one was sent. If you have already chosen a password, sign in with it. Otherwise ask your administrator for a new link.";
const revokeInvitations = (db: D1Database, accountId: string, at: string) => db.prepare("UPDATE invitations SET revoked_at = ? WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(at, accountId).run();

export type InvitationInput = { employeeId: string; employeeName: string; email: unknown; /** Group sending: never replaces a link that still works. */onlyIfNone?: boolean };
/** Group sending found a working link (possibly from another tab a moment ago): nothing was created and nothing is sent. */
export const ALREADY_INVITED = "This employee already has a working invitation, so no second one was sent.";
const hasOpenInvitation = async (db: D1Database, accountId: string, at: string) => !!(await db.prepare("SELECT 1 FROM invitations WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?").bind(accountId, at).first());
/**
 * Prepares an invitation for an existing employee record: creates the account if needed (sign-in ID = the fixed
 * employee ID, not yet active), saves the work email, replaces any earlier link and returns the new one-time token.
 * The caller sends the email and calls `cancelInvitation` if sending fails.
 */
export async function createInvitation(db: D1Database, admin: Admin, input: InvitationInput, ttlHours: number, now = new Date()) {
  const at = now.toISOString();
  const email = normalizeEmail(input.email);
  if (!validEmail(email)) throw fail(400, "Enter the employee's work email address.");
  let account = await db.prepare("SELECT * FROM accounts WHERE employee_id = ?").bind(input.employeeId).first<AccountRow>();
  if (account?.activated_at && account.active) throw fail(409, "This employee has already activated the account. Use Reset password if they cannot sign in.");
  if (account?.activated_at && !account.active) throw fail(409, "This account is deactivated. Reactivate it instead of sending an invitation.");
  if (input.onlyIfNone && account && await hasOpenInvitation(db, account.id, at)) throw fail(409, ALREADY_INVITED);
  try {
    if (!account) {
      const username = input.employeeId.toLowerCase();
      if (!validUsername(username)) throw fail(400, "This employee ID cannot be used to sign in. Edit the employee record first.");
      const id = crypto.randomUUID();
      // "!invited" is not a valid password hash: nothing can sign in to this account until the invitation is completed.
      await db.prepare("INSERT INTO accounts (id, username, email, employee_id, password_hash, must_change_password, active, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, '!invited', 0, 0, ?, ?, ?)").bind(id, username, email, input.employeeId, at, admin.accountId, at).run();
      account = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<AccountRow>();
    } else if (account.email !== email) {
      await db.prepare("UPDATE accounts SET email = ?, updated_at = ? WHERE id = ?").bind(email, at, account.id).run();
    }
  } catch (error) {
    // Two group sends at once: the other one created the account first. Its link decides below.
    account = input.onlyIfNone ? await db.prepare("SELECT * FROM accounts WHERE employee_id = ? AND email = ?").bind(input.employeeId, email).first<AccountRow>() : null;
    if (!account) throw uniqueFailure(error);
  }
  const token = randomToken(), expiresAt = new Date(now.getTime() + ttlHours * 3_600_000).toISOString();
  if (input.onlyIfNone) {
    // One statement decides, so two group sends at the same moment issue one link and one email.
    const issued = await db.prepare(`INSERT INTO invitations (token_hash, account_id, email, created_at, created_by, expires_at) SELECT ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM invitations WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?) AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND activated_at IS NULL)`)
      .bind(await sha256Hex(token), account!.id, email, at, admin.employeeId, expiresAt, account!.id, at, account!.id).run();
    if (issued.meta.changes !== 1) throw fail(409, ALREADY_INVITED);
    await db.prepare("UPDATE accounts SET invited_at = ?, updated_at = ? WHERE id = ?").bind(at, at, account!.id).run();
    return { accountId: account!.id, employeeId: input.employeeId, email, token, expiresAt };
  }
  await db.batch([
    db.prepare("UPDATE invitations SET revoked_at = ? WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(at, account!.id),
    db.prepare("INSERT INTO invitations (token_hash, account_id, email, created_at, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)").bind(await sha256Hex(token), account!.id, email, at, admin.employeeId, expiresAt),
    db.prepare("UPDATE accounts SET invited_at = ?, updated_at = ? WHERE id = ?").bind(at, at, account!.id),
  ]);
  return { accountId: account!.id, employeeId: input.employeeId, email, token, expiresAt };
}
export const NOT_FOR_ACTIVATION = "This employee does not need an activation email: they already chose their own password, or the account is deactivated or has no email.";
/** Group sending found a working activation link: nothing was created and nothing is sent. */
export const ALREADY_SENT = "This employee already has a working activation link, so no second one was sent.";
/**
 * Prepares an activation link for an existing account whose trial password was cancelled (NEEDS_ACTIVATION), to the
 * sign-in email saved on the account. Nothing about the account itself changes until the employee uses the link.
 * `expectedEmail` is the address the Administrator saw: if it changed meanwhile, nothing is sent.
 */
export async function createActivation(db: D1Database, admin: Pick<Admin, "employeeId">, input: { employeeId: string; expectedEmail: unknown; onlyIfNone?: boolean }, ttlHours: number, now = new Date()) {
  const at = now.toISOString();
  const account = await db.prepare(`SELECT a.id, a.email FROM accounts a WHERE a.employee_id = ? AND ${NEEDS_ACTIVATION}`).bind(input.employeeId).first<{ id: string; email: string }>();
  if (!account) throw fail(409, NOT_FOR_ACTIVATION);
  if (normalizeEmail(input.expectedEmail) !== account.email) throw fail(409, "The email address of this account has changed. Reload the page and check it before sending.");
  if (input.onlyIfNone && await hasOpenInvitation(db, account.id, at)) throw fail(409, ALREADY_SENT);
  const token = randomToken(), tokenHash = await sha256Hex(token), expiresAt = new Date(now.getTime() + ttlHours * 3_600_000).toISOString();
  // One batch: a deliberate resend first withdraws the old link; a group send inserts only while no link works.
  const insert = db.prepare(`INSERT INTO invitations (token_hash, account_id, email, created_at, created_by, expires_at) SELECT ?, a.id, a.email, ?, ?, ? FROM accounts a
    WHERE a.id = ? AND a.email = ? AND ${NEEDS_ACTIVATION} AND NOT EXISTS (SELECT 1 FROM invitations i WHERE i.account_id = a.id AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?)`)
    .bind(tokenHash, at, admin.employeeId, expiresAt, account.id, account.email, at);
  const mark = db.prepare("UPDATE accounts SET invited_at = ?, updated_at = ? WHERE id = ? AND changes() = 1").bind(at, at, account.id);
  const results = await db.batch(input.onlyIfNone ? [insert, mark] : [db.prepare("UPDATE invitations SET revoked_at = ? WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(at, account.id), insert, mark]);
  if (results.at(-2)!.meta.changes !== 1) throw fail(409, input.onlyIfNone ? ALREADY_SENT : NOT_FOR_ACTIVATION);
  return { accountId: account.id, employeeId: input.employeeId, email: account.email, token, expiresAt };
}
/** Withdraws a link whose email could not be sent. */
export async function cancelInvitation(db: D1Database, token: string, at = new Date().toISOString()) {
  await db.prepare("UPDATE invitations SET revoked_at = ? WHERE token_hash = ? AND used_at IS NULL").bind(at, await sha256Hex(token)).run();
}

type OpenInvitation = { token_hash: string; account_id: string; email: string; expires_at: string; employee_id: string; username: string; /** 1 = activation of an existing account; 0 = invitation to a new one. */existing: number };
/** A link works while its account still waits for it: never activated, or an existing account that needs activation at that address. */
const LINK_USABLE = `(a.activated_at IS NULL OR (${NEEDS_ACTIVATION} AND a.email = i.email))`;
async function openInvitation(db: D1Database, token: unknown, now: string): Promise<OpenInvitation | null> {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  return db.prepare(`SELECT i.token_hash, i.account_id, i.email, i.expires_at, a.employee_id, a.username, a.activated_at IS NOT NULL AS existing FROM invitations i JOIN accounts a ON a.id = i.account_id
    WHERE i.token_hash = ? AND ${LINK_USABLE} AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?`).bind(await sha256Hex(token), now).first<OpenInvitation>();
}

/** What the "set your password" page shows. Any unusable link gets the same answer. */
export async function checkInvitation(db: D1Database, token: unknown, employeeActive: EmployeeCheck, now = new Date().toISOString()) {
  const invitation = await openInvitation(db, token, now);
  if (!invitation || !(await employeeActive(invitation.employee_id))) throw fail(410, INVITATION_INVALID);
  return { employeeId: invitation.employee_id, email: invitation.email, expiresAt: invitation.expires_at, existing: !!invitation.existing };
}

/** The employee sets their password from the link: the link is used up, the account becomes active and is signed in. */
export async function acceptInvitation(db: D1Database, config: AuthConfig, input: { token: unknown; password: unknown; device?: string | null }, employeeActive: EmployeeCheck, nowDate = new Date()) {
  const at = nowDate.toISOString();
  const invitation = await openInvitation(db, input.token, at);
  if (!invitation || !(await employeeActive(invitation.employee_id))) throw fail(410, INVITATION_INVALID);
  const problem = passwordProblem(input.password, invitation.employee_id) || passwordProblem(input.password, invitation.username);
  if (problem) throw fail(400, problem);
  const hash = await hashPassword(input.password as string);
  // Marking the link used and setting the password happen together, and only once even if the form is sent twice. The
  // account is checked in the same statement: a password chosen a moment ago with an emailed code is never replaced.
  const mine = "EXISTS (SELECT 1 FROM accounts WHERE id = ? AND password_hash = ?)";
  const [used] = await db.batch([
    db.prepare(`UPDATE invitations AS i SET used_at = ? WHERE i.token_hash = ? AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = i.account_id AND ${LINK_USABLE})`).bind(at, invitation.token_hash, at),
    // An existing account keeps the date it was first activated, its employee, permissions, photo and history.
    db.prepare("UPDATE accounts SET password_hash = ?, must_change_password = 0, active = 1, activated_at = coalesce(activated_at, ?), password_changed_at = ?, email = ?, updated_at = ? WHERE id = ? AND changes() = 1").bind(hash, at, at, invitation.email, at, invitation.account_id),
    db.prepare(`UPDATE sessions SET revoked_at = ?, revoke_reason = 'activated' WHERE account_id = ? AND revoked_at IS NULL AND ${mine}`).bind(at, invitation.account_id, invitation.account_id, hash),
    db.prepare(`DELETE FROM password_reset_codes WHERE account_id = ? AND ${mine}`).bind(invitation.account_id, invitation.account_id, hash),
    db.prepare(`DELETE FROM auth_throttle WHERE key IN (?, ?) AND ${mine}`).bind("account:" + invitation.account_id, "user:" + invitation.username, invitation.account_id, hash),
  ]);
  if (used.meta.changes !== 1) throw fail(410, INVITATION_INVALID);
  await revokeInvitations(db, invitation.account_id, at);
  await audit(db, { accountId: invitation.account_id, employeeId: invitation.employee_id, action: "account.activated", target: invitation.account_id, detail: { existing: !!invitation.existing } }, at);
  const account = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(invitation.account_id).first<AccountRow>();
  return startSession(db, config, account!, nowDate, input.device);
}

/* ---------- Self-service password reset (6-digit code by email) ---------- */

/**
 * "Forgot your password or setting it up for the first time?": the employee enters a work email or employee ID and
 * receives a 6-digit code at the sign-in email of that account, then chooses a password with it. The administrator
 * never issues or sees it. Only a SHA-256 hash of "<account id>:<code>" is stored (table password_reset_codes, one open
 * code per account); the code is never logged, audited or kept anywhere else.
 */
export const RESET_CODE_SENT = "If that account exists and has a work email, we sent a 6-digit code to it. It expires in 15 minutes.";
/** One message for every unusable code: wrong, expired, used up, never sent, or an unknown or inactive account. */
export const RESET_CODE_INVALID = "The code is wrong or has expired. Ask for a new code.";
export const RESET_TOO_MANY_REQUESTS = "Too many requests. Try again later.";
export const RESET_TOO_MANY_ATTEMPTS = "Too many attempts. Try again later.";
export const RESET_CODE_MINUTES = 15;
const CODE_ATTEMPTS = 5, CODES_PER_ACCOUNT = 3, REQUESTS_PER_ADDRESS = 10, RESET_WINDOW_MINUTES = 60, VERIFY_ADDRESS_LIMIT = 20;
/** Request counters are fixed windows: the count decides, so they never set a lock. */
const COUNT_ONLY = Number.POSITIVE_INFINITY;
const codeHash = (accountId: string, code: string) => sha256Hex(accountId + ":" + code);

export type CodeDelivery = { mode: string | null; allowed: (address: string) => boolean };
export type IssuedCode = { code: string; to: string; accountId: string; employeeId: string; expiresAt: string };

/**
 * Issues a code when one may be sent; the caller emails it. Returns null (audited with the reason) for an unknown,
 * inactive or email-less account, an account over its hourly limit, email switched off, or a recipient outside
 * MAIL_ALLOWED_RECIPIENTS: the caller gives the same reply either way. Too many requests from one address: 429.
 * A code is stored only when it can be sent, so a refused request never replaces a code already on its way.
 */
export async function requestPasswordCode(db: D1Database, input: { identifier: unknown; address: string }, employeeActive: EmployeeCheck, delivery: CodeDelivery, nowDate = new Date()): Promise<IssuedCode | null> {
  const now = nowDate.getTime(), at = nowDate.toISOString();
  const identifier = normalizeUsername(input.identifier);
  // Every request from an address counts, whatever the identifier: 10 per hour.
  const addressKey = "reset:addr:" + input.address;
  if ((await throttleState(db, addressKey, now, RESET_WINDOW_MINUTES)).failures >= REQUESTS_PER_ADDRESS) {
    await audit(db, { action: "auth.reset_code_suppressed", target: identifier.slice(0, 254) || "-", detail: { reason: "address limit" } }, at);
    throw fail(429, RESET_TOO_MANY_REQUESTS);
  }
  await recordFailure(db, addressKey, COUNT_ONLY, now, RESET_WINDOW_MINUTES);
  const account = identifier && identifier.length <= 254 ? await findAccount(db, identifier) : null;
  const skip = async (reason: string, action = "auth.reset_code_suppressed") => {
    await audit(db, { accountId: account?.id, employeeId: account?.employee_id, action, target: identifier.slice(0, 254) || "-", detail: { reason } }, at);
    return null;
  };
  if (!account) return skip("unknown");
  if (!account.active || !(await employeeActive(account.employee_id))) return skip("inactive");
  if (!account.email) return skip("no email");
  // At most 3 codes per account per hour; further requests are answered the same way and send nothing.
  const accountKey = "reset:account:" + account.id;
  if ((await throttleState(db, accountKey, now, RESET_WINDOW_MINUTES)).failures >= CODES_PER_ACCOUNT) return skip("account limit");
  if (!delivery.mode) return skip("mail off");
  if (!delivery.allowed(account.email)) return skip("recipient not allowed", "auth.reset_code_blocked");
  const code = sixDigitCode(), expiresAt = new Date(now + minutes(RESET_CODE_MINUTES)).toISOString();
  // A new code replaces the previous one (and its attempt count).
  await db.prepare(`INSERT INTO password_reset_codes (account_id, code_hash, expires_at, attempts, created_at, address) VALUES (?, ?, ?, 0, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = excluded.created_at, address = excluded.address`)
    .bind(account.id, await codeHash(account.id, code), expiresAt, at, input.address).run();
  await recordFailure(db, accountKey, COUNT_ONLY, now, RESET_WINDOW_MINUTES);
  return { code, to: account.email, accountId: account.id, employeeId: account.employee_id, expiresAt };
}

/**
 * Sets a new password with an emailed code and signs the employee in. Every unusable code gets RESET_CODE_INVALID
 * (400) after a dummy password check, so unknown, expired and wrong take similar time. 5 wrong codes delete the code.
 * A password that breaks the rules is refused only after the code matched, and leaves the code usable.
 * Success: new hash, no forced change, code deleted, the account's sign-in lockout cleared (someone else's guessing
 * never strands the employee), every session revoked, audited, then a new session.
 */
export async function resetPasswordWithCode(db: D1Database, config: AuthConfig, input: { identifier: unknown; code: unknown; password: unknown; address: string; device?: string | null }, employeeActive: EmployeeCheck, nowDate = new Date()) {
  const now = nowDate.getTime(), at = nowDate.toISOString();
  const identifier = normalizeUsername(input.identifier), target = identifier.slice(0, 254) || "-";
  const code = typeof input.code === "string" ? input.code.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  const addressKey = "reset-verify:addr:" + input.address;
  if ((await throttleState(db, addressKey, now)).locked) {
    await burnPasswordCheck(password || "x");
    await audit(db, { action: "auth.password_reset_blocked", target, detail: { reason: "address limit" } }, at);
    throw fail(429, RESET_TOO_MANY_ATTEMPTS);
  }
  const refuse = async (reason: string, account?: AccountRow | null) => {
    await burnPasswordCheck(password || "x");
    await recordFailure(db, addressKey, VERIFY_ADDRESS_LIMIT, now);
    await audit(db, { accountId: account?.id, employeeId: account?.employee_id, action: "auth.password_reset_failed", target, detail: { reason } }, at);
    return fail(400, RESET_CODE_INVALID);
  };
  if (!identifier || identifier.length > 254 || !/^\d{6}$/.test(code)) throw await refuse("format");
  const account = await findAccount(db, identifier);
  const row = account ? await db.prepare("SELECT code_hash, expires_at, attempts FROM password_reset_codes WHERE account_id = ?").bind(account.id).first<{ code_hash: string; expires_at: string; attempts: number }>() : null;
  if (!account || !row) throw await refuse(account ? "no code" : "unknown", account);
  if (row.expires_at <= at || row.attempts >= CODE_ATTEMPTS) {
    await db.prepare("DELETE FROM password_reset_codes WHERE account_id = ? AND code_hash = ?").bind(account.id, row.code_hash).run();
    throw await refuse("expired", account);
  }
  if (!account.active || !(await employeeActive(account.employee_id))) throw await refuse("inactive", account);
  if (!timingSafeEqualHex(await codeHash(account.id, code), row.code_hash)) {
    // Counted on the stored row itself, so parallel guesses cannot exceed 5 in total; the 5th deletes the code.
    await db.batch([
      db.prepare("UPDATE password_reset_codes SET attempts = attempts + 1 WHERE account_id = ? AND code_hash = ?").bind(account.id, row.code_hash),
      db.prepare("DELETE FROM password_reset_codes WHERE account_id = ? AND attempts >= ?").bind(account.id, CODE_ATTEMPTS),
    ]);
    throw await refuse(row.attempts + 1 >= CODE_ATTEMPTS ? "wrong code, code deleted" : "wrong code", account);
  }
  const problem = passwordProblem(password, account.username);
  if (problem) throw fail(400, problem);
  const hash = await hashPassword(password);
  // One batch. The code is deleted first and everything else depends on that: if the same code is sent twice at once,
  // only one request changes the password, and the other cannot revoke the winner's new session.
  const changedHere = "EXISTS (SELECT 1 FROM accounts WHERE id = ? AND password_hash = ?)";
  const [used] = await db.batch([
    db.prepare("DELETE FROM password_reset_codes WHERE account_id = ? AND code_hash = ? AND expires_at > ? AND attempts < ?").bind(account.id, row.code_hash, at, CODE_ATTEMPTS),
    db.prepare("UPDATE accounts SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ? AND changes() = 1").bind(hash, at, at, account.id),
    auditStatement(db, { accountId: account.id, employeeId: account.employee_id, action: "auth.password_reset_self", target: account.id }, at, true),
    db.prepare(`UPDATE sessions SET revoked_at = ?, revoke_reason = 'password_reset' WHERE account_id = ? AND revoked_at IS NULL AND ${changedHere}`).bind(at, account.id, account.id, hash),
    db.prepare(`DELETE FROM auth_throttle WHERE key IN (?, ?) AND ${changedHere}`).bind("account:" + account.id, "user:" + account.username, account.id, hash),
  ]);
  if (used.meta.changes !== 1) throw fail(400, RESET_CODE_INVALID);
  const updated = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(account.id).first<AccountRow>();
  return { ...(await startSession(db, config, updated!, nowDate, input.device)), email: updated!.email, changedAt: at };
}

/* ---------- One-time Administrator setup ---------- */

/**
 * First sign-in account on a hosting platform without direct database access (e.g. Sites): the person holding the
 * server secret ADMIN_SETUP_TOKEN creates the Administrator account (MA001 only) and chooses its password in the
 * browser. It works only while no MA001 account exists; the insert itself refuses a second account, so two
 * simultaneous requests cannot both succeed. Without the secret (or with one shorter than 32 characters) setup is off.
 */
export const SETUP_MIN_SECRET = 32;
export const SETUP_UNAVAILABLE = "Administrator setup is not available on this server.";
export const SETUP_DONE = "Administrator setup has already been completed. Sign in instead.";
const SETUP_LIMIT = 5;
/**
 * The setup secret as the running Worker sees it. Read from the Worker bindings, falling back to process.env
 * (nodejs_compat), and trimmed, so a pasted trailing newline or space does not break the comparison.
 */
const rawSetupSecret = (env: Record<string, unknown>) => {
  const v = env.ADMIN_SETUP_TOKEN ?? (globalThis as { process?: { env?: Record<string, unknown> } }).process?.env?.ADMIN_SETUP_TOKEN;
  return typeof v === "string" ? v.trim() : "";
};
/** "missing" / "too_short" / "ok". Never the value or its length: safe to show on the setup page and in diagnostics. */
export const setupSecretState = (env: Record<string, unknown>): "missing" | "too_short" | "ok" => {
  const s = rawSetupSecret(env);
  return !s ? "missing" : s.length < SETUP_MIN_SECRET ? "too_short" : "ok";
};
export const setupSecret = (env: Record<string, unknown>) => { const s = rawSetupSecret(env); return s.length >= SETUP_MIN_SECRET ? s : null; };
export const setupUnavailableMessage = (state: "missing" | "too_short") => state === "missing"
  ? SETUP_UNAVAILABLE + " The running deployment does not receive ADMIN_SETUP_TOKEN: check the secret's exact name on this site, then redeploy the saved version so the new deployment picks it up."
  : SETUP_UNAVAILABLE + ` The running deployment receives ADMIN_SETUP_TOKEN, but it is shorter than ${SETUP_MIN_SECRET} characters. Save a longer random value and redeploy.`;
export const setupOpen = async (db: D1Database, administratorId: string) => !(await db.prepare("SELECT id FROM accounts WHERE employee_id = ?").bind(administratorId).first());

export async function completeAdministratorSetup(db: D1Database, config: AuthConfig, input: { secret: string; token: unknown; password: unknown; address: string; administratorId: string; device?: string | null }, employeeActive: EmployeeCheck, nowDate = new Date()) {
  const now = nowDate.getTime(), at = nowDate.toISOString(), key = "setup:" + input.address;
  if ((await throttleState(db, key, now)).locked) throw fail(429, "Too many attempts. Wait 15 minutes and try again.");
  // Compare fingerprints of equal length in constant time.
  const given = typeof input.token === "string" ? input.token.trim() : "";
  const ok = timingSafeEqualHex(await sha256Hex(given), await sha256Hex(input.secret));
  if (!ok) { await recordFailure(db, key, SETUP_LIMIT, now); await audit(db, { action: "account.setup_refused", detail: { reason: "secret" } }, at); throw fail(403, "The setup secret is not correct."); }
  if (!(await setupOpen(db, input.administratorId))) throw fail(409, SETUP_DONE);
  if (!(await employeeActive(input.administratorId))) throw fail(409, "The Administrator's employee record is not active. Nothing was created.");
  const username = input.administratorId.toLowerCase();
  const problem = passwordProblem(input.password, username);
  if (problem) throw fail(400, problem);
  const id = crypto.randomUUID(), hash = await hashPassword(input.password as string);
  // One statement: the row is written only if no Administrator account exists at that moment.
  const created = await db.prepare(`INSERT INTO accounts (id, username, employee_id, password_hash, must_change_password, active, created_at, created_by, updated_at, activated_at, password_changed_at)
    SELECT ?, ?, ?, ?, 0, 1, ?, 'administrator-setup', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE employee_id = ? OR username = ?)`)
    .bind(id, username, input.administratorId, hash, at, at, at, at, input.administratorId, username).run().catch(() => ({ meta: { changes: 0 } }));
  if (created.meta.changes !== 1) throw fail(409, SETUP_DONE);
  await db.prepare("DELETE FROM auth_throttle WHERE key = ?").bind(key).run();
  await audit(db, { accountId: id, employeeId: input.administratorId, action: "account.setup", target: id, detail: { via: "administrator setup" } }, at);
  const account = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<AccountRow>();
  return startSession(db, config, account!, nowDate, input.device);
}
const timingSafeEqualHex = (a: string, b: string) => { let diff = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return diff === 0; };
