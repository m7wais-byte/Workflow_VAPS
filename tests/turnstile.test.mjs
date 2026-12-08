// Cloudflare Turnstile on sign-in and on the password-code request, through the real Sites API route handlers against a
// local D1 (Miniflare). Cloudflare's siteverify is replaced by an in-memory stand-in: nothing leaves this computer.
// Keys are Cloudflare's published dummy test keys (developers.cloudflare.com/turnstile/troubleshooting/testing/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { startSitesApi } from './fixtures/sites-api.mjs';

const SITE_KEY = '1x00000000000000000000AA', SECRET = '1x0000000000000000000000000000000AA';
const REQUIRED = 'Complete the security check ("Verify you are human"), then try again.';
const FAILED = 'The security check was not accepted or has expired. Complete it again, then retry.';
const UNAVAILABLE = 'The security check could not be verified just now. Nothing was checked or sent; please retry.';

/* ---------- Stand-in for https://challenges.cloudflare.com/turnstile/v0/siteverify ---------- */
const verify = { calls: [], answer: null };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== 'challenges.cloudflare.com') return realFetch(input, init);
  const form = Object.fromEntries(new URLSearchParams(String(init.body)));
  verify.calls.push({ path: url.pathname, method: init.method, form });
  const answer = verify.answer ? verify.answer(form, verify.calls.length) : { success: form.response === 'good-token', 'error-codes': form.response === 'good-token' ? [] : ['invalid-input-response'] };
  if (answer instanceof Error) throw answer;
  if (answer instanceof Response) return answer;
  return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const { mf, DB, api } = await startSitesApi({
  login: 'app/api/auth/login/route.ts', code: 'app/api/auth/password-code/route.ts', config: 'app/api/auth/config/route.ts',
}, 'export * as auth from "./server/auth.ts"; export { settleBackground } from "./server/background.ts";', { MAIL_PROVIDER: 'test', MAIL_ALLOWED_RECIPIENTS: '*' });
const env = globalThis.__vapsTestEnv;

const ORIGIN = 'https://vaps.example';
let addressCounter = 10;
const newAddress = () => '203.0.113.' + (addressCounter++);
async function call(route, { json, method = 'POST', address = newAddress() } = {}) {
  const h = new Headers({ 'CF-Connecting-IP': address });
  if (method !== 'GET') { h.set('Content-Type', 'application/json'); h.set('Origin', ORIGIN); h.set('X-VAPS-Request', '1'); }
  const response = await api[route][method](new Request(ORIGIN + '/api/auth/' + route, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : undefined }), { params: Promise.resolve({}) });
  const text = await response.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data };
}
const turnstileOn = () => { env.TURNSTILE_SITE_KEY = SITE_KEY; env.TURNSTILE_SECRET_KEY = SECRET; verify.calls.length = 0; verify.answer = null; };
const turnstileOff = () => { delete env.TURNSTILE_SITE_KEY; delete env.TURNSTILE_SECRET_KEY; verify.answer = null; };
const codeRows = async () => (await DB.prepare('SELECT COUNT(*) AS n FROM password_reset_codes').first()).n;

const admin = { accountId: 'bootstrap', employeeId: 'MA001' };
const accounts = {};
for (const id of ['SALIM', 'MOHSIN', 'HUSSEINI', 'WILFRED'])
  accounts[id] = await api.auth.createAccount(DB, admin, { username: id.toLowerCase() + '.vaps', employeeId: id, email: id.toLowerCase() + '@vaps.example.test' }, () => true);

test('off unless both keys are set: no site key for the browser, and sign-in needs no token', async () => {
  turnstileOff();
  assert.deepEqual((await call('config', { method: 'GET' })).data, { turnstileSiteKey: null });
  env.TURNSTILE_SITE_KEY = SITE_KEY;
  assert.deepEqual((await call('config', { method: 'GET' })).data, { turnstileSiteKey: null }, 'a site key without the secret stays off');
  delete env.TURNSTILE_SITE_KEY; env.TURNSTILE_SECRET_KEY = SECRET;
  assert.deepEqual((await call('config', { method: 'GET' })).data, { turnstileSiteKey: null }, 'a secret without the site key stays off');
  turnstileOff(); verify.calls.length = 0;
  const a = accounts.SALIM;
  assert.equal((await call('login', { json: { username: a.username, password: a.temporaryPassword } })).status, 200);
  assert.equal(verify.calls.length, 0, 'Cloudflare is never called while Turnstile is off');
});

test('on: the browser gets the site key only, never the secret', async () => {
  turnstileOn();
  try {
    const r = await call('config', { method: 'GET' });
    assert.deepEqual([r.status, r.data], [200, { turnstileSiteKey: SITE_KEY }]);
    assert.ok(!JSON.stringify(r.data).includes(SECRET));
  } finally { turnstileOff(); }
});

test('sign-in: no token or a rejected token is refused before the password check and never counts towards the lock', async () => {
  turnstileOn();
  try {
    const a = accounts.MOHSIN;
    // Ten guesses without a token or with a rejected one: all refused before any password check.
    for (let i = 0; i < 5; i++) {
      const r = await call('login', { json: { username: 'mohsin', password: 'guess ' + i } });
      assert.deepEqual([r.status, r.data], [400, { error: REQUIRED }]);
    }
    for (let i = 0; i < 5; i++) {
      const r = await call('login', { json: { username: 'mohsin', password: 'guess ' + i, turnstileToken: 'bad-token' } });
      assert.deepEqual([r.status, r.data], [400, { error: FAILED }]);
    }
    assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM auth_throttle WHERE key LIKE 'account:%' OR key LIKE 'user:%'").first()).n, 0, 'no sign-in failure was recorded');
    // The employee is not locked out: with a good token the right password works at once.
    const ok = await call('login', { json: { username: a.username, password: a.temporaryPassword, turnstileToken: 'good-token' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    // A good token with a wrong password is an ordinary failed sign-in (401, counted as before).
    const wrong = await call('login', { json: { username: a.username, password: 'not the password', turnstileToken: 'good-token' } });
    assert.equal(wrong.status, 401);
  } finally { turnstileOff(); }
});

test('siteverify gets the secret, the token, the client address and an idempotency key', async () => {
  turnstileOn();
  try {
    const a = accounts.HUSSEINI;
    assert.equal((await call('login', { json: { username: a.username, password: a.temporaryPassword, turnstileToken: 'good-token' }, address: '198.51.100.77' })).status, 200);
    assert.equal(verify.calls.length, 1);
    const { path, method, form } = verify.calls[0];
    assert.deepEqual([path, method, form.secret, form.response, form.remoteip], ['/turnstile/v0/siteverify', 'POST', SECRET, 'good-token', '198.51.100.77']);
    assert.match(form.idempotency_key, /^[0-9a-f-]{36}$/);
  } finally { turnstileOff(); }
});

test('a token issued for another form (action) is refused; test keys without an action are accepted', async () => {
  turnstileOn();
  try {
    const a = accounts.WILFRED;
    verify.answer = () => ({ success: true, action: 'password-code', 'error-codes': [] });
    assert.deepEqual(Object.values(await call('login', { json: { username: a.username, password: a.temporaryPassword, turnstileToken: 'good-token' } })), [400, { error: FAILED }]);
    verify.answer = () => ({ success: true, action: 'login', 'error-codes': [] });
    assert.equal((await call('login', { json: { username: a.username, password: a.temporaryPassword, turnstileToken: 'good-token' } })).status, 200);
  } finally { turnstileOff(); }
});

test('Cloudflare unreachable: one retry with the same idempotency key, then a "retry" refusal (fail closed)', async () => {
  turnstileOn();
  try {
    const a = accounts.SALIM;
    verify.answer = () => new Error('network down');
    const r = await call('login', { json: { username: a.username, password: a.temporaryPassword, turnstileToken: 'good-token' } });
    assert.deepEqual([r.status, r.data], [503, { error: UNAVAILABLE }]);
    assert.equal(verify.calls.length, 2);
    assert.equal(verify.calls[0].form.idempotency_key, verify.calls[1].form.idempotency_key);
    // internal-error, then an answer: the retry succeeds.
    verify.calls.length = 0;
    verify.answer = (form, n) => (n === 1 ? { success: false, 'error-codes': ['internal-error'] } : { success: true, 'error-codes': [] });
    assert.equal((await call('login', { json: { username: a.username, password: a.temporaryPassword, turnstileToken: 'good-token' } })).status, 200);
    assert.equal(verify.calls.length, 2);
    // A 5xx from Cloudflare counts as unreachable too.
    verify.calls.length = 0;
    verify.answer = () => new Response('busy', { status: 502 });
    assert.equal((await call('login', { json: { username: a.username, password: a.temporaryPassword, turnstileToken: 'good-token' } })).status, 503);
  } finally { turnstileOff(); }
});

test('a wrong secret on the server is reported as unavailable (not as the user\'s fault), and an oversized token is refused without a call', async () => {
  turnstileOn();
  try {
    verify.answer = () => ({ success: false, 'error-codes': ['invalid-input-secret'] });
    assert.deepEqual(Object.values(await call('login', { json: { username: 'salim', password: 'x'.repeat(12), turnstileToken: 'good-token' } })), [503, { error: UNAVAILABLE }]);
    verify.calls.length = 0; verify.answer = null;
    assert.deepEqual(Object.values(await call('login', { json: { username: 'salim', password: 'x'.repeat(12), turnstileToken: 't'.repeat(2049) } })), [400, { error: FAILED }]);
    assert.equal(verify.calls.length, 0);
  } finally { turnstileOff(); }
});

test('password code: no token means no lookup, no limit and no code; a good token gives the usual neutral reply', async () => {
  turnstileOn();
  try {
    const before = await codeRows();
    for (const turnstileToken of [undefined, '', 'bad-token']) {
      const r = await call('code', { json: { identifier: 'salim', ...(turnstileToken === undefined ? {} : { turnstileToken }) } });
      assert.deepEqual([r.status, r.data.error], [400, turnstileToken === 'bad-token' ? FAILED : REQUIRED]);
    }
    assert.equal(await codeRows(), before, 'no code was issued');
    assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM auth_throttle WHERE key LIKE 'reset%'").first()).n, 0, 'no code-request limit was used up');
    const ok = await call('code', { json: { identifier: 'salim', turnstileToken: 'good-token' } });
    assert.equal(ok.status, 202, JSON.stringify(ok.data)); assert.equal(ok.data.sent, true);
    await api.settleBackground();
    assert.equal(await codeRows(), before + 1);
  } finally { turnstileOff(); }
});

test.after(async () => { await api.settleBackground(); globalThis.fetch = realFetch; await mf.dispose(); });
