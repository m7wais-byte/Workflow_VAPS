// The daily backup (server/backup.ts) against local D1 + R2 and an in-memory OneDrive. What it writes is restored into
// a second, empty database and compared row by row. No Microsoft service is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Miniflare } from 'miniflare';
import { startSitesApi } from './fixtures/sites-api.mjs';

const ENV = { ONEDRIVE_TENANT_ID: '00000000-0000-0000-0000-0000000000aa', ONEDRIVE_CLIENT_ID: '00000000-0000-0000-0000-0000000000bb', ONEDRIVE_PARENT_URL: 'https://vaps-my.sharepoint.com/:f:/g/personal/pilot/SAMPLE', ONEDRIVE_TOKEN_KEY: 'sample-token-encryption-key-for-tests-only-0123456789', ONEDRIVE_ACCOUNT: 'pilot@vaps.example', MAIL_PROVIDER: 'test', MAIL_ALLOWED_RECIPIENTS: '*' };

/* In-memory OneDrive: items by id, paged listings of two. */
const od = { items: new Map([['parent', { id: 'parent', name: 'Pilot', parent: null, folder: true }]]), seq: 0, down: false, puts: [], shrink: false };
const kids = (p) => [...od.items.values()].filter((i) => i.parent === p);
const at = (path) => path.split('/').reduce((p, n) => p && kids(p.id).find((i) => i.name === n), od.items.get('parent'));
const names = (path) => kids(at(path).id).map((i) => i.name).sort();
const json = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url), method = init.method || 'GET';
  if (url.hostname === 'login.microsoftonline.com') return url.pathname.endsWith('/devicecode')
    ? json({ device_code: 'd', user_code: 'CODE', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 })
    : json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
  if (url.hostname !== 'graph.microsoft.com') return realFetch(input, init);
  const path = decodeURIComponent(url.pathname.replace('/v1.0', ''));
  if (path === '/me') return json({ userPrincipalName: ENV.ONEDRIVE_ACCOUNT });
  if (od.down) return json({}, 503);
  if (path.startsWith('/shares/')) return json({ id: 'parent', folder: {}, parentReference: { driveId: 'd1' } });
  let m;
  if ((m = /^\/drives\/d1\/items\/([^/:]+)\/children$/.exec(path))) {
    if (method === 'POST') {
      const { name } = JSON.parse(init.body);
      if (kids(m[1]).some((i) => i.name === name)) return json({}, 409);
      const item = { id: 'i' + ++od.seq, name, parent: m[1], folder: true }; od.items.set(item.id, item); return json({ id: item.id, name, folder: {} }, 201);
    }
    const skip = Number(url.searchParams.get('$skiptoken') || 0), all = kids(m[1]);
    const next = skip + 2 < all.length ? { '@odata.nextLink': `https://graph.microsoft.com/v1.0/drives/d1/items/${m[1]}/children?$select=name,size&$skiptoken=${skip + 2}` } : {};
    return json({ value: all.slice(skip, skip + 2).map((i) => ({ name: i.name, size: i.content?.length ?? 0 })), ...next });
  }
  if ((m = /^\/drives\/d1\/items\/([^/:]+):\/([^:]+?)(:\/content)?$/.exec(path))) {
    const item = kids(m[1]).find((i) => i.name === m[2]);
    if (method === 'GET') return item ? json({ id: item.id, name: item.name, ...(item.folder ? { folder: {} } : {}) }) : json({}, 404);
    if (method === 'DELETE') { od.items.delete(item.id); return json({}, 204); }
    assert.equal(url.searchParams.get('@microsoft.graph.conflictBehavior'), 'replace');
    od.puts.push(m[2]);
    const content = Buffer.from(init.body), saved = item || { id: 'i' + ++od.seq, name: m[2], parent: m[1] };
    saved.content = content; od.items.set(saved.id, saved);
    return json({ id: saved.id, name: saved.name, size: od.shrink ? 1 : content.length });
  }
  return json({ error: method + ' ' + path }, 400);
};

const { mf, DB, FILES, api, call } = await startSitesApi({ login: 'app/api/auth/login/route.ts', password: 'app/api/auth/password/route.ts', admin: 'app/api/admin/onedrive/route.ts', backup: 'app/api/admin/backup/route.ts' },
  'export * as auth from "./server/auth.ts"; export { runBackup, scheduledBackup, backupStatus } from "./server/backup.ts"; export { testOutbox } from "./server/mail.ts"; export { backupLate } from "./app/backup-panel.tsx";', ENV);
const env = { DB, FILES, ...ENV };
const cookieOf = (c) => c.split(';')[0];
async function account(employeeId, password) {
  const boot = await api.auth.createAccount(DB, { accountId: 'bootstrap', employeeId: 'MA001' }, { username: employeeId.toLowerCase(), employeeId, email: employeeId.toLowerCase() + '@vaps.example' }, () => true);
  const first = cookieOf((await call('login', 'POST', '/', { json: { username: employeeId, password: boot.temporaryPassword } })).setCookie);
  await call('password', 'POST', '/', { cookie: first, json: { currentPassword: boot.temporaryPassword, newPassword: password } });
  return cookieOf((await call('login', 'POST', '/', { json: { username: employeeId, password } })).setCookie);
}
const ma = await account('MA001', 'Administrator backup passphrase'), salim = await account('SALIM', 'Coordinator backup passphrase');
// The simulated days are in 2046, so they never meet a record the tests write with the real date.
const day = (d) => new Date(Date.parse(d));
const addFile = async (id, name, content) => { await FILES.put(id, content); await DB.prepare("INSERT INTO files (id, name, size, type, uploaded_by, uploaded_at) VALUES (?, ?, ?, 'text/plain', 'SALIM', ?)").bind(id, name, Buffer.byteLength(content), new Date().toISOString()).run(); };
const F1 = '11111111-1111-4111-8111-111111111111', F2 = '22222222-2222-4222-8222-222222222222';
const tricky = `It's "quoted"; -- not a comment\nsecond line\tعربي ☕️ ` ;
const long = tricky + '😀'.repeat(60_000) + "'".repeat(30_001);

async function restore(folder) {
  const manifest = JSON.parse(at(folder + '/manifest.json').content);
  const other = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("") } }', d1Databases: ['DB'] });
  const db = await other.getD1Database('DB');
  for (const p of manifest.database.parts) {
    const sql = at(folder + '/' + p.file).content;
    assert.equal(createHash('sha256').update(sql).digest('hex'), p.sha256);
    for (const s of statements(sql.toString())) { assert.ok(Buffer.byteLength(s) < 100_000, 'every statement fits D1\'s limit'); await db.prepare(s).run(); }
  }
  return { manifest, db, done: () => other.dispose() };
}
/** Splits on ";\n" outside quotes. */
function statements(sql) { const out = []; let start = 0, q = null; for (let i = 0; i < sql.length; i++) { const c = sql[i]; if (q) { if (c === q) q = null; } else if (c === "'" || c === '"' || c === '`') q = c; else if (c === ';') { out.push(sql.slice(start, i)); start = i + 1; } } return out.filter((s) => s.trim()); }

test('before OneDrive is connected the backup fails with a clear reason, and nothing is written', async () => {
  const r = await api.runBackup(env, DB, FILES);
  assert.equal(r.status, 'error'); assert.match(r.message, /not connected/);
  assert.equal((await api.backupStatus(env, DB)).lastFailure.message, r.message);
  assert.equal(od.puts.length, 0);
  await call('admin', 'POST', '/', { cookie: ma, json: { action: 'connect' } });
  assert.equal((await call('admin', 'POST', '/', { cookie: ma, json: { action: 'poll' } })).data.status, 'connected');
});

test('a backup restores to the same database, without sign-in state', async () => {
  await addFile(F1, 'G-sheet.csv', 'a,b\n1,2'); await addFile(F2, "Lab's results.txt", 'results');
  await DB.prepare("INSERT INTO settings (key, value, revision, updated_by, updated_at) VALUES ('tricky', ?, 1, 'MA001', '2046-12-24')").bind(long).run().catch(async () => { const cols = (await DB.prepare('PRAGMA table_info(settings)').all()).results.map((c) => c.name); assert.fail('settings columns: ' + cols); });
  const r = await api.runBackup(env, DB, FILES, undefined, day('2046-12-23T22:00:00Z'));
  assert.deepEqual(r, { status: 'ok' });
  assert.deepEqual(names('Backups'), ['daily', 'files', 'monthly']);
  assert.deepEqual(names('Backups/daily'), ['2046-12-24'], 'named by the Oman day');
  assert.deepEqual(names('Backups/monthly/2046-12'), names('Backups/daily/2046-12-24'));
  assert.deepEqual(names('Backups/files'), [F1, F2]);
  const { manifest, db, done } = await restore('Backups/daily/2046-12-24');
  try {
    const { results: tables } = await DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all();
    assert.deepEqual(Object.keys(manifest.database.tables).sort(), tables.map((t) => t.name).sort());
    for (const { name } of tables) {
      const copy = (await db.prepare(`SELECT rowid AS r, * FROM "${name}" ORDER BY rowid`).all()).results;
      assert.equal(copy.length, manifest.database.tables[name], name);
      if (manifest.database.omitted.includes(name)) { assert.equal(copy.length, 0, name); continue; }
      const live = (await DB.prepare(`SELECT rowid AS r, * FROM "${name}" ORDER BY rowid`).all()).results;
      assert.deepEqual(copy, live.slice(0, copy.length), name);
      assert.ok(name === 'audit_log' || copy.length === live.length, name);
    }
    const schema = (d) => d.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all().then((x) => x.results);
    assert.deepEqual(await schema(db), await schema(DB), 'same tables and indexes');
  } finally { await done(); }
  for (const f of manifest.files) assert.equal(createHash('sha256').update(at('Backups/files/' + f.id).content).digest('hex'), f.sha256);
  assert.ok((await DB.prepare("SELECT COUNT(*) AS n FROM sessions").first('n')) > 0, 'there were sessions to leave out');
  const all = ['daily/2046-12-24', 'monthly/2046-12'].flatMap((f) => names('Backups/' + f).map((n) => at(`Backups/${f}/${n}`).content.toString())).join('');
  assert.ok(!all.includes((await DB.prepare("SELECT sealed FROM onedrive_auth").first('sealed'))), 'the OneDrive token is never in a backup');
});

test('the next day copies only new files, keeps the monthly backup, and removes only expired dated folders', async () => {
  const make = (inside, name) => { const item = { id: 'i' + ++od.seq, name, parent: at(inside).id, folder: true }; od.items.set(item.id, item); };
  for (const n of ['2046-10-25', '2046-10-26', 'keep me', '2046-10']) make('Backups/daily', n);
  for (const n of ['2045-11', '2045-12', 'notes']) make('Backups/monthly', n);
  const F3 = '33333333-3333-4333-8333-333333333333'; await addFile(F3, 'new.txt', 'new');
  od.puts = [];
  assert.equal((await api.runBackup(env, DB, FILES, undefined, day('2046-12-24T22:00:00Z'))).status, 'ok');
  assert.deepEqual(od.puts.filter((n) => /^[0-9a-f-]{36}$/.test(n)), [F3]);
  assert.equal(od.puts.filter((n) => n === 'manifest.json').length, 1, 'the monthly backup is written once');
  assert.deepEqual(names('Backups/daily'), ['2046-10', '2046-10-26', '2046-12-24', '2046-12-25', 'keep me']);
  assert.deepEqual(names('Backups/monthly'), ['2045-12', '2046-12', 'notes']);
  assert.equal(JSON.parse(at('Backups/daily/2046-12-25/manifest.json').content).files.length, 3);
});

test('a file missing from storage is reported, and the rest is still backed up', async () => {
  const gone = '44444444-4444-4444-8444-444444444444'; await addFile(gone, 'gone.txt', 'gone'); await FILES.delete(gone);
  const r = await api.runBackup(env, DB, FILES, undefined, day('2046-12-25T22:00:00Z'));
  assert.equal(r.status, 'ok'); assert.match(r.message, /1 file is listed .*gone\.txt/);
  assert.equal((await api.backupStatus(env, DB)).lastSuccess.missing, 1);
  await DB.prepare('DELETE FROM files WHERE id = ?').bind(gone).run();
});

test('the schedule: the second run repairs a failed first run, and MA001 is emailed only when both fail', async () => {
  api.testOutbox.length = 0;
  od.down = true;
  assert.equal((await api.scheduledBackup(env, day('2046-12-26T22:00:00Z'))).status, 'error');
  assert.equal(api.testOutbox.length, 0, 'the first failure waits for the second run');
  od.down = false;
  assert.equal((await api.scheduledBackup(env, day('2046-12-26T23:00:00Z'))).status, 'ok');
  assert.equal(await api.scheduledBackup(env, day('2046-12-26T23:30:00Z')), null, 'one backup a day');
  od.down = true;
  await api.scheduledBackup(env, day('2046-12-27T22:00:00Z')); await api.scheduledBackup(env, day('2046-12-27T23:00:00Z'));
  od.down = false;
  assert.equal(api.testOutbox.length, 1); assert.equal(api.testOutbox[0].to, 'ma001@vaps.example'); assert.match(api.testOutbox[0].subject, /failed/);
  assert.equal(await api.scheduledBackup({ DB, FILES }, day('2046-12-28T22:00:00Z')), null, 'no OneDrive settings: nothing runs');
});

test('an upload OneDrive stored with the wrong size leaves no manifest', async () => {
  od.shrink = true;
  assert.equal((await api.runBackup(env, DB, FILES, undefined, day('2046-12-29T22:00:00Z'))).status, 'error');
  od.shrink = false;
  assert.ok(!at('Backups/daily/2046-12-30/manifest.json'));
});

test('only MA001 may see or start a backup, and two cannot run at once', async () => {
  assert.equal((await call('backup', 'GET', '/', { cookie: salim })).status, 403);
  assert.equal((await call('backup', 'POST', '/', { cookie: salim })).status, 403);
  assert.equal((await call('backup', 'GET', '/', {})).status, 401);
  const r = await call('backup', 'POST', '/', { cookie: ma });
  assert.equal(r.status, 200); assert.equal(r.data.result.status, 'ok'); assert.ok(r.data.lastSuccess.rows > 0); assert.equal(r.data.lastFailure, null);
  await api.auth.audit(DB, { employeeId: 'system', action: 'backup.started', target: 'x' });
  assert.equal((await call('backup', 'POST', '/', { cookie: ma })).data.result.status, 'running');
  assert.equal(api.backupLate({ configured: true, lastSuccess: null }), true);
  assert.equal(api.backupLate({ configured: true, lastSuccess: { at: new Date().toISOString() } }), false);
});
test.after(() => mf.dispose());
