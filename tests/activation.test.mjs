// Account activation: existing accounts whose trial password was cancelled receive a one-time link and choose their own
// password, through the real route handlers against a local D1 (Miniflare). Microsoft identity and Graph are an in-memory
// stand-in: nothing is sent, every address is an example address.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startSitesApi } from './fixtures/sites-api.mjs';

const graph = { sent: [], mode: 'ok', hold: null };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 't', expires_in: 3600 });
  if (url.hostname !== 'graph.microsoft.com') return realFetch(input, init);
  if (graph.mode === 'refuse') return Response.json({ error: {} }, { status: 400 });
  const m = JSON.parse(init.body).message;
  graph.sent.push({ to: m.toRecipients[0].emailAddress.address, subject: m.subject, html: m.body.content });
  return graph.mode === 'unsure' ? Response.json({ error: {} }, { status: 504 }) : new Response(null, { status: 202 });
};
const { mf, DB, api, call } = await startSitesApi({
  login: 'app/api/auth/login/route.ts', password: 'app/api/auth/password/route.ts', link: 'app/api/auth/invitation/route.ts', code: 'app/api/auth/password-code/route.ts', session: 'app/api/auth/session/route.ts',
  invite: 'app/api/admin/invitations/route.ts', activate: 'app/api/admin/activations/route.ts', accounts: 'app/api/admin/accounts/route.ts', account: 'app/api/admin/accounts/[id]/route.ts', job: 'app/api/jobs/[id]/route.ts',
}, ['export * as auth from "./server/auth.ts";', 'export * as status from "./app/invitation-status.ts";', 'export { settleBackground } from "./server/background.ts";', 'export { defaultFieldData } from "./app/sample-defaults.ts";', 'export { cylinderCatalog } from "./app/cylinder-catalog.ts";'].join('\n'), {
  MAIL_PROVIDER: 'graph', GRAPH_TENANT_ID: '00000000-0000-0000-0000-0000000000cc', GRAPH_CLIENT_ID: '00000000-0000-0000-0000-0000000000dd', GRAPH_CLIENT_SECRET: 'sample-client-secret-for-tests',
  MAIL_SENDER: 'bsg@visionaps.com', APP_ORIGIN: 'https://vaps.example,https://old.example', MAIL_ALLOWED_RECIPIENTS: '*',
});
const env = globalThis.__vapsTestEnv;
const emailOf = (id) => id.toLowerCase() + '@vaps.example.test', PASS = 'A trial passphrase of the test', OWN = 'My own chosen passphrase';
const cookieOf = (r) => r.setCookie.split(';')[0];
const login = (username, password) => call('login', 'POST', '/', { json: { username, password } });
const DAY = 86_400_000, ago = (days) => new Date(Date.now() - days * DAY).toISOString();

// MA001, then accounts as the trial left them: a password of the trial, sign-ins with it, then the password cancelled.
const boss = { accountId: 'bootstrap', employeeId: 'MA001' };
async function account(employeeId, password) {
  const made = await api.auth.createAccount(DB, boss, { username: employeeId.toLowerCase(), employeeId, ...(employeeId === 'MA001' ? {} : { email: emailOf(employeeId) }) }, () => true);
  const first = await login(made.username, made.temporaryPassword);
  assert.equal((await call('password', 'POST', '/', { cookie: cookieOf(first), json: { currentPassword: made.temporaryPassword, newPassword: password } })).status, 200);
  return made.id;
}
const ids = { MA001: await account('MA001', 'Administrator test passphrase') };
const TRIAL = ['SALIM', 'BAHRI', 'NASSER', 'WILFRED', 'MOHSIN', 'HUSSEINI', 'AHAD', 'ALI', 'RANJITH'];
for (const id of TRIAL) {
  ids[id] = await account(id, PASS);
  await DB.prepare("UPDATE accounts SET password_hash = '!cancelled', password_changed_at = ?, last_sign_in_at = ?, activated_at = ?, password_cancelled_at = ? WHERE id = ?").bind(ago(20), ago(20), ago(21), ago(4), ids[id]).run();
  await DB.prepare("UPDATE sessions SET created_at = ? WHERE account_id = ?").bind(ago(20), ids[id]).run();
}
await DB.prepare("UPDATE accounts SET active = 0, email = NULL WHERE id = ?").bind(ids.ALI).run();
ids.YAQEEN = await account('YAQEEN', OWN);
const ma = cookieOf(await login('MA001', 'Administrator test passphrase'));
const send = (id, extra = {}, cookie = ma) => call('activate', 'POST', '/', { cookie, json: { employeeId: id, email: emailOf(id), ...extra } });
const to = (id) => graph.sent.filter((m) => m.to === emailOf(id));
const tokenOf = (id) => /#invite=([a-f0-9]{64})/.exec(to(id).at(-1).html)[1];
const accept = (token, password = OWN) => call('link', 'POST', '/', { json: { action: 'accept', token, password } });
const listed = async (id) => (await call('accounts', 'GET', '/', { cookie: ma })).data.accounts.find((a) => a.employeeId === id);
async function stateOf(id) {
  const account = await listed(id), last = (await call('invite', 'GET', '/', { cookie: ma })).data.results.find((r) => r.employeeId === id);
  return api.status.activationState({ employeeActive: true, email: account.email || '', account, last });
}

test('activation: one personal link; the account changes only when it is used; identity is kept; the link works once', async () => {
  assert.equal(await stateOf('SALIM'), 'not-sent');
  const trial = await listed('SALIM');
  assert.deepEqual([trial.passwordCancelled, trial.firstSignInAt, trial.lastSignInAt], [true, null, null], 'sign-ins of the trial are not shown as the employee\'s own');
  const before = await DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(ids.SALIM).first();
  const sent = await send('SALIM', { group: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.data)); assert.equal(sent.data.testLink, undefined);
  const mail = to('SALIM')[0], token = tokenOf('SALIM');
  assert.equal(to('SALIM').length, 1); assert.match(mail.subject, /^Workflow VAPS: activate your account$/); assert.match(mail.html, /https:\/\/vaps\.example\/#invite=/, 'the first APP_ORIGIN address');
  assert.equal(Math.round((Date.parse(sent.data.expiresAt) - Date.now()) / 3_600_000), 72);
  const waiting = await DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(ids.SALIM).first();
  assert.deepEqual({ ...waiting, invited_at: 0, updated_at: 0 }, { ...before, invited_at: 0, updated_at: 0 }, 'sending changes nothing about sign-in');
  assert.equal(await stateOf('SALIM'), 'waiting');
  // The link itself is stored nowhere.
  for (const t of ['audit_log', 'mail_outbox', 'invitations', 'accounts']) assert.ok(!JSON.stringify((await DB.prepare(`SELECT * FROM ${t}`).all()).results).includes(token), t);
  const check = await call('link', 'POST', '/', { json: { action: 'check', token } });
  assert.deepEqual([check.data.employeeId, check.data.email, check.data.existing], ['SALIM', emailOf('SALIM'), true]);
  assert.equal((await accept(token, 'short')).status, 400);
  await DB.prepare("INSERT INTO auth_throttle (key, failures, window_started_at, locked_until) VALUES (?, 5, ?, ?)").bind('account:' + ids.SALIM, new Date().toISOString(), new Date(Date.now() + 900_000).toISOString()).run();
  const done = await accept(token);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal((await call('session', 'GET', '/', { cookie: cookieOf(done) })).data.employeeId, 'SALIM');
  assert.equal((await login('SALIM', OWN)).status, 200, 'an earlier lock-out is cleared');
  const after = await DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(ids.SALIM).first();
  for (const k of ['id', 'username', 'employee_id', 'email', 'activated_at', 'created_at', 'active']) assert.equal(after[k], before[k], k);
  const now = await listed('SALIM');
  assert.equal(await stateOf('SALIM'), 'activated'); assert.ok(now.firstSignInAt && now.lastSignInAt >= now.firstSignInAt);
  assert.equal((await accept(token)).status, 410); assert.equal((await send('SALIM')).status, 409, 'an employee with their own password is never sent a link');
});

test('activation: refused for MA001, a real password, a deactivated account, a changed address and anyone but MA001', async () => {
  const n = graph.sent.length;
  assert.equal((await send('MA001')).status, 400);
  assert.equal((await send('YAQEEN')).status, 409); assert.equal(await stateOf('YAQEEN'), 'activated');
  assert.equal((await send('ALI')).status, 409); assert.equal(await stateOf('ALI'), 'postponed');
  assert.equal((await send('BAHRI', { email: 'someone.else@vaps.example.test' })).status, 409);
  assert.equal((await send('BAHRI', {}, cookieOf(await login('YAQEEN', OWN)))).status, 403);
  assert.equal((await call('invite', 'POST', '/', { cookie: ma, json: { employeeId: 'BAHRI', email: emailOf('BAHRI') } })).status, 409, 'an existing account is never invited as new');
  assert.equal(graph.sent.length, n);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM invitations WHERE used_at IS NULL AND revoked_at IS NULL').first()).n, 0);
});

test('activation: a group never sends twice, even at the same moment; a deliberate resend replaces the link', async () => {
  const both = await Promise.all([send('NASSER', { group: true }), send('NASSER', { group: true })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]); assert.equal(to('NASSER').length, 1);
  assert.equal((await send('NASSER', { group: true })).status, 409);
  const old = tokenOf('NASSER');
  assert.equal((await send('NASSER')).status, 200); assert.equal(to('NASSER').length, 2);
  assert.equal((await accept(old)).status, 410, 'the earlier link stopped working');
  // Sent twice at once: one password is set.
  const token = tokenOf('NASSER'), twice = await Promise.all([accept(token, OWN + ' 1'), accept(token, OWN + ' 2')]);
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 410]);
  assert.equal((await login('NASSER', OWN + (twice[0].status === 200 ? ' 1' : ' 2'))).status, 200);
});

test('activation: a password chosen with an emailed code ends the open link, before or after the page was opened', async () => {
  assert.equal((await send('WILFRED')).status, 200);
  const token = tokenOf('WILFRED');
  assert.equal((await call('link', 'POST', '/', { json: { action: 'check', token } })).status, 200);
  assert.equal((await call('code', 'POST', '/', { json: { action: 'request', identifier: 'WILFRED' } })).status, 202);
  const issued = await api.auth.requestPasswordCode(DB, { identifier: 'WILFRED', address: 'test' }, async () => true, { mode: 'graph', allowed: () => true });
  const config = { sessionMaxHours: 12, sessionIdleMinutes: 120 };
  await api.auth.resetPasswordWithCode(DB, config, { identifier: 'WILFRED', code: issued.code, password: 'Chosen with the emailed code', address: 'test' }, async () => true);
  assert.equal((await accept(token, 'Would replace the real one')).status, 410);
  assert.equal((await login('WILFRED', 'Chosen with the emailed code')).status, 200);
  assert.equal(await stateOf('WILFRED'), 'activated');
  // The same race inside one request: the code wins after the link was read, so the link must not start a session.
  assert.equal((await send('HUSSEINI')).status, 200);
  const racing = new Proxy(DB, { get: (db, k) => k !== 'batch' ? (typeof db[k] === 'function' ? db[k].bind(db) : db[k]) : async (list) => { await db.prepare("UPDATE accounts SET password_hash = '!theirs', password_changed_at = ? WHERE id = ?").bind(new Date().toISOString(), ids.HUSSEINI).run(); return db.batch(list); } });
  await assert.rejects(api.auth.acceptInvitation(racing, config, { token: tokenOf('HUSSEINI'), password: OWN }, async () => true), /not valid any more/);
  assert.equal((await DB.prepare('SELECT password_hash FROM accounts WHERE id = ?').bind(ids.HUSSEINI).first()).password_hash, '!theirs');
});

test('activation: changing the address, an administrator reset, deactivation or 72 hours ends the link', async () => {
  const act = (id, json) => call('account', 'POST', '/', { cookie: ma, params: { id: ids[id] }, json });
  assert.equal((await send('MOHSIN')).status, 200); let token = tokenOf('MOHSIN');
  assert.equal((await act('MOHSIN', { action: 'set-email', email: 'mohsin.new@vaps.example.test' })).status, 200);
  assert.equal((await accept(token)).status, 410);
  assert.equal((await send('MOHSIN')).status, 409, 'the page still shows the old address'); assert.equal((await listed('MOHSIN')).email, 'mohsin.new@vaps.example.test');
  await act('MOHSIN', { action: 'set-email', email: emailOf('MOHSIN') });
  assert.equal(await stateOf('MOHSIN'), 'expired');
  for (const action of ['reset-password', 'deactivate']) {
    assert.equal((await send('MOHSIN')).status, 200, action); token = tokenOf('MOHSIN');
    assert.equal((await act('MOHSIN', { action })).status, 200, action); assert.equal((await accept(token)).status, 410, action);
  }
  assert.equal((await act('MOHSIN', { action: 'reactivate' })).status, 200);
  assert.equal((await send('MOHSIN', { group: true })).status, 200); token = tokenOf('MOHSIN');
  await DB.prepare('UPDATE invitations SET expires_at = ? WHERE account_id = ? AND revoked_at IS NULL').bind(ago(1), ids.MOHSIN).run();
  assert.equal((await accept(token)).status, 410); assert.equal(await stateOf('MOHSIN'), 'expired');
  assert.equal((await send('MOHSIN', { group: true })).status, 200, 'an expired link can go again in a group');
});

test('activation: failed, blocked and unknown results are recorded; only definite failures go again in a group', async () => {
  graph.mode = 'refuse'; assert.equal((await send('AHAD', { group: true })).status, 502); graph.mode = 'ok';
  assert.equal(await stateOf('AHAD'), 'failed'); assert.equal(to('AHAD').length, 0);
  env.MAIL_ALLOWED_RECIPIENTS = 'other@vaps.example.test'; assert.equal((await send('AHAD', { group: true })).status, 403); env.MAIL_ALLOWED_RECIPIENTS = '*';
  assert.equal(await stateOf('AHAD'), 'blocked');
  graph.mode = 'unsure'; assert.equal((await send('AHAD', { group: true })).status, 502); graph.mode = 'ok';
  assert.equal(await stateOf('AHAD'), 'unconfirmed'); assert.equal((await accept(tokenOf('AHAD'))).status, 410);
  assert.equal((await send('AHAD', { group: true })).status, 409); assert.equal(to('AHAD').length, 1);
  assert.equal((await send('AHAD')).status, 200); assert.equal(await stateOf('AHAD'), 'waiting');
  const log = (await DB.prepare("SELECT event, text_body, html_body FROM mail_outbox WHERE employee_id = 'AHAD'").all()).results;
  assert.ok(log.length === 4 && log.every((r) => r.event === 'activation' && !r.text_body && !r.html_body));
});

test('a driver whose sign-in is off can still be assigned the transport, and stays outside activation', async () => {
  assert.equal((await login('ALI', PASS)).status, 401);
  const coordinator = cookieOf(await login('SALIM', OWN));
  const at = new Date().toISOString(), day = at.slice(0, 10);
  const cyl = api.cylinderCatalog.find((b) => b.type === 'PDS');
  const sample = { id: '1.01', sampler: '', bottle: cyl.type, samplerSerial: '', bottleSerial: cyl.serial, bottleCapacity: cyl.capacity, calibrationStatus: 'Passed', pressureTestStatus: 'Passed', equipmentCondition: 'Good', preparedBy: 'SALIM', preparedAt: at, preparationRemarks: '', fieldData: { ...api.defaultFieldData(), sampleNature: 'WHS' }, dataComplete: false, dataCompletedBy: '', dataCompletedAt: '', pressure: '', temperature: '', depth: '', notes: '' };
  const id = 'OM-P-26-101';
  const job = { id, globalSequence: 101, jobNumber: id, clientCode: 'P', clientName: 'PDO', countryCode: 'OM', dateReceived: day, description: 'Onboarding test job (test data).', samplingInstructions: 'Test instructions.', samplingSource: 'Wellhead Sampling', well: 'TEST-WH-1', requiredTests: ['Black Oil — DL', 'Others — Water Analysis'], assignedEngineerId: 'MOHSIN', samplingTeamIds: ['HUSSEINI'], assignedDriverId: 'ALI', samples: [sample], stages: [], events: [], status: 'Job Created', currentStage: 'Sampling Preparation', nextAction: 'Start', ownerId: 'SALIM', responsibleId: 'MOHSIN', jobResponsibleId: 'SALIM', createdById: 'SALIM', createdAt: at, lastUpdatedById: 'SALIM', lastUpdatedAt: at, dueDate: day };
  // Staff notifications on, as on the live site: the assignment is saved, others are told, the driver without an email is not.
  env.NOTIFY_STAFF = 'assignment,review,returned'; const n = graph.sent.length;
  const r = await call('job', 'PUT', '/', { cookie: coordinator, params: { id }, json: { job, revision: 0, commands: [{ type: 'dispatch', engineer: 'MOHSIN', driver: 'ALI', team: ['HUSSEINI'] }] } });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.job.assignedDriverId, 'ALI');
  await api.settleBackground(); env.NOTIFY_STAFF = '';
  assert.ok(graph.sent.length > n, 'the engineer is notified'); assert.equal(to('ALI').length, 0);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE employee_id = 'ALI' AND status = 'sent'").first()).n, 0);
  assert.equal((await DB.prepare('SELECT active FROM accounts WHERE id = ?').bind(ids.ALI).first()).active, 0); assert.equal(await stateOf('ALI'), 'postponed');
});

test('activation: an inactive employee record shows as deactivated, not as postponed', () => {
  const account = { active: true, activatedAt: 'x', passwordCancelled: true, invitedAt: null, invitationExpiresAt: null };
  assert.equal(api.status.activationState({ employeeActive: false, email: 'a@b.test', account }), 'deactivated');
});

test.after(async () => { globalThis.fetch = realFetch; await mf.dispose(); });
