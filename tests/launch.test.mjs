// The launch: every account goes back to pending, then the Worker's Cron Trigger sends the welcome message and each
// activation link with nobody signed in. Runs the SQL of scripts/launch/launch.mjs and server/launch.ts against a local
// D1 (Miniflare). Microsoft is an in-memory stand-in: nothing is sent, every address is an example address.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startSitesApi } from './fixtures/sites-api.mjs';
import { accountsSql, administratorReadySql, resetSql, sendSql } from '../scripts/launch/launch.mjs';

const graph = { sent: [], answer: () => 202 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 't', expires_in: 3600 });
  if (url.hostname !== 'graph.microsoft.com') return realFetch(input, init);
  const m = JSON.parse(init.body).message, mail = { to: m.toRecipients.map((r) => r.emailAddress.address).join(), subject: m.subject, html: m.body.content };
  const status = graph.answer(mail);
  if (status === 202) graph.sent.push(mail);
  return new Response(status === 202 ? null : '{}', { status });
};
const ENV = { MAIL_PROVIDER: 'graph', GRAPH_TENANT_ID: '00000000-0000-0000-0000-0000000000cc', GRAPH_CLIENT_ID: '00000000-0000-0000-0000-0000000000dd', GRAPH_CLIENT_SECRET: 'sample-client-secret-for-tests', MAIL_SENDER: 'bsg@visionaps.com', APP_ORIGIN: 'https://vaps.example', MAIL_ALLOWED_RECIPIENTS: '*' };
const { mf, DB, api, call } = await startSitesApi({ login: 'app/api/auth/login/route.ts', password: 'app/api/auth/password/route.ts', link: 'app/api/auth/invitation/route.ts', session: 'app/api/auth/session/route.ts', mail: 'app/api/admin/mail/route.ts', accounts: 'app/api/admin/accounts/route.ts', invite: 'app/api/admin/invitations/route.ts' },
  'export * as auth from "./server/auth.ts"; export { sendLaunchEmails, APPROVAL_HOURS } from "./server/launch.ts"; export * as status from "./app/invitation-status.ts";', ENV);
const env = { DB, ...ENV };
const emailOf = (id) => id.toLowerCase() + '@vaps.example.test', PASS = 'A passphrase before the launch', OWN = 'My passphrase after the launch';
const cookieOf = (r) => r.setCookie.split(';')[0], boss = { accountId: 'bootstrap', employeeId: 'MA001' };
const login = (username, password) => call('login', 'POST', '/', { json: { username, password } });
const run = (list) => DB.batch(list.map((s) => DB.prepare(s)));
const all = async (sql) => (await DB.prepare(sql).all()).results;
const to = (id) => graph.sent.filter((m) => m.to === emailOf(id));
const IDS = ['MA001', 'SALIM', 'BAHRI', 'NASSER'], cookies = {}, ids = {};
for (const id of [...IDS, 'ALI']) {
  const made = await api.auth.createAccount(DB, boss, { username: id.toLowerCase(), employeeId: id, email: emailOf(id) }, () => true);
  await call('password', 'POST', '/', { cookie: cookieOf(await login(id, made.temporaryPassword)), json: { currentPassword: made.temporaryPassword, newPassword: PASS } });
  ids[id] = made.id; cookies[id] = cookieOf(await login(id, PASS));
}
// A driver as they are today: no email, sign-in off.
await DB.prepare("UPDATE accounts SET active = 0, email = NULL WHERE employee_id = 'ALI'").run();

test('reset: refused until the Administrator signed in with the present email address', async () => {
  assert.equal((await all(administratorReadySql)).length, 1);
  await new Promise((r) => setTimeout(r, 5));
  await api.auth.setAccountEmail(DB, boss, ids.MA001, 'someone.new@vaps.example.test');
  assert.equal((await all(administratorReadySql)).length, 0);
  await api.auth.setAccountEmail(DB, boss, ids.MA001, emailOf('MA001'));
  await new Promise((r) => setTimeout(r, 5));
  cookies.MA001 = cookieOf(await login('MA001', PASS));
  assert.equal((await all(administratorReadySql)).length, 1);
});

test('reset: passwords, links, codes and sessions end; the account itself and the deactivated one stay as they are', async () => {
  const before = await all('SELECT * FROM accounts ORDER BY employee_id');
  await DB.prepare("INSERT INTO password_reset_codes (account_id, code_hash, expires_at, attempts, created_at) VALUES (?, 'x', '2099-01-01', 0, '2026-01-01')").bind(ids.SALIM).run();
  await run(resetSql(new Date().toISOString()));
  for (const id of IDS) {
    assert.equal((await login(id, PASS)).status, 401, id); assert.equal((await login(id, '!cancelled')).status, 401);
    assert.equal((await call('session', 'GET', '/', { cookie: cookies[id] })).status, 401, id);
  }
  assert.equal((await all('SELECT * FROM password_reset_codes')).length, 0);
  const after = await all('SELECT * FROM accounts ORDER BY employee_id');
  for (const [i, a] of after.entries()) for (const k of ['id', 'username', 'employee_id', 'email', 'active', 'activated_at', 'created_at']) assert.equal(a[k], before[i][k], k);
  assert.deepEqual(after.find((a) => a.employee_id === 'ALI'), before.find((a) => a.employee_id === 'ALI'));
  const list = await all(accountsSql);
  assert.deepEqual(list.map((a) => [a.employee_id, a.launch, a.pending, a.sessions]), [['ALI', 0, 0, 0], ['BAHRI', 1, 1, 0], ['MA001', 1, 1, 0], ['NASSER', 1, 1, 0], ['SALIM', 1, 1, 0]]);
});

test('send: nothing without an approval; then every welcome first, one personal link each, the Administrator included', async () => {
  await api.sendLaunchEmails(env); assert.equal(graph.sent.length, 0);
  await run(sendSql(new Date().toISOString()));
  // Two runs at the same moment never send twice.
  await Promise.all([api.sendLaunchEmails(env), api.sendLaunchEmails(env)]);
  await api.sendLaunchEmails(env);
  assert.equal(graph.sent.length, 8);
  for (const id of IDS) {
    const [welcome, link] = to(id);
    assert.equal(welcome.subject, 'Welcome to VAPS Central – Workflow Launch'); assert.doesNotMatch(welcome.html, /href|#invite/); assert.match(welcome.html, /VAPS Management/);
    assert.match(link.html, /https:\/\/vaps\.example\/#invite=[a-f0-9]{64}/); assert.doesNotMatch(link.html, /Cloudflare/);
  }
  assert.equal(to('ALI').length, 0);
  const token = /#invite=([a-f0-9]{64})/.exec(to('MA001')[1].html)[1];
  for (const t of ['audit_log', 'mail_outbox', 'invitations']) assert.ok(!JSON.stringify(await all(`SELECT * FROM ${t}`)).includes(token), t);
  const done = await call('link', 'POST', '/', { json: { action: 'accept', token, password: OWN } });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const log = await call('mail', 'GET', '/', { cookie: cookieOf(done) });
  assert.equal(log.status, 200, 'the new Administrator manages the system');
  assert.equal(log.data.messages.filter((m) => m.status === 'sent').length, 8); assert.ok(!log.data.messages.some((m) => m.event === 'link-request'));
  const account = (await call('accounts', 'GET', '/', { cookie: cookieOf(done) })).data.accounts.find((a) => a.employeeId === 'SALIM'), last = (await call('invite', 'GET', '/', { cookie: cookieOf(done) })).data.results.find((r) => r.employeeId === 'SALIM');
  assert.equal(api.status.activationState({ employeeActive: true, email: account.email, account, last }), 'waiting');
});

test('send again: no second welcome, no link for a working link or for someone who already activated', async () => {
  const n = graph.sent.length;
  await run(sendSql(new Date(Date.now() + 1).toISOString())); await api.sendLaunchEmails(env);
  assert.equal(graph.sent.length, n);
});

test('send: an old approval, a changed address and a refused email send nothing and say why; an unknown outcome is not repeated', async () => {
  const again = async (at = new Date().toISOString()) => { await run(resetSql(at)); await DB.prepare("DELETE FROM mail_outbox").run(); await run(sendSql(at)); graph.sent.length = 0; };
  const states = async () => Object.fromEntries((await all("SELECT employee_id || ' ' || event AS k, status || ' ' || coalesce(last_error, '') AS v FROM mail_outbox WHERE audience = 'launch'")).map((r) => [r.k, r.v]));
  await again(); await api.sendLaunchEmails(env, new Date(Date.now() + (api.APPROVAL_HOURS + 1) * 3_600_000));
  assert.equal(graph.sent.length, 0); assert.match((await states())['SALIM link-request'], /^skipped The approval is too old/);
  await again(); await DB.prepare("UPDATE accounts SET email = 'other@vaps.example.test' WHERE employee_id = 'SALIM'").run();
  graph.answer = (m) => m.to === emailOf('BAHRI') ? 400 : m.to === emailOf('NASSER') ? 504 : 202;
  await api.sendLaunchEmails(env); await api.sendLaunchEmails(env);
  const s = await states();
  assert.deepEqual([...new Set(graph.sent.map((m) => m.to))], [emailOf('MA001')], 'one failure does not stop the others');
  assert.match(s['SALIM welcome'], /^skipped .*address/); assert.match(s['BAHRI welcome'], /^failed/); assert.match(s['NASSER welcome'], /^uncertain/);
  assert.match(s['BAHRI link-request'], /^skipped/);
  const open = await all("SELECT a.employee_id AS e FROM invitations i JOIN accounts a ON a.id = i.account_id WHERE i.used_at IS NULL AND i.revoked_at IS NULL");
  assert.deepEqual(open.map((r) => r.e), ['MA001'], 'a link whose email was not certainly sent does not work');
  graph.answer = () => 202;
});

test.after(async () => { globalThis.fetch = realFetch; await mf.dispose(); });
