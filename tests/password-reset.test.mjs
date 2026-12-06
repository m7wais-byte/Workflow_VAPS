// Self-service password reset with a 6-digit code by email ("Forgot your password or setting it up for the first
// time?"), through the real Sites API route handlers against a local D1 (Miniflare). Mail runs in test mode (captured in
// memory) or through a stand-in for the Resend HTTP API: nothing is sent. All addresses are example.test addresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startSitesApi } from './fixtures/sites-api.mjs';

/* ---------- In-memory stand-in for the Resend API (a non-test provider: no code is ever returned on screen) ---------- */
const resend = { sent: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== 'api.resend.com') return realFetch(input, init);
  const body = JSON.parse(init.body);
  resend.sent.push({ to: body.to[0], subject: body.subject, text: body.text, html: body.html });
  return new Response(JSON.stringify({ id: 'sample-message' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const { mf, DB, api } = await startSitesApi({
  login: 'app/api/auth/login/route.ts', session: 'app/api/auth/session/route.ts',
  code: 'app/api/auth/password-code/route.ts', reset: 'app/api/auth/password-reset/route.ts',
}, [
  'export * as auth from "./server/auth.ts";', 'export { testOutbox } from "./server/mail.ts";', 'export { settleBackground } from "./server/background.ts";',
].join('\n'), { MAIL_PROVIDER: 'test', MAIL_ALLOWED_RECIPIENTS: '*' });
const env = globalThis.__vapsTestEnv;

// Local development address: in test mail mode the code is shown on screen only for a request made on this computer.
const ORIGIN = 'http://localhost:3000';
/** A browser on the VAPS site, from one client address (CF-Connecting-IP), so each test has its own address limits. */
async function call(route, { json, cookie, address = '198.51.100.1', origin = ORIGIN, marker = true, method = 'POST', base = ORIGIN } = {}) {
  const h = new Headers({ 'CF-Connecting-IP': address });
  if (json !== undefined) h.set('Content-Type', 'application/json');
  if (method !== 'GET') { if (origin) h.set('Origin', origin); if (marker) h.set('X-VAPS-Request', '1'); }
  if (cookie) h.set('Cookie', cookie);
  const response = await api[route][method](new Request(base + '/api/auth/' + route, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : undefined }), { params: Promise.resolve({}) });
  const text = await response.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, setCookie: response.headers.get('Set-Cookie') || '' };
}
const cookieOf = (c) => c.split(';')[0];
const askCode = (identifier, address) => call('code', { json: { identifier }, address });
const setPassword = (identifier, code, password, address) => call('reset', { json: { identifier, code, password }, address });
const sha256 = async (text) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
const codeRow = (accountId) => DB.prepare('SELECT * FROM password_reset_codes WHERE account_id = ?').bind(accountId).first();
const outboxTo = (to) => api.testOutbox.filter((m) => m.to === to);
const NEUTRAL = 'If that account exists and has a work email, we sent a 6-digit code to it. It expires in 15 minutes.';
const INVALID = 'The code is wrong or has expired. Ask for a new code.';
let addressCounter = 10;
const newAddress = () => '203.0.113.' + (addressCounter++);

/** Accounts as the Administrator creates them today: active, with a temporary password the employee never chose. */
const admin = { accountId: 'bootstrap', employeeId: 'MA001' };
const accounts = {};
async function account(employeeId, { email = employeeId.toLowerCase() + '@vaps.example.test' } = {}) {
  const created = await api.auth.createAccount(DB, admin, { username: employeeId.toLowerCase() + '.vaps', employeeId, email }, () => true);
  return (accounts[employeeId] = { ...created });
}
for (const id of ['SALIM', 'WILFRED', 'HUSSEINI', 'MOHSIN', 'ALI', 'SHEREIQI', 'BAHRI', 'AHAD', 'NASSER', 'YAQEEN']) await account(id);

test('request: unknown and known identifiers get the same reply; the code goes only to the account email, stored as a hash', async () => {
  env.MAIL_PROVIDER = 'resend'; env.RESEND_API_KEY = 'sample-resend-key-for-tests'; env.MAIL_FROM = 'Workflow VAPS <no-reply@vaps.example.test>';
  try {
    const address = newAddress();
    const replies = [];
    for (const identifier of ['salim', 'nobody.here', 'nobody@vaps.example.test', '', 'SALIM@vaps.example.test']) replies.push(await askCode(identifier, address));
    for (const r of replies) assert.deepEqual([r.status, r.data, r.setCookie], [202, { sent: true, message: NEUTRAL }, ''], 'identical replies, no code on screen with a real provider');
    await api.settleBackground();
    assert.deepEqual(resend.sent.map((m) => [m.to, m.subject]), [['salim@vaps.example.test', 'Workflow VAPS: your password code'], ['salim@vaps.example.test', 'Workflow VAPS: your password code']]);
    const mail = resend.sent.at(-1), code = /\b(\d{6})\b/.exec(mail.text)[1];
    assert.ok(mail.html.includes(code), 'the HTML body (what Graph sends) carries the code too');
    assert.match(mail.text, /expires in 15 minutes and works once/); assert.match(mail.text, /If you did not ask for this, ignore this email; your password has not changed\./);
    // Only the hash of "<account id>:<code>" is stored; the newer request replaced the first code.
    const row = await codeRow(accounts.SALIM.id);
    assert.equal(row.code_hash, await sha256(accounts.SALIM.id + ':' + code)); assert.equal(row.attempts, 0); assert.equal(row.address, address);
    assert.ok(Math.abs(Date.parse(row.expires_at) - Date.parse(row.created_at) - 15 * 60_000) < 1000);
    assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM password_reset_codes').first()).n, 1);
    // Never in the audit trail or the email outbox.
    assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE instr(detail || record_id || actor_id, ?) > 0").bind(code).first()).n, 0);
    assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM mail_outbox').first()).n, 0);
    const audits = (await DB.prepare("SELECT action, detail FROM audit_log WHERE action LIKE 'auth.reset_code%' ORDER BY rowid").all()).results.map((r) => [r.action, JSON.parse(r.detail).reason]);
    assert.deepEqual(audits.filter(([a]) => a === 'auth.reset_code_sent').length, 2);
    assert.deepEqual(audits.filter(([a]) => a === 'auth.reset_code_suppressed').map(([, reason]) => reason), ['unknown', 'unknown', 'unknown']);
  } finally { env.MAIL_PROVIDER = 'test'; }
});

test('test mail mode only: the code is shown on screen (local development), as invitations show their link', async () => {
  const address = newAddress();
  const known = await askCode('WILFRED', address), unknown = await askCode('someone.else', address);
  assert.equal(known.status, 202); assert.match(known.data.testCode, /^\d{6}$/); assert.equal(unknown.data.testCode, undefined);
  await api.settleBackground();
  assert.ok(outboxTo('wilfred@vaps.example.test').at(-1).text.includes(known.data.testCode));
  // Email switched off (MAIL_PROVIDER unset): the same reply, nothing stored or sent, no code anywhere.
  const sentBefore = api.testOutbox.length; delete env.MAIL_PROVIDER;
  try {
    const off = await askCode('HUSSEINI', address);
    assert.deepEqual([off.status, off.data], [202, { sent: true, message: NEUTRAL }]);
    await api.settleBackground();
    assert.equal(api.testOutbox.length, sentBefore); assert.equal(await codeRow(accounts.HUSSEINI.id), null);
  } finally { env.MAIL_PROVIDER = 'test'; }
});

test('reset: the code sets the password once, signs in, ends old sessions, clears a lockout and audits without the code', async () => {
  const a = accounts.MOHSIN;
  // An old session (signed in with the temporary password), then someone else guesses until sign-in is paused.
  const old = await call('login', { json: { username: a.username, password: a.temporaryPassword }, address: newAddress() });
  assert.equal(old.status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await call('login', { json: { username: 'mohsin', password: 'guess number ' + i }, address: newAddress() })).status, 401);
  assert.equal((await call('login', { json: { username: a.username, password: a.temporaryPassword }, address: newAddress() })).status, 429, 'paused');
  const address = newAddress();
  const { data: { testCode: code } } = await askCode('mohsin@vaps.example.test', address);
  const password = 'Mohsin chooses his own passphrase';
  const done = await setPassword(' MOHSIN ', code, password, address);
  assert.equal(done.status, 200, JSON.stringify(done.data)); assert.deepEqual(done.data, { signedIn: true, mustChangePassword: false });
  assert.match(done.setCookie, /^__Host-vaps_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  const session = await call('session', { method: 'GET', cookie: cookieOf(done.setCookie) });
  assert.deepEqual([session.status, session.data.employeeId, session.data.mustChangePassword], [200, 'MOHSIN', false]);
  const ended = await call('session', { method: 'GET', cookie: cookieOf(old.setCookie) });
  assert.deepEqual([ended.status, ended.data.reason], [401, 'revoked']);
  // The pause from someone else's guessing is gone: the employee signs in at once with the new password.
  assert.equal((await call('login', { json: { username: 'MOHSIN', password }, address: newAddress() })).status, 200);
  const row = await DB.prepare('SELECT must_change_password, password_changed_at FROM accounts WHERE id = ?').bind(a.id).first();
  assert.equal(row.must_change_password, 0); assert.ok(row.password_changed_at);
  assert.equal(await codeRow(a.id), null);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM auth_throttle WHERE key IN (?, ?)").bind('account:' + a.id, 'user:' + a.username).first()).n, 0);
  // Works once.
  assert.deepEqual([(await setPassword('mohsin', code, 'Another passphrase entirely', address)).data.error], [INVALID]);
  // Audited without the code; a short "password changed" notice goes to the account email.
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.password_reset_self' AND account_id = ?").bind(a.id).first()).n, 1);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE instr(detail || record_id || actor_id, ?) > 0").bind(code).first()).n, 0);
  await api.settleBackground();
  const notice = outboxTo('mohsin@vaps.example.test').at(-1);
  assert.equal(notice.subject, 'Workflow VAPS: your password was changed');
  assert.match(notice.text, /changed at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.[\s\S]*If this wasn't you, contact your administrator\./);
  assert.ok(!notice.text.includes(code));
});

test('reset: an expired code is refused with the same message as a wrong one', async () => {
  const address = newAddress();
  const { data: { testCode: code } } = await askCode('ALI', address);
  await DB.prepare('UPDATE password_reset_codes SET expires_at = ? WHERE account_id = ?').bind(new Date(Date.now() - 1000).toISOString(), accounts.ALI.id).run();
  const expired = await setPassword('ALI', code, 'A perfectly good passphrase', address);
  assert.deepEqual([expired.status, expired.data.error, expired.setCookie], [400, INVALID, '']);
  assert.equal(await codeRow(accounts.ALI.id), null, 'an expired code is removed');
  for (const r of [await setPassword('nobody.here', code, 'A perfectly good passphrase', address), await setPassword('ALI', 'abc', 'A perfectly good passphrase', address)])
    assert.deepEqual([r.status, r.data.error], [400, INVALID], 'unknown account and malformed code: same message');
});

test('reset: 5 wrong codes delete the code, so even the right one then fails', async () => {
  const address = newAddress();
  const { data: { testCode: code } } = await askCode('SHEREIQI', address);
  for (let i = 1; i <= 5; i++) {
    const r = await setPassword('shereiqi', String((Number(code) + i) % 1_000_000).padStart(6, '0'), 'A perfectly good passphrase', address);
    assert.deepEqual([r.status, r.data.error], [400, INVALID]);
    if (i < 5) assert.equal((await codeRow(accounts.SHEREIQI.id)).attempts, i);
  }
  assert.equal(await codeRow(accounts.SHEREIQI.id), null);
  assert.deepEqual((await setPassword('shereiqi', code, 'A perfectly good passphrase', address)).data.error, INVALID);
  const reasons = (await DB.prepare("SELECT detail FROM audit_log WHERE action = 'auth.password_reset_failed' AND account_id = ? ORDER BY rowid").bind(accounts.SHEREIQI.id).all()).results.map((r) => JSON.parse(r.detail).reason);
  assert.deepEqual(reasons, ['wrong code', 'wrong code', 'wrong code', 'wrong code', 'wrong code, code deleted', 'no code']);
});

test('reset: the same code sent twice at once changes the password once, and the late request cannot end the new session', async () => {
  const a = await account('MA001'), address = newAddress();
  const { data: { testCode: code } } = await askCode('ma001@vaps.example.test', address);
  // Both requests check the code first; the second one's write batch is held until the first has signed in.
  const realDB = env.DB; let resets = 0, release; const held = new Promise((ok) => { release = ok; });
  env.DB = new Proxy(realDB, { get: (t, p) => p === 'batch' ? async (statements) => { if (statements.length === 5 && ++resets === 2) await held; return t.batch(statements); } : (typeof t[p] === 'function' ? t[p].bind(t) : t[p]) });
  let tries;
  try {
    const first = setPassword('MA001', code, 'First parallel passphrase', address), second = setPassword('ma001', code, 'Second parallel passphrase', address);
    const winner = await Promise.race([first, second]);
    assert.equal(winner.status, 200, JSON.stringify(winner.data));
    release(); tries = await Promise.all([first, second]);
  } finally { env.DB = realDB; release(); }
  assert.equal(resets, 2, 'both requests passed the code check');
  assert.deepEqual(tries.map((r) => r.status).sort(), [200, 400]);
  const winner = tries.find((r) => r.status === 200), loser = tries.find((r) => r.status === 400);
  assert.equal(loser.data.error, INVALID); assert.equal(loser.setCookie, '');
  assert.equal((await call('session', { method: 'GET', cookie: cookieOf(winner.setCookie) })).status, 200, 'the late request did not revoke the new session');
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.password_reset_self' AND account_id = ?").bind(a.id).first()).n, 1);
  const password = tries[0].status === 200 ? 'First parallel passphrase' : 'Second parallel passphrase';
  assert.equal((await call('login', { json: { username: 'MA001', password }, address: newAddress() })).status, 200);
  await api.settleBackground();
});

test('request: a new code replaces the previous one', async () => {
  const address = newAddress();
  const first = (await askCode('BAHRI', address)).data.testCode, second = (await askCode('BAHRI', address)).data.testCode;
  assert.notEqual(first, undefined); assert.notEqual(second, undefined);
  if (first !== second) assert.equal((await setPassword('BAHRI', first, 'Bahri chooses a passphrase', address)).data.error, INVALID);
  assert.equal((await setPassword('BAHRI', second, 'Bahri chooses a passphrase', address)).status, 200);
});

test('request: at most 3 codes per account per hour; further requests get the same reply and send nothing', async () => {
  const a = accounts.AHAD, address = newAddress();
  const replies = [];
  for (let i = 0; i < 5; i++) replies.push(await askCode('ahad', address));
  await api.settleBackground();
  assert.ok(replies.every((r) => r.status === 202 && r.data.message === NEUTRAL));
  assert.deepEqual(replies.map((r) => !!r.data.testCode), [true, true, true, false, false], 'a 4th code is never issued');
  assert.equal(outboxTo('ahad@vaps.example.test').length, 3);
  assert.equal((await codeRow(a.id)).code_hash, await sha256(a.id + ':' + replies[2].data.testCode), 'the 3rd code stays valid');
  const limited = (await DB.prepare("SELECT detail FROM audit_log WHERE action = 'auth.reset_code_suppressed' AND account_id = ?").bind(a.id).all()).results.map((r) => JSON.parse(r.detail).reason);
  assert.deepEqual(limited, ['account limit', 'account limit']);
  // An hour later the account may ask again.
  await DB.prepare('UPDATE auth_throttle SET window_started_at = ? WHERE key = ?').bind(new Date(Date.now() - 61 * 60_000).toISOString(), 'reset:account:' + a.id).run();
  assert.match((await askCode('ahad', address)).data.testCode, /^\d{6}$/);
});

test('request: 10 requests per client address per hour, then 429 that says nothing about accounts', async () => {
  const address = newAddress();
  for (let i = 0; i < 10; i++) assert.equal((await askCode('unknown.person.' + i, address)).status, 202);
  for (const identifier of ['unknown.person.x', 'NASSER']) assert.deepEqual(Object.values(await askCode(identifier, address)).slice(0, 2), [429, { error: 'Too many requests. Try again later.' }]);
  assert.equal(await codeRow(accounts.NASSER.id), null);
  assert.equal((await askCode('NASSER', newAddress())).status, 202, 'another address is not affected');
});

test('request: an inactive account, an inactive employee or an account without email get the same reply and nothing is sent', async () => {
  const noEmail = await account('HUMAID', { email: '' });
  const inactive = await account('RANJITH'); await api.auth.setAccountActive(DB, admin, inactive.id, false);
  const ghost = await account('GHOST'); // no such employee in the directory: treated as an inactive employee record
  const address = newAddress(), before = api.testOutbox.length;
  for (const identifier of ['HUMAID', 'ranjith@vaps.example.test', 'ghost']) {
    const r = await askCode(identifier, address);
    assert.deepEqual([r.status, r.data], [202, { sent: true, message: NEUTRAL }], identifier);
  }
  await api.settleBackground();
  assert.equal(api.testOutbox.length, before);
  for (const id of [noEmail.id, inactive.id, ghost.id]) assert.equal(await codeRow(id), null);
  const reasons = (await DB.prepare("SELECT detail FROM audit_log WHERE action = 'auth.reset_code_suppressed' AND account_id IN (?, ?, ?) ORDER BY rowid").bind(noEmail.id, inactive.id, ghost.id).all()).results.map((r) => JSON.parse(r.detail).reason);
  assert.deepEqual(reasons, ['no email', 'inactive', 'inactive']);
});

test('reset: a password that breaks the rules is refused without using up the code', async () => {
  const address = newAddress();
  const { data: { testCode: code } } = await askCode('YAQEEN', address);
  assert.deepEqual((await setPassword('YAQEEN', code, 'too short', address)).data.error, 'Use at least 12 characters.');
  assert.deepEqual((await setPassword('YAQEEN', code, 'my name is yaqeen.vaps ok', address)).data.error, 'The password cannot contain your username.');
  assert.equal((await codeRow(accounts.YAQEEN.id)).attempts, 0, 'not counted as a wrong code');
  assert.equal((await setPassword('YAQEEN', code, 'Yaqeen picks a long passphrase', address)).status, 200);
});

test('MAIL_ALLOWED_RECIPIENTS: a recipient outside the list gets no code and no email, and an earlier code stays valid', async () => {
  const address = newAddress();
  const earlier = (await askCode('NASSER', address)).data.testCode;
  env.MAIL_ALLOWED_RECIPIENTS = 'someone.else@vaps.example.test';
  env.MAIL_PROVIDER = 'resend'; env.RESEND_API_KEY = 'sample-resend-key-for-tests'; env.MAIL_FROM = 'Workflow VAPS <no-reply@vaps.example.test>';
  try {
    const sent = resend.sent.length;
    const blocked = await askCode('NASSER', address);
    assert.deepEqual([blocked.status, blocked.data], [202, { sent: true, message: NEUTRAL }]);
    env.MAIL_PROVIDER = 'test';
    const before = api.testOutbox.length;
    const blockedTest = await askCode('NASSER', address);
    assert.deepEqual([blockedTest.status, blockedTest.data], [202, { sent: true, message: NEUTRAL }], 'test mode follows the allow-list too');
    await api.settleBackground();
    assert.equal(resend.sent.length, sent); assert.equal(api.testOutbox.length, before);
    assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.reset_code_blocked' AND account_id = ?").bind(accounts.NASSER.id).first()).n, 2);
  } finally { env.MAIL_PROVIDER = 'test'; env.MAIL_ALLOWED_RECIPIENTS = '*'; }
  const done = await setPassword('NASSER', earlier, 'Nasser keeps the first code', address);
  assert.equal(done.status, 200, 'the code already sent was not replaced');
  await api.settleBackground();
});

test('reset: guessing from one address is paused after 20 failures in 15 minutes', async () => {
  const address = newAddress();
  for (let i = 0; i < 20; i++) assert.equal((await setPassword('nobody.' + i, '123456', 'A perfectly good passphrase', address)).status, 400);
  const paused = await setPassword('salim', '123456', 'A perfectly good passphrase', address);
  assert.deepEqual([paused.status, paused.data.error], [429, 'Too many attempts. Try again later.']);
});

test('both routes refuse requests from another site or without the workspace marker header', async () => {
  for (const route of ['code', 'reset']) {
    const json = route === 'code' ? { identifier: 'salim' } : { identifier: 'salim', code: '123456', password: 'A perfectly good passphrase' };
    assert.equal((await call(route, { json, origin: 'https://evil.example', address: newAddress() })).status, 403);
    assert.equal((await call(route, { json, marker: false, address: newAddress() })).status, 403);
  }
});

test.after(async () => { await api.settleBackground(); globalThis.fetch = realFetch; await mf.dispose(); });

test('test mail mode: the code is shown on screen only on this computer, never on another address', async () => {
  const remote = 'https://vaps.example';
  const r = await call('code', { json: { identifier: 'yaqeen@vaps.example.test' }, address: '198.51.100.250', origin: remote, base: remote });
  assert.equal(r.status, 202);
  assert.equal(r.data.testCode, undefined, 'no code in the reply for a non-local address');
  await api.settleBackground();
  assert.ok(outboxTo('yaqeen@vaps.example.test').length >= 1, 'the code still goes to the mailbox');
});
