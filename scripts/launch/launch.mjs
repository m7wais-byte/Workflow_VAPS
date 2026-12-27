#!/usr/bin/env node
// Launch of the staff accounts, run from outside the platform by someone with access to the VAPS Cloudflare account.
//
//   node scripts/launch/launch.mjs status --remote --db vaps-test-db --bucket vaps-test-files
//   node scripts/launch/launch.mjs reset  …                 shows whose password would be cancelled; changes nothing
//   node scripts/launch/launch.mjs reset  … --apply 11      cancels them (11 = the number of accounts it showed)
//   node scripts/launch/launch.mjs send   …                 shows who would be written to; sends nothing
//   node scripts/launch/launch.mjs send   … --apply 11      hands the emails to the Worker, which sends them within 5 minutes
//
// `reset` returns every active account with a work email to "Pending activation": the password, open links and codes stop
// working and every session ends. Employee records, photos, permissions and history are not touched. It refuses until the
// Administrator has signed in with the email address the account has now, so the system is never left without anyone who
// can manage it; `--administrator-untested yes` skips that check when VAPS decides so (recovery: DEPLOY-CLOUDFLARE.md,
// Staff launch). `send` queues the welcome message and the activation email of each of them (server/launch.ts).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, query, target, wrangler } from '../backup/lib.mjs';

const ADMINISTRATOR = 'MA001';
const q = (v) => "'" + String(v).replaceAll("'", "''") + "'";
const LAUNCH = 'a.active = 1 AND a.email IS NOT NULL';
/** The same rule as server/auth.ts NEEDS_ACTIVATION. */
const PENDING = `${LAUNCH} AND a.activated_at IS NOT NULL AND a.password_cancelled_at IS NOT NULL AND a.password_cancelled_at > coalesce(a.password_changed_at, '')`;

export const accountsSql = `SELECT a.employee_id, a.email, a.active, (${LAUNCH}) AS launch, (${PENDING}) AS pending, a.last_sign_in_at,
  (SELECT count(*) FROM invitations i WHERE i.account_id = a.id AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AS open_links,
  (SELECT count(*) FROM sessions s WHERE s.account_id = a.id AND s.revoked_at IS NULL) AS sessions,
  (SELECT m.status FROM mail_outbox m WHERE m.audience = 'launch' AND m.event = 'welcome' AND m.employee_id = a.employee_id ORDER BY m.rowid DESC LIMIT 1) AS welcome,
  (SELECT m.status || coalesce(': ' || m.last_error, '') FROM mail_outbox m WHERE m.audience = 'launch' AND m.event = 'link-request' AND m.employee_id = a.employee_id ORDER BY m.rowid DESC LIMIT 1) AS link
  FROM accounts a ORDER BY a.employee_id`;

/** One row when the Administrator signed in after the last change of that account's email address (or it never changed). */
export const administratorReadySql = `SELECT a.email FROM accounts a WHERE a.employee_id = ${q(ADMINISTRATOR)} AND ${LAUNCH} AND a.last_sign_in_at >
  coalesce((SELECT max(l.at) FROM audit_log l WHERE l.record_id = a.id AND l.action = 'account.email_changed'), '')`;

export function resetSql(at) {
  return [
    `INSERT INTO audit_log (at, actor_id, action, record_type, record_id, detail, account_id) SELECT ${q(at)}, 'launch-script', 'account.password_cancelled', 'account', a.id, '{"reason":"launch"}', NULL FROM accounts a WHERE ${LAUNCH}`,
    // "!" is not a password hash, so no password matches it.
    `UPDATE accounts AS a SET password_hash = '!cancelled', password_cancelled_at = ${q(at)}, invited_at = NULL, activated_at = coalesce(activated_at, ${q(at)}), updated_at = ${q(at)} WHERE ${LAUNCH}`,
    `UPDATE sessions SET revoked_at = ${q(at)}, revoke_reason = 'password_cancelled' WHERE revoked_at IS NULL`,
    `UPDATE invitations SET revoked_at = ${q(at)} WHERE used_at IS NULL AND revoked_at IS NULL`,
    'DELETE FROM password_reset_codes',
    'DELETE FROM auth_throttle',
  ];
}

export function sendSql(at) {
  const row = (event, key, subject) => `INSERT INTO mail_outbox (id, dedupe_key, audience, event, employee_id, recipient, subject, status, attempts, created_at, updated_at)
    SELECT lower(hex(randomblob(16))), ${key}, 'launch', ${q(event)}, a.employee_id, a.email, ${q(subject)}, 'scheduled', 0, ${q(at)}, ${q(at)} FROM accounts a WHERE ${PENDING} ON CONFLICT(dedupe_key) DO NOTHING`;
  return [
    // One welcome message per employee, ever. Another run only asks again for links that were not sent.
    row('welcome', "'launch:welcome:' || a.employee_id", 'Welcome to VAPS Central – Workflow Launch'),
    row('link-request', `'launch:link:' || a.employee_id || ':' || ${q(at)}`, 'Activation email'),
    `INSERT INTO audit_log (at, actor_id, action, record_type, record_id, detail, account_id) VALUES (${q(at)}, 'launch-script', 'launch.approved', 'launch', 'launch', '{}', NULL)`,
  ];
}

function main() {
  const usage = 'node scripts/launch/launch.mjs status|reset|send --remote --db <D1 name> --bucket <R2 bucket name> [--apply <number of accounts>] [--administrator-untested yes]';
  const [command, ...rest] = process.argv.slice(2);
  if (!['status', 'reset', 'send'].includes(command)) throw new Error(usage);
  const args = parseArgs(rest, usage), t = target(args);
  const [accounts] = query(t, accountsSql);
  const chosen = command === 'status' ? accounts : accounts.filter((a) => command === 'send' ? a.pending : a.launch);
  console.table(chosen.map((a) => ({ employee: a.employee_id, email: a.email || '(none)', state: !a.launch ? 'left out: deactivated or no email' : a.pending ? 'pending activation' : 'has a password', sessions: a.sessions, 'open links': a.open_links, welcome: a.welcome || '', link: a.link || '', 'last sign-in': a.last_sign_in_at || '' })));
  const others = accounts.length - chosen.length;
  if (others) console.log(`Not included: ${accounts.filter((a) => !chosen.includes(a)).map((a) => a.employee_id).join(', ')}`);
  if (command === 'status') return;
  if (command === 'reset' && args['administrator-untested'] !== 'yes' && !query(t, administratorReadySql)[0].length) throw new Error(`${ADMINISTRATOR} has not signed in with the email address the account has now. Nothing was changed.`);
  if (args.apply === undefined) { console.log(`\nNothing was changed. To go ahead with these ${chosen.length} accounts, add: --apply ${chosen.length}`); return; }
  if (!chosen.length || Number(args.apply) !== chosen.length) throw new Error(`--apply must be ${chosen.length}, the number of accounts listed. Nothing was changed.`);
  const dir = mkdtempSync(join(tmpdir(), 'vaps-launch-')), file = join(dir, 'launch.sql');
  try {
    writeFileSync(file, (command === 'reset' ? resetSql : sendSql)(new Date().toISOString()).join(';\n') + ';\n', { mode: 0o600 });
    // One file is applied as one transaction: all of it or nothing.
    wrangler(['d1', 'execute', t.db, '--yes', '--file', file], t);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log(command === 'reset' ? `${chosen.length} accounts are pending activation.` : `${chosen.length} employees: the Worker sends the emails within 5 minutes. Check with: status`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (e) { console.error(e instanceof Error ? e.message : e); process.exit(1); }
}
