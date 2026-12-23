// Employee sign-in and server-side permission checks, exercised through the real API route handlers against a local
// D1 database and R2 bucket (Miniflare). Nothing here touches a deployed environment.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("") } }', d1Databases: ['DB'], r2Buckets: ['FILES'] });
const DB = await mf.getD1Database('DB');
const FILES = await mf.getR2Bucket('FILES');
for (const file of fs.readdirSync('drizzle').filter((f) => f.endsWith('.sql')).sort())
  for (const statement of fs.readFileSync('drizzle/' + file, 'utf8').split('--> statement-breakpoint')) if (statement.trim()) await DB.prepare(statement).run();
globalThis.__vapsTestEnv = { DB, FILES, AUTH_SESSION_IDLE_MINUTES: '60', AUTH_SESSION_MAX_HOURS: '8' };

// Bundle the route handlers as the Sites build does (import.meta.env defined → Sites edition), with the Worker env stubbed.
const routes = {
  login: 'app/api/auth/login/route.ts', logout: 'app/api/auth/logout/route.ts', session: 'app/api/auth/session/route.ts', password: 'app/api/auth/password/route.ts',
  sessions: 'app/api/auth/sessions/route.ts',
  accounts: 'app/api/admin/accounts/route.ts', account: 'app/api/admin/accounts/[id]/route.ts', workspace: 'app/api/workspace/route.ts', record: 'app/api/workspace/records/[key]/route.ts',
  job: 'app/api/jobs/[id]/route.ts', operations: 'app/api/jobs/[id]/operations/route.ts', trash: 'app/api/jobs/[id]/trash/route.ts', activities: 'app/api/activities/route.ts',
  files: 'app/api/files/route.ts', file: 'app/api/files/[id]/route.ts', requests: 'app/api/requests/route.ts', summary: 'app/api/job-summary/[id]/route.ts',
};
const entry = Object.entries(routes).map(([name, path]) => `export * as ${name} from ${JSON.stringify('./' + path)};`).join('\n')
  + '\nexport * as auth from "./server/auth.ts";\nexport * as http from "./server/http.ts";\nexport { buildDemoJobs, demoConfiguration } from "./app/demo-data.ts";';
const stub = { name: 'workers-env', setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'env', namespace: 'stub' })); b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const env = globalThis.__vapsTestEnv;' })); } };
const out = await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', plugins: [stub], define: { 'import.meta.env': '{}' }, jsx: 'automatic' });
const api = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

const ORIGIN = 'https://vaps.example';
/** Calls a route handler like a browser on the VAPS site would (same-origin marker header, JSON body, cookie). */
async function call(route, method, path, { json, cookie, params = {}, origin = ORIGIN, marker = true, body, headers = {} } = {}) {
  const h = new Headers(headers);
  if (json !== undefined) h.set('Content-Type', 'application/json');
  if (method !== 'GET') { if (origin) h.set('Origin', origin); if (marker) h.set('X-VAPS-Request', '1'); }
  if (cookie) h.set('Cookie', cookie);
  const request = new Request(ORIGIN + path, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body });
  const response = await api[route][method](request, { params: Promise.resolve(params) });
  const text = await response.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, setCookie: response.headers.get('Set-Cookie') || '', headers: response.headers };
}
const hashOf = async (cookie) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cookie.split('=')[1]))).toString('hex');
const cookieOf = (setCookie) => setCookie.split(';')[0];
const admin = { accountId: 'bootstrap', employeeId: 'MA001' };
const accounts = {};
/** Creates an account (as the bootstrap script would), signs in with the temporary password and sets a personal one. */
async function enrol(employeeId, username = employeeId.toLowerCase() + '.vaps') {
  const created = await api.auth.createAccount(DB, admin, { username, employeeId }, () => true);
  const first = await call('login', 'POST', '/api/auth/login', { json: { username, password: created.temporaryPassword } });
  assert.equal(first.status, 200); assert.equal(first.data.mustChangePassword, true);
  const password = 'Personal pass ' + employeeId + ' 2026';
  const changed = await call('password', 'POST', '/api/auth/password', { cookie: cookieOf(first.setCookie), json: { currentPassword: created.temporaryPassword, newPassword: password } });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  accounts[employeeId] = { id: created.id, username, password };
  return accounts[employeeId];
}
async function signIn(employeeId) {
  const a = accounts[employeeId];
  const r = await call('login', 'POST', '/api/auth/login', { json: { username: a.username, password: a.password } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return cookieOf(r.setCookie);
}

// Seed: the demo jobs and the duties/teams/routing they were built for, saved as shared settings (as a reviewed import would).
const now = new Date('2026-10-28T10:00:00+04:00');
const demoJobs = await api.buildDemoJobs(async (name, content) => ({ id: crypto.randomUUID(), name, size: content.length, type: 'text/plain' }), now);
for (const job of demoJobs) await DB.prepare("INSERT INTO jobs (id, job_number, payload, revision, trashed, updated_by, updated_at) VALUES (?, ?, ?, 1, 0, 'test-seed', ?)").bind(job.id, job.jobNumber || job.id, JSON.stringify(job), now.toISOString()).run();
const seed = { 'vaps-responsibilities-v1': { scopeSelector: 'SALIM', samplingApproval: 'SALIM', samplingReportChecker: 'SALIM', clientApproval: 'SALIM', ...api.demoConfiguration.roles }, 'vaps-lab-teams-v1': api.demoConfiguration.teams, 'vaps-test-routing-v1': api.demoConfiguration.routing };
for (const [key, value] of Object.entries(seed)) await DB.prepare("INSERT INTO settings (key, value, revision, updated_by, updated_at) VALUES (?, ?, 1, 'test-seed', ?)").bind(key, JSON.stringify(value), now.toISOString()).run();
for (const id of ['MA001', 'SALIM', 'WILFRED', 'SHEREIQI', 'NASSER', 'YAQEEN', 'MOHSIN', 'HUSSEINI', 'ALI']) await enrol(id);

test('sign-in: correct credentials create an HttpOnly, SameSite=Strict session bound to the employee', async () => {
  const r = await call('login', 'POST', '/api/auth/login', { json: { username: '  SALIM.vaps ', password: accounts.SALIM.password } });
  assert.equal(r.status, 200);
  assert.match(r.setCookie, /^__Host-vaps_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=28800; Secure$/);
  const s = await call('session', 'GET', '/api/auth/session', { cookie: cookieOf(r.setCookie) });
  assert.deepEqual([s.status, s.data.employeeId, s.data.mustChangePassword], [200, 'SALIM', false]);
  const stored = await DB.prepare('SELECT password_hash FROM accounts WHERE employee_id = ?').bind('SALIM').first();
  assert.match(stored.password_hash, /^pbkdf2-sha256\$100000\$/); assert.ok(!stored.password_hash.includes(accounts.SALIM.password));
});

test('sign-in: wrong password, unknown user and inactive account fail with one message that reveals nothing', async () => {
  const wrong = await call('login', 'POST', '/api/auth/login', { json: { username: 'wilfred.vaps', password: 'not the password' } });
  const unknown = await call('login', 'POST', '/api/auth/login', { json: { username: 'nobody.vaps', password: 'whatever it is' } });
  assert.equal(wrong.status, 401); assert.equal(unknown.status, 401);
  assert.equal(wrong.data.error, unknown.data.error); assert.equal(wrong.setCookie, '');
  const temp = await api.auth.createAccount(DB, admin, { username: 'humaid.vaps', employeeId: 'HUMAID' }, () => true);
  await api.auth.setAccountActive(DB, admin, temp.id, false);
  const inactive = await call('login', 'POST', '/api/auth/login', { json: { username: 'humaid.vaps', password: temp.temporaryPassword } });
  assert.deepEqual([inactive.status, inactive.data.error], [401, wrong.data.error]);
});

test('sign-in: repeated guessing pauses the username, even for the correct password, then a reset clears it', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await call('login', 'POST', '/api/auth/login', { json: { username: 'ali.vaps', password: 'guess number ' + i } })).status, 401);
  const blocked = await call('login', 'POST', '/api/auth/login', { json: { username: 'ali.vaps', password: accounts.ALI.password } });
  assert.equal(blocked.status, 429); assert.equal(blocked.setCookie, '');
  const reset = await api.auth.resetAccountPassword(DB, admin, accounts.ALI.id);
  const again = await call('login', 'POST', '/api/auth/login', { json: { username: 'ali.vaps', password: reset.temporaryPassword } });
  assert.equal(again.status, 200); assert.equal(again.data.mustChangePassword, true);
  const forced = await call('workspace', 'GET', '/api/workspace', { cookie: cookieOf(again.setCookie) });
  assert.equal(forced.status, 403, 'a temporary password must be changed before anything else');
  assert.equal((await call('password', 'POST', '/api/auth/password', { cookie: cookieOf(again.setCookie), json: { currentPassword: reset.temporaryPassword, newPassword: accounts.ALI.password } })).status, 200);
  assert.equal((await call('workspace', 'GET', '/api/workspace', { cookie: cookieOf(again.setCookie) })).status, 200);
});

test('sign-in: login is refused from another site or without the workspace marker header', async () => {
  const json = { username: 'salim.vaps', password: accounts.SALIM.password };
  assert.equal((await call('login', 'POST', '/api/auth/login', { json, origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('login', 'POST', '/api/auth/login', { json, marker: false })).status, 403);
});

test('logout revokes the session on the server', async () => {
  const cookie = await signIn('NASSER');
  assert.equal((await call('workspace', 'GET', '/api/workspace', { cookie })).status, 200);
  const out = await call('logout', 'POST', '/api/auth/logout', { cookie, json: {} });
  assert.equal(out.status, 200); assert.match(out.setCookie, /Max-Age=0/);
  const after = await call('workspace', 'GET', '/api/workspace', { cookie });
  assert.deepEqual([after.status, after.data.reason], [401, 'revoked']);
});

test('sessions expire after the absolute limit and after inactivity', async () => {
  const absolute = await signIn('NASSER'), idle = await signIn('NASSER');
  const hash = async (cookie) => { const token = cookie.split('=')[1]; const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)); return Buffer.from(d).toString('hex'); };
  await DB.prepare('UPDATE sessions SET expires_at = ? WHERE id_hash = ?').bind(new Date(Date.now() - 1000).toISOString(), await hash(absolute)).run();
  await DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?').bind(new Date(Date.now() - 61 * 60_000).toISOString(), await hash(idle)).run();
  for (const cookie of [absolute, idle]) { const r = await call('workspace', 'GET', '/api/workspace', { cookie }); assert.deepEqual([r.status, r.data.reason], [401, 'expired']); assert.match(r.setCookie, /Max-Age=0/); }
});

test('session time left: looking never extends it, working or Stay signed in does, and the maximum length never moves', async () => {
  const cookie = await signIn('NASSER'), hash = await hashOf(cookie);
  const row = () => DB.prepare('SELECT last_seen_at, expires_at FROM sessions WHERE id_hash = ?').bind(hash).first();
  const set = (seenMinutesAgo, endsInMinutes) => DB.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?').bind(new Date(Date.now() - seenMinutesAgo * 60_000).toISOString(), new Date(Date.now() + endsInMinutes * 60_000).toISOString(), hash).run();
  const near = (actual, minutes) => assert.ok(Math.abs(actual - minutes * 60) <= 5, `${actual} s is not about ${minutes} min`);
  // 60 minutes idle limit in this suite: 56 minutes without activity leaves 4.
  await set(56, 120); const before = await row();
  for (let i = 0; i < 2; i++) { const r = await call('session', 'GET', '/api/auth/session?check=1', { cookie }); assert.equal(r.status, 200); near(r.data.remainingSeconds, 4); assert.equal(r.data.endsBy, 'idle'); }
  assert.deepEqual(await row(), before, 'the check is not activity');
  const stay = await call('session', 'POST', '/api/auth/session', { cookie, json: {} });
  near(stay.data.remainingSeconds, 60); assert.equal((await row()).expires_at, before.expires_at);
  // Ordinary work in another tab extends it too.
  await set(56, 120); await call('workspace', 'GET', '/api/workspace', { cookie });
  near((await call('session', 'GET', '/api/auth/session?check=1', { cookie })).data.remainingSeconds, 60);
  // Close to the maximum length: staying does not help.
  await set(1, 4); const end = (await row()).expires_at;
  const last = await call('session', 'POST', '/api/auth/session', { cookie, json: {} });
  near(last.data.remainingSeconds, 4); assert.equal(last.data.endsBy, 'maximum'); assert.equal((await row()).expires_at, end);
  assert.equal((await call('session', 'POST', '/api/auth/session', { cookie, json: {}, origin: 'https://other.example' })).status, 403, 'only from the site itself');
  await set(61, 120);
  assert.deepEqual([(await call('session', 'GET', '/api/auth/session?check=1', { cookie })).data.reason, (await call('session', 'POST', '/api/auth/session', { cookie, json: {} })).status], ['expired', 401], 'an ended session cannot be extended');
});

test('sessions: listed with their device, ended one at a time, only within the right account; idle ones are neither listed nor counted', async () => {
  const idOf = (list, current) => list.find((x) => x.current === current).id;
  const phone = await signIn('NASSER'), laptop = await signIn('NASSER'), ma = await signIn('MA001');
  await DB.prepare("UPDATE sessions SET revoked_at = 'x' WHERE account_id = ? AND id_hash NOT IN (?, ?)").bind(accounts.NASSER.id, await hashOf(phone), await hashOf(laptop)).run();
  const mine = (await call('sessions', 'GET', '/', { cookie: laptop })).data.sessions;
  assert.equal(mine.length, 2); assert.equal(mine.filter((x) => x.current).length, 1);
  assert.ok(mine.every((x) => !JSON.stringify(x).includes(phone.split('=')[1]) && x.id.length === 16));
  // Another employee can neither end it nor see it; the account never comes from the request.
  const salim = await signIn('SALIM');
  assert.equal((await call('sessions', 'POST', '/', { cookie: salim, json: { sessionId: idOf(mine, false), accountId: accounts.NASSER.id } })).status, 404);
  assert.equal((await call('account', 'GET', '/', { cookie: salim, params: { id: accounts.NASSER.id } })).status, 403);
  assert.equal((await call('account', 'POST', '/', { cookie: salim, params: { id: accounts.NASSER.id }, json: { action: 'end-session', sessionId: idOf(mine, false) } })).status, 403);
  // The administrator's id must belong to the account named in the address.
  assert.equal((await call('account', 'POST', '/', { cookie: ma, params: { id: accounts.SALIM.id }, json: { action: 'end-session', sessionId: idOf(mine, false) } })).status, 404);
  assert.equal((await call('workspace', 'GET', '/', { cookie: phone })).status, 200);
  // The session in use is ended with Sign out, not here.
  assert.equal((await call('sessions', 'POST', '/', { cookie: laptop, json: { sessionId: idOf(mine, true) } })).status, 400);
  assert.equal((await call('sessions', 'POST', '/', { cookie: laptop, json: { sessionId: '%' } })).status, 400);
  // Ending one leaves the other working.
  assert.equal((await call('sessions', 'POST', '/', { cookie: laptop, json: { sessionId: idOf(mine, false) } })).status, 200);
  assert.equal((await call('workspace', 'GET', '/', { cookie: phone })).data.reason, 'revoked');
  assert.equal((await call('workspace', 'GET', '/', { cookie: laptop })).status, 200);
  // Administrator ends the remaining one.
  const seen = (await call('account', 'GET', '/', { cookie: ma, params: { id: accounts.NASSER.id } })).data.sessions;
  assert.equal(seen.length, 1); assert.equal(seen[0].current, false);
  assert.equal((await call('account', 'POST', '/', { cookie: ma, params: { id: accounts.NASSER.id }, json: { action: 'end-session', sessionId: seen[0].id } })).status, 200);
  assert.equal((await call('workspace', 'GET', '/', { cookie: laptop })).data.reason, 'revoked');
  const audits = (await DB.prepare("SELECT action, detail FROM audit_log WHERE action LIKE '%session_ended'").all()).results;
  assert.deepEqual(audits.map((x) => x.action).sort(), ['account.session_ended', 'auth.session_ended']); assert.ok(audits.every((x) => !x.detail.includes(seen[0].id)));
  // Idle past the limit: refused by the server, so it is not shown or counted as active.
  const idle = await signIn('NASSER');
  const count = async () => (await call('accounts', 'GET', '/', { cookie: ma })).data.accounts.find((x) => x.id === accounts.NASSER.id).activeSessions;
  assert.equal(await count(), 1);
  await DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?').bind(new Date(Date.now() - 24 * 3_600_000).toISOString(), await hashOf(idle)).run();
  assert.equal(await count(), 0);
  assert.equal((await call('account', 'GET', '/', { cookie: ma, params: { id: accounts.NASSER.id } })).data.sessions.length, 0);
  // All others at once.
  const a = await signIn('NASSER'), b = await signIn('NASSER'), c = await signIn('NASSER');
  assert.equal((await call('sessions', 'POST', '/', { cookie: c, json: { others: true } })).status, 200);
  assert.deepEqual([(await call('workspace', 'GET', '/', { cookie: a })).status, (await call('workspace', 'GET', '/', { cookie: b })).status, (await call('workspace', 'GET', '/', { cookie: c })).status], [401, 401, 200]);
});

test('device label: browser and system only', () => {
  const label = (ua) => api.http.deviceLabel(new Request('https://x.example/', { headers: ua ? { 'User-Agent': ua } : {} }));
  assert.equal(label('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'), 'Chrome on Windows');
  assert.equal(label('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0'), 'Edge on Windows');
  assert.equal(label('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'), 'Safari on iPhone');
  assert.equal(label('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'), 'Chrome on Android');
  assert.equal(label(''), null);
});

test('revocation: administrator sign-out, deactivation and an inactive employee record end existing sessions', async () => {
  const cookie = await signIn('HUSSEINI');
  await api.auth.revokeSessionsByAdmin(DB, admin, accounts.HUSSEINI.id);
  assert.equal((await call('workspace', 'GET', '/api/workspace', { cookie })).data.reason, 'revoked');
  const second = await signIn('HUSSEINI');
  await api.auth.setAccountActive(DB, admin, accounts.HUSSEINI.id, false);
  assert.equal((await call('workspace', 'GET', '/api/workspace', { cookie: second })).status, 401);
  await api.auth.setAccountActive(DB, admin, accounts.HUSSEINI.id, true);
  const third = await signIn('HUSSEINI');
  // Deactivating the employee record (Settings → Employees) also blocks the account.
  const ma = await signIn('MA001');
  const ws = (await call('workspace', 'GET', '/api/workspace', { cookie: ma })).data;
  const directory = JSON.parse(ws.records['vaps-directory-v1'] || 'null') || null;
  const base = directory || { departments: [], positions: [], employees: [] };
  assert.ok(!directory, 'no directory saved yet: the built-in directory is used');
  const { initialDirectory } = await import('data:text/javascript;base64,' + Buffer.from((await build({ entryPoints: ['app/employee-directory.ts'], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', define: { 'import.meta.env': '{}' } })).outputFiles[0].text).toString('base64'));
  const next = { ...initialDirectory(), ...(directory ? base : {}) };
  next.employees = next.employees.map((e) => e.id === 'HUSSEINI' ? { ...e, active: false } : e);
  const saved = await call('record', 'PUT', '/api/workspace/records/vaps-directory-v1', { cookie: ma, params: { key: 'vaps-directory-v1' }, json: { value: JSON.stringify(next), revision: 0 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.ok(!saved.data.value.includes('"password"'), 'passwords are never stored in the shared directory');
  assert.equal((await call('workspace', 'GET', '/api/workspace', { cookie: third })).data.reason, 'inactive');
  assert.equal((await call('login', 'POST', '/api/auth/login', { json: { username: accounts.HUSSEINI.username, password: accounts.HUSSEINI.password } })).status, 401);
  next.employees = next.employees.map((e) => e.id === 'HUSSEINI' ? { ...e, active: true } : e);
  assert.equal((await call('record', 'PUT', '/api/workspace/records/vaps-directory-v1', { cookie: ma, params: { key: 'vaps-directory-v1' }, json: { value: JSON.stringify(next), revision: 1 } })).status, 200);
  const removed = { ...next, employees: next.employees.filter((e) => e.id !== 'RANJITH') };
  assert.equal((await call('record', 'PUT', '/api/workspace/records/vaps-directory-v1', { cookie: ma, params: { key: 'vaps-directory-v1' }, json: { value: JSON.stringify(removed), revision: 2 } })).status, 400, 'employee IDs are never removed');
});

test('password change: the current password is verified and other sessions are signed out', async () => {
  const a = await signIn('MOHSIN'), b = await signIn('MOHSIN');
  assert.equal((await call('password', 'POST', '/api/auth/password', { cookie: a, json: { currentPassword: 'wrong current', newPassword: 'A brand new passphrase 1' } })).status, 400);
  assert.equal((await call('password', 'POST', '/api/auth/password', { cookie: a, json: { currentPassword: accounts.MOHSIN.password, newPassword: 'short' } })).status, 400);
  assert.equal((await call('password', 'POST', '/api/auth/password', { cookie: a, json: { currentPassword: accounts.MOHSIN.password, newPassword: 'A brand new passphrase 1' } })).status, 200);
  accounts.MOHSIN.password = 'A brand new passphrase 1';
  assert.equal((await call('workspace', 'GET', '/api/workspace', { cookie: a })).status, 200, 'the session that changed it stays signed in');
  assert.equal((await call('workspace', 'GET', '/api/workspace', { cookie: b })).data.reason, 'revoked');
});

test('no session: every internal API refuses access', async () => {
  const id = 'OM-X-26-003';
  for (const [route, method, path, opts] of [['workspace', 'GET', '/api/workspace', {}], ['job', 'PUT', '/api/jobs/' + id, { params: { id }, json: { job: {}, revision: 1 } }], ['operations', 'POST', `/api/jobs/${id}/operations`, { params: { id }, json: { commands: [{ type: 'start-job' }], revision: 1 } }],
    ['record', 'PUT', '/api/workspace/records/vaps-authorization-v1', { params: { key: 'vaps-authorization-v1' }, json: { value: '{}', revision: 0 } }], ['requests', 'GET', '/api/requests', {}], ['file', 'GET', '/api/files/x', { params: { id: crypto.randomUUID() } }],
    ['accounts', 'GET', '/api/admin/accounts', {}], ['sessions', 'GET', '/api/auth/sessions', {}], ['sessions', 'POST', '/api/auth/sessions', { json: { others: true } }], ['account', 'GET', '/api/admin/accounts/x', { params: { id: 'x' } }], ['account', 'POST', '/api/admin/accounts/x', { params: { id: 'x' }, json: { action: 'end-session' } }], ['summary', 'PUT', '/api/job-summary/' + crypto.randomUUID(), { params: { id: crypto.randomUUID() }, json: {}, headers: { Authorization: 'Bearer ' + 'a'.repeat(64) } }]])
    assert.equal((await call(route, method, path, opts)).status, 401, route);
  const forged = await call('workspace', 'GET', '/api/workspace', { cookie: '__Host-vaps_session=' + 'f'.repeat(64) });
  assert.equal(forged.status, 401);
});

test('reads: each employee receives only the jobs they may open; drafts and other teams’ jobs stay on the server', async () => {
  const ids = async (who) => (await call('workspace', 'GET', '/api/workspace', { cookie: await signIn(who) })).data.jobs.map((j) => j.job.id).sort();
  const yaqeen = await ids('YAQEEN');
  assert.ok(yaqeen.includes('OM-X-26-003') && !yaqeen.includes('OM-X-26-006') && !yaqeen.includes('OM-X-26-001'));
  assert.ok((await ids('ALI')).includes('OM-X-26-001') && !(await ids('ALI')).includes('OM-X-26-006'));
  assert.equal((await ids('WILFRED')).length, demoJobs.length, 'company overview');
  const ws = (await call('workspace', 'GET', '/api/workspace', { cookie: await signIn('YAQEEN') })).data;
  assert.deepEqual(ws.jobIndex, [], 'job numbers go to job creators only');
  assert.equal(ws.me.employeeId, 'YAQEEN');
});

test('spoofing: the acting employee is always the session, never a value in the request', async () => {
  const yaqeen = await signIn('YAQEEN');
  // An activity claiming to be someone else is recorded under the session's employee.
  const act = await call('activities', 'POST', '/api/activities', { cookie: yaqeen, json: { action: 'Probe', jobId: 'X', employeeId: 'MA001' } });
  assert.equal(act.data.employeeId, 'YAQEEN');
  // A job created "as" Salim by someone without the Create jobs permission.
  const fake = { ...demoJobs[0], id: 'OM-X-26-099', jobNumber: 'OM-X-26-099', globalSequence: 99, operations: undefined, workflowHistory: undefined, samples: [], events: [], createdById: 'SALIM', ownerId: 'SALIM', status: 'Draft' };
  assert.equal((await call('job', 'PUT', '/api/jobs/OM-X-26-099', { cookie: yaqeen, params: { id: fake.id }, json: { job: fake, revision: 0 } })).status, 403);
  // Salim may create jobs, but only under his own name.
  const salim = await signIn('SALIM');
  assert.equal((await call('job', 'PUT', '/api/jobs/OM-X-26-099', { cookie: salim, params: { id: fake.id }, json: { job: { ...fake, createdById: 'WILFRED', ownerId: 'WILFRED' }, revision: 0 } })).status, 403);
  const created = await call('job', 'PUT', '/api/jobs/OM-X-26-099', { cookie: salim, params: { id: fake.id }, json: { job: { ...fake, lastUpdatedById: 'MA001' }, revision: 0 } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.job.lastUpdatedById, 'SALIM', 'server stamps the update with the session employee');
  // Workflow state cannot be written directly; it changes only through commands run by the server.
  const job3 = (await call('workspace', 'GET', '/api/workspace', { cookie: salim })).data.jobs.find((j) => j.job.id === 'OM-X-26-003');
  const tampered = { ...job3.job, operations: { ...job3.job.operations, activities: job3.job.operations.activities.map((a) => ({ ...a, status: 'Completed' })) } };
  assert.equal((await call('job', 'PUT', '/api/jobs/OM-X-26-003', { cookie: salim, params: { id: 'OM-X-26-003' }, json: { job: tampered, revision: job3.revision } })).status, 400);
  // Recording a sample as prepared by someone else.
  const sample = { ...job3.job, samples: job3.job.samples.map((s, i) => i ? s : { ...s, dataCompletedBy: 'WILFRED' }) };
  assert.equal((await call('job', 'PUT', '/api/jobs/OM-X-26-003', { cookie: salim, params: { id: 'OM-X-26-003' }, json: { job: sample, revision: job3.revision } })).status, 403);
  // Audit events carry the authenticated account.
  const audited = await DB.prepare("SELECT account_id, actor_id FROM audit_log WHERE action = 'job.created' AND record_type = 'job' AND record_id = 'OM-X-26-099'").first();
  assert.deepEqual(audited, { account_id: accounts.SALIM.id, actor_id: 'SALIM' });
});

test('a completed Sampling Preparation cannot be saved back to In Progress (finding F1)', async () => {
  const salim = await signIn('SALIM');
  const all = (await call('workspace', 'GET', '/api/workspace', { cookie: salim })).data.jobs;
  const done = all.find((j) => !j.job.trash && j.job.stages?.some((s) => s.name === 'Sampling Preparation' && s.status === 'Completed'));
  assert.ok(done, 'a demo job with a completed preparation');
  const back = { ...done.job, stages: done.job.stages.map((s) => s.name === 'Sampling Preparation' ? { ...s, status: 'In Progress' } : s) };
  const refused = await call('job', 'PUT', '/api/jobs/' + done.job.id, { cookie: salim, params: { id: done.job.id }, json: { job: back, revision: done.revision } });
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /already completed and locked/);
  const after = (await call('workspace', 'GET', '/api/workspace', { cookie: salim })).data.jobs.find((j) => j.job.id === done.job.id);
  assert.equal(after.revision, done.revision, 'nothing was stored');
});

test('permissions: settings, accounts and Trash need their own permission', async () => {
  const nasser = await signIn('NASSER'), ma = await signIn('MA001');
  const policyPut = (cookie, revision = 0) => call('record', 'PUT', '/api/workspace/records/vaps-authorization-v1', { cookie, params: { key: 'vaps-authorization-v1' }, json: { value: JSON.stringify({ createJob: ['NASSER'] }), revision } });
  assert.equal((await policyPut(nasser)).status, 403, 'no Manage authorization');
  assert.equal((await call('accounts', 'GET', '/api/admin/accounts', { cookie: nasser })).status, 403);
  assert.equal((await call('accounts', 'GET', '/api/admin/accounts', { cookie: ma })).status, 200);
  assert.equal((await call('accounts', 'POST', '/api/admin/accounts', { cookie: nasser, json: { username: 'x.vaps', employeeId: 'RANJITH' } })).status, 403);
  const job6 = (await call('workspace', 'GET', '/api/workspace', { cookie: nasser })).data.jobs.find((j) => j.job.id === 'OM-X-26-006');
  assert.equal((await call('trash', 'POST', '/api/jobs/OM-X-26-006/trash', { cookie: nasser, params: { id: 'OM-X-26-006' }, json: { mode: 'trash', revision: job6.revision } })).status, 403);
  const record = await call('record', 'PUT', '/api/workspace/records/vaps-company-v1', { cookie: nasser, params: { key: 'vaps-company-v1' }, json: { value: JSON.stringify({ name: 'X', displayName: 'X', logo: '/x.png' }), revision: 0 } });
  assert.equal(record.status, 403);
});

test('Settings → Eligible for assignment: only MA001 saves it, the value is checked, and the server applies it to assignments', async () => {
  const key = 'vaps-assignment-eligibility-v1';
  const put = (cookie, value, revision) => call('record', 'PUT', '/api/workspace/records/' + key, { cookie, params: { key }, json: { value: JSON.stringify(value), revision } });
  const salim = await signIn('SALIM'), ma = await signIn('MA001');
  const refused = await put(salim, { overrides: { NASSER: false } }, 0);
  assert.equal(refused.status, 403); assert.match(refused.data.error, /Only the Administrator can change this list/);
  assert.equal((await put(ma, { overrides: { NOBODY: true } }, 0)).status, 400, 'unknown employee');
  const saved = await put(ma, { overrides: { NASSER: false } }, 0);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const records = (await call('workspace', 'GET', '/api/workspace', { cookie: salim })).data.records;
  assert.equal(records[key], JSON.stringify({ overrides: { NASSER: false } }), 'every employee reads the list');
  assert.equal((await put(ma, {}, 1)).status, 400, 'a value without overrides is refused');
  assert.equal((await put(ma, { overrides: {} }, 1)).status, 200, 'back to the default');
});

test('workflow: laboratory, QC and final approval follow the configured duties on the server', async () => {
  const get = async (who, id) => (await call('workspace', 'GET', '/api/workspace', { cookie: await signIn(who) })).data.jobs.find((j) => j.job.id === id);
  const run = async (who, id, commands) => { const j = await get(who, id); return call('operations', 'POST', `/api/jobs/${id}/operations`, { cookie: await signIn(who), params: { id }, json: { commands, revision: j ? j.revision : 1 } }); };
  const job3 = await get('WILFRED', 'OM-X-26-003');
  const awaitingQc = job3.job.operations.activities.find((a) => a.status === 'Awaiting QC');
  assert.ok(awaitingQc, 'demo job 3 has a workbook awaiting QC');
  const qc = { type: 'qc-review', id: awaitingQc.id, decision: 'approve', target: '', comments: '', reviewed: true };
  const byLead = await run('SHEREIQI', 'OM-X-26-003', [qc]);
  assert.equal(byLead.status, 403, 'only the QC reviewer approves QC');
  const byQc = await run('WILFRED', 'OM-X-26-003', [qc]);
  assert.equal(byQc.status, 200, JSON.stringify(byQc.data));
  assert.equal(byQc.data.job.operations.activities.find((a) => a.id === awaitingQc.id).status, 'Completed');
  // Scope release belongs to the scope selector; a laboratory engineer cannot release or re-scope a job.
  const scope = await run('NASSER', 'OM-X-26-006', [{ type: 'request-addition', title: 'Extra', reason: 'Probe', destination: 'PVT' }]);
  assert.equal(scope.status, 200, 'request additional work is open to employees on the job');
  const release = await run('NASSER', 'OM-X-26-006', [{ type: 'lab-scope', action: 'release', samples: [], conditions: {}, reason: 'x', phase: 1 }]);
  assert.equal(release.status, 403);
  // Someone with no access to the job is refused even though the laboratory permission alone would pass.
  const outsider = await run('YAQEEN', 'OM-X-26-006', [{ type: 'request-addition', title: 'Extra', reason: 'Probe', destination: 'Chemical' }]);
  assert.equal(outsider.status, 403);
  // Sampling: the coordinator dispatches; the driver cannot start the sampling job.
  const start = await run('ALI', 'OM-X-26-001', [{ type: 'start-job' }]);
  assert.equal(start.status, 403);
  // A stale revision is refused instead of overwriting newer work.
  const stale = await call('operations', 'POST', '/api/jobs/OM-X-26-003/operations', { cookie: await signIn('WILFRED'), params: { id: 'OM-X-26-003' }, json: { commands: [qc], revision: 1 } });
  assert.equal(stale.status, 409);
});

test('sampling data: the assigned engineer edits sampling records; job details stay with the coordinator', async () => {
  const mohsin = await signIn('MOHSIN');
  const j = (await call('workspace', 'GET', '/api/workspace', { cookie: mohsin })).data.jobs.find((x) => x.job.id === 'OM-X-26-001');
  const notes = { ...j.job, samples: j.job.samples.map((s, i) => i ? s : { ...s, remarks: 'Probe note' }) };
  const saved = await call('job', 'PUT', '/api/jobs/OM-X-26-001', { cookie: mohsin, params: { id: 'OM-X-26-001' }, json: { job: notes, revision: j.revision } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const details = { ...saved.data.job, dueDate: '2030-01-01' };
  assert.equal((await call('job', 'PUT', '/api/jobs/OM-X-26-001', { cookie: mohsin, params: { id: 'OM-X-26-001' }, json: { job: details, revision: saved.data.revision } })).status, 403);
  const husseini = await signIn('HUSSEINI');
  const backup = { ...saved.data.job, samples: saved.data.job.samples.map((s, i) => i ? s : { ...s, remarks: 'Backup edit' }) };
  assert.equal((await call('job', 'PUT', '/api/jobs/OM-X-26-001', { cookie: husseini, params: { id: 'OM-X-26-001' }, json: { job: backup, revision: saved.data.revision } })).status, 403, 'a backup without work access views only');
});

test('files: an upload stays with its uploader; laboratory test files follow the owner rules (workbooks out, results for the people on the test path)', async () => {
  const nasser = await signIn('NASSER');
  const form = new FormData(); form.set('file', new File(['a,b\n1,2'], 'DL.csv', { type: 'text/csv' }));
  const up = await call('files', 'POST', '/api/files', { cookie: nasser, body: form });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  assert.equal((await call('file', 'GET', '/api/files/' + up.data.id, { cookie: nasser, params: { id: up.data.id } })).status, 200, 'the uploader can check an unattached upload');
  assert.equal((await call('file', 'GET', '/api/files/' + up.data.id, { cookie: await signIn('YAQEEN'), params: { id: up.data.id } })).status, 403);
  // Job 3: one test keeps a workbook file uploaded before workbooks left the system; another is third-party work with its results file.
  const row = await DB.prepare("SELECT payload FROM jobs WHERE id = 'OM-X-26-003'").first();
  const job = JSON.parse(row.payload);
  const stamp = { version: 1, submittedBy: 'NASSER', submittedAt: now.toISOString(), status: 'Available', comments: '' };
  const legacy = { id: crypto.randomUUID(), name: 'Old DL.csv', size: 4, type: 'text/csv', ...stamp };
  const results = { id: crypto.randomUUID(), name: 'Intertek results.csv', size: 4, type: 'text/csv', ...stamp };
  const [first, second] = job.operations.activities.filter((a) => a.stream === 'PVT');
  first.files = [...first.files, { ...legacy, version: first.files.length + 1 }];
  second.external = { provider: 'Intertek', notes: '', expectedReturn: '' }; second.files = [...second.files, { ...results, version: second.files.length + 1 }];
  await DB.prepare("UPDATE jobs SET payload = ?, revision = revision + 1 WHERE id = 'OM-X-26-003'").bind(JSON.stringify(job)).run();
  for (const f of [legacy, results]) { await FILES.put(f.id, 'demo'); await DB.prepare('INSERT OR IGNORE INTO files (id, name, size, type, uploaded_by, uploaded_at) VALUES (?, ?, 4, ?, ?, ?)').bind(f.id, f.name, 'text/plain', 'NASSER', now.toISOString()).run(); }
  const get = async (who, f) => call('file', 'GET', '/api/files/' + f.id, { cookie: await signIn(who), params: { id: f.id } });
  const old = await get('SHEREIQI', legacy);
  assert.equal(old.status, 403); assert.match(old.data.error, /Workbooks are kept outside VAPS Central.*only the Administrator/);
  assert.equal((await get('MA001', legacy)).status, 200, 'MA001 keeps access to a workbook file from before');
  const lead = await get('SHEREIQI', results);
  assert.equal(lead.status, 200, 'the team lead reviews the results'); assert.equal(lead.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await get('WILFRED', results)).status, 200, 'QC reviews them too');
  assert.equal((await get('MA001', results)).status, 200);
  const other = await get('YAQEEN', results);
  assert.equal(other.status, 403, 'another test on this job is not enough (owner decision, 21 Dec)'); assert.match(other.data.error, /Third-party results open only for/);
  assert.equal((await get('SALIM', results)).status, 403, 'nor is coordinating the job');
  assert.equal((await get('HUSSEINI', results)).status, 403, 'not on this job');
});

test('send to sampling: the coordinator saves and dispatches in one server step; a no-op save changes nothing', async () => {
  const salim = await signIn('SALIM');
  const fresh = { ...demoJobs[0], id: 'OM-X-26-098', jobNumber: 'OM-X-26-098', globalSequence: 98, operations: undefined, workflowHistory: undefined, samples: [{ id: '1.01', sampler: 'PDS', bottle: 'PDS', bottleSerial: '', fieldData: {} }], events: [], samplingInstructions: 'Two bottom-hole samples', createdById: 'SALIM', ownerId: 'SALIM', status: 'Job Created' };
  const dispatch = { type: 'dispatch', engineer: 'MOHSIN', driver: 'ALI', team: [] };
  const sent = await call('job', 'PUT', '/api/jobs/OM-X-26-098', { cookie: salim, params: { id: fresh.id }, json: { job: fresh, revision: 0, commands: [dispatch] } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.ok(sent.data.job.operations.dispatchedAt); assert.equal(sent.data.job.operations.dispatchedBy, 'SALIM');
  const again = await call('job', 'PUT', '/api/jobs/OM-X-26-098', { cookie: salim, params: { id: fresh.id }, json: { job: { ...sent.data.job, workflowHistory: [] }, revision: sent.data.revision } });
  assert.deepEqual([again.status, again.data.revision], [200, sent.data.revision], 'nothing changed, nothing stored');
  // The driver cannot dispatch a job created by someone else.
  const other = { ...fresh, id: 'OM-X-26-097', jobNumber: 'OM-X-26-097', globalSequence: 97, createdById: 'ALI', ownerId: 'ALI' };
  assert.equal((await call('job', 'PUT', '/api/jobs/OM-X-26-097', { cookie: await signIn('ALI'), params: { id: other.id }, json: { job: other, revision: 0, commands: [dispatch] } })).status, 403);
});

test('email sign-in: authorized staff set an email; email and username both sign in; duplicates refused whatever the case', async () => {
  const ma = await signIn('MA001');
  const setEmail = (cookie, employeeId, email) => call('account', 'POST', '/api/admin/accounts/x', { cookie, params: { id: accounts[employeeId].id }, json: { action: 'set-email', email } });
  const set = await setEmail(ma, 'SALIM', '  Salim.AlMaqbali@VAPS.example ');
  assert.equal(set.status, 200, JSON.stringify(set.data)); assert.equal(set.data.email, 'salim.almaqbali@vaps.example');
  const listed = (await call('accounts', 'GET', '/api/admin/accounts', { cookie: ma })).data.accounts.find((a) => a.id === accounts.SALIM.id);
  assert.equal(listed.email, 'salim.almaqbali@vaps.example');
  // Email in any capitalisation, and the username, sign in to the same employee with the existing password.
  for (const name of ['SALIM.ALMAQBALI@vaps.example', 'salim.almaqbali@vaps.example', 'salim.vaps']) {
    const r = await call('login', 'POST', '/api/auth/login', { json: { username: name, password: accounts.SALIM.password } });
    assert.equal(r.status, 200, name);
    assert.equal((await call('session', 'GET', '/api/auth/session', { cookie: cookieOf(r.setCookie) })).data.employeeId, 'SALIM');
  }
  // Accounts without an email keep signing in with the username.
  assert.equal((await call('login', 'POST', '/api/auth/login', { json: { username: 'wilfred.vaps', password: accounts.WILFRED.password } })).status, 200);
  // The same address for another account is refused, whatever the capitalisation, also at account creation.
  const dup = await setEmail(ma, 'WILFRED', 'SALIM.almaqbali@Vaps.Example');
  assert.equal(dup.status, 409); assert.match(dup.data.error, /already used/);
  const created = await call('accounts', 'POST', '/api/admin/accounts', { cookie: ma, json: { username: 'ranjith.vaps', employeeId: 'RANJITH', email: 'Salim.Almaqbali@vaps.example' } });
  assert.equal(created.status, 409);
  assert.equal((await setEmail(ma, 'WILFRED', 'not-an-email')).status, 400);
  // Only Manage authorization holders change emails.
  assert.equal((await setEmail(await signIn('NASSER'), 'NASSER', 'nasser@vaps.example')).status, 403);
  // A wrong password by email fails with the same message as by username.
  const wrongEmail = await call('login', 'POST', '/api/auth/login', { json: { username: 'salim.almaqbali@vaps.example', password: 'not the password' } });
  const unknownEmail = await call('login', 'POST', '/api/auth/login', { json: { username: 'nobody@vaps.example', password: 'not the password' } });
  assert.deepEqual([wrongEmail.status, unknownEmail.status], [401, 401]); assert.equal(wrongEmail.data.error, unknownEmail.data.error);
  // Removing the email: the email no longer signs in, the username still does.
  assert.equal((await setEmail(ma, 'SALIM', '')).data.email, null);
  assert.equal((await call('login', 'POST', '/api/auth/login', { json: { username: 'salim.almaqbali@vaps.example', password: accounts.SALIM.password } })).status, 401);
  assert.equal((await call('login', 'POST', '/api/auth/login', { json: { username: 'salim.vaps', password: accounts.SALIM.password } })).status, 200);
  const audited = await DB.prepare("SELECT detail FROM audit_log WHERE action = 'account.email_changed' AND record_id = ? ORDER BY id").bind(accounts.SALIM.id).all();
  assert.deepEqual(audited.results.map((r) => JSON.parse(r.detail)), [{ before: null, after: 'salim.almaqbali@vaps.example' }, { before: 'salim.almaqbali@vaps.example', after: null }]);
});

test('email sign-in: the username and the email share one failed-attempt limit', async () => {
  const ma = await signIn('MA001');
  await call('account', 'POST', '/api/admin/accounts/x', { cookie: ma, params: { id: accounts.YAQEEN.id }, json: { action: 'set-email', email: 'yaqeen@vaps.example' } });
  for (const [i, name] of ['yaqeen.vaps', 'yaqeen@vaps.example', 'yaqeen.vaps', 'YAQEEN@vaps.example', 'yaqeen.vaps'].entries())
    assert.equal((await call('login', 'POST', '/api/auth/login', { json: { username: name, password: 'guess ' + i } })).status, 401);
  for (const name of ['yaqeen.vaps', 'yaqeen@vaps.example'])
    assert.equal((await call('login', 'POST', '/api/auth/login', { json: { username: name, password: accounts.YAQEEN.password } })).status, 429, name);
  const reset = await api.auth.resetAccountPassword(DB, admin, accounts.YAQEEN.id);
  assert.equal((await call('login', 'POST', '/api/auth/login', { json: { username: 'yaqeen@vaps.example', password: reset.temporaryPassword } })).status, 200, 'an administrator reset clears the pause');
});

test('reopen and Correction/Revision are checked on the server: only the stream lead reopens, only the Correction Approval holder or MA001 opens or closes a correction', async () => {
  const get = async (who, id) => (await call('workspace', 'GET', '/api/workspace', { cookie: await signIn(who) })).data.jobs.find((j) => j.job.id === id);
  const run = async (who, id, commands) => { const j = await get('MA001', id); return call('operations', 'POST', `/api/jobs/${id}/operations`, { cookie: await signIn(who), params: { id }, json: { commands, revision: j.revision } }); };
  const job3 = await get('MA001', 'OM-X-26-003');
  const done = job3.job.operations.activities.find((a) => a.stream === 'PVT' && a.status === 'Completed' && !a.external);
  assert.ok(done, 'demo job 3 has a completed PVT test');
  const reopen = { type: 'test-reopen', id: done.id, reason: 'Recheck the readings against the logbook.' };
  const byEngineer = await run('NASSER', 'OM-X-26-003', [reopen]);
  assert.equal(byEngineer.status, 403, 'only the PVT Team Lead reopens a PVT test');
  const open = { type: 'correction-open', reason: 'Client query on the report.', changes: 'Revise the report.', testIds: [] };
  const bySalim = await run('SALIM', 'OM-X-26-003', [open]);
  assert.equal(bySalim.status, 403); assert.match(bySalim.data.error, /Only the Correction Approval holder or the Administrator \(MA001\) opens a Correction\/Revision/);
  const early = await run('MA001', 'OM-X-26-003', [open]);
  assert.equal(early.status, 403); assert.match(early.data.error, /completed job or after the final report is issued/);
  assert.equal((await run('SALIM', 'OM-X-26-003', [{ type: 'correction-close', id: 'COR-1', outcome: 'Done' }])).status, 403);
  const byLead = await run('SHEREIQI', 'OM-X-26-003', [reopen]);
  assert.equal(byLead.status, 200, byLead.data?.error);
  const after = (await get('SHEREIQI', 'OM-X-26-003')).job.operations.activities.find((a) => a.id === done.id);
  assert.equal(after.status, 'Changes Requested'); assert.equal(after.files.at(-1).reopenedBy, 'SHEREIQI');
});

test.after(async () => { await mf.dispose(); });
