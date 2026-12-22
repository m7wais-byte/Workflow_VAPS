// The Sites edition's save pipeline (app/workspace-sync.ts) against a scripted server: finding F1 of 1 Dec (a late
// reply took a completed preparation back to In Progress) and one save per keystroke (about 60 revisions in 3 minutes).
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Browser stand-ins: just what workspace-sync uses.
class Target { constructor() { this.listeners = {}; } addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); } removeEventListener() {} dispatchEvent(event) { for (const fn of this.listeners[event.type] || []) fn(event); return true; } }
const memory = new Map();
globalThis.window = Object.assign(new Target(), { localStorage: { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: (k) => memory.delete(k) } });
globalThis.document = Object.assign(new Target(), { visibilityState: 'visible' });
for (const name of ['HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement']) globalThis[name] = class {};

const out = await build({ stdin: { contents: 'export * from "./app/workspace-sync.ts"; export { appStorage, jobsKey } from "./app/app-storage.ts";', resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', define: { 'import.meta.env': '{}' } });
const sync = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

const ID = 'OM-T-26-001';
const job = (prep, extra = {}) => ({ id: ID, jobNumber: ID, stages: [{ name: 'Sampling Preparation', status: prep }, { name: 'Sampling Data', status: prep === 'Completed' ? 'In Progress' : 'Not Started' }], currentStage: prep === 'Completed' ? 'Sampling Data' : 'Sampling Preparation', notes: '', ticks: [], ...extra });
const prepOf = (j) => j.stages.find((s) => s.name === 'Sampling Preparation').status;

/** A scripted server: stores what it is sent; `hold` keeps replies back until released, to force the 1 Dec ordering. */
let server, calls, gates;
function reset(start = job('In Progress')) {
  server = { job: start, revision: 1 }; calls = []; gates = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method || 'GET', body });
    const reply = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url === '/api/workspace') return reply({ me: { accountId: 'a', employeeId: 'MOHSIN', username: 'mohsin', mustChangePassword: false }, records: {}, revisions: {}, jobs: [{ job: server.job, revision: server.revision }], jobIndex: [], activities: [] });
    if (gates.length) await gates.shift();
    if (body.revision !== server.revision) return new Response(JSON.stringify({ error: 'conflict' }), { status: 409 });
    const next = url.endsWith('/operations') ? { ...server.job, operationsRun: [...(server.job.operationsRun || []), ...body.commands.map((c) => c.type)] } : body.job;
    server = { job: { ...next, lastUpdatedAt: `rev ${server.revision + 1}` }, revision: server.revision + 1 };
    return reply({ job: server.job, revision: server.revision });
  };
}
const held = () => { let release; gates.push(new Promise((r) => { release = r; })); return () => release(); };
const write = (j, intent) => { sync.jobIntent(ID, intent); sync.appStorage().setItem(sync.jobsKey, JSON.stringify([j])); };
const local = () => JSON.parse(sync.appStorage().getItem(sync.jobsKey))[0];
const saves = () => calls.filter((c) => c.method !== 'GET');
const tick = () => new Promise((r) => setTimeout(r, 0));

test('F1: an older reply never takes a completed preparation back to In Progress', async () => {
  reset(); await sync.loadWorkspace();
  const shown = []; const off = sync.onSync((e) => { if (e.type === 'job') shown.push(prepOf(e.job)); });
  const first = held();
  write(job('In Progress', { ticks: ['kit'] }), { kind: 'save' });           // a tick, still on its way…
  write(job('Completed', { ticks: ['kit'] }), { kind: 'save' });              // …when Complete is pressed
  first(); await sync.settled(); off();
  assert.deepEqual(saves().map((c) => prepOf(c.body.job)), ['In Progress', 'Completed']);
  assert.deepEqual(shown, ['Completed'], 'the screen is never handed the older In Progress reply');
  assert.equal(prepOf(local()), 'Completed');
  assert.equal(prepOf(server.job), 'Completed');
});

test('typing is sent once after a pause, with the last text', async () => {
  reset(); await sync.loadWorkspace();
  const text = 'Sample kit: two PDS cylinders and one glass bottle';
  for (let i = 1; i <= text.length; i++) write(job('In Progress', { notes: text.slice(0, i) }), { kind: 'save', defer: true });
  assert.equal(saves().length, 0, 'nothing is sent while typing');
  assert.equal(sync.saveState(), 'saving');
  await new Promise((r) => setTimeout(r, sync.DEFER_MS + 100)); await sync.settled();
  assert.equal(saves().length, 1);
  assert.equal(saves()[0].body.job.notes, text);
  assert.equal(sync.saveState(), 'saved');
});

test('leaving a text field sends its waiting edit at once; leaving a checkbox does not', async () => {
  reset(); await sync.loadWorkspace();
  write(job('In Progress', { ticks: ['kit'] }), { kind: 'save', defer: true });
  window.dispatchEvent({ type: 'focusout', target: Object.assign(new HTMLInputElement(), { type: 'checkbox' }) });
  await tick();
  assert.equal(saves().length, 0, 'ticking the next box keeps the ticks together');
  write(job('In Progress', { ticks: ['kit'], notes: 'abc' }), { kind: 'save', defer: true });
  window.dispatchEvent({ type: 'focusout', target: new HTMLTextAreaElement() });
  await tick(); await sync.settled();
  assert.equal(saves().length, 1);
  assert.equal(saves()[0].body.job.notes, 'abc');
  assert.deepEqual(saves()[0].body.job.ticks, ['kit']);
});

test('Complete right after ticks sends one save carrying both, and the tick save is not sent separately', async () => {
  reset(); await sync.loadWorkspace();
  write(job('In Progress', { ticks: ['kit'] }), { kind: 'save', defer: true });
  write(job('In Progress', { ticks: ['kit', 'tools'] }), { kind: 'save', defer: true });
  write(job('Completed', { ticks: ['kit', 'tools'] }), { kind: 'save' });
  await sync.settled();
  assert.equal(saves().length, 1);
  assert.deepEqual(saves()[0].body.job.ticks, ['kit', 'tools']);
  assert.equal(prepOf(server.job), 'Completed');
});

test('a workflow action sends the waiting edits first, then the action, in order', async () => {
  reset(); await sync.loadWorkspace();
  write(job('In Progress', { notes: 'edited' }), { kind: 'save', defer: true });
  // The editor applies the action to its own copy too (page.tsx runOperation), so the job differs locally.
  write(job('In Progress', { notes: 'edited', operationsRun: ['data-review'] }), { kind: 'operations', commands: [{ type: 'data-review' }] });
  await sync.settled();
  assert.deepEqual(saves().map((c) => c.method + ' ' + c.url), [`PUT /api/jobs/${ID}`, `POST /api/jobs/${ID}/operations`]);
  assert.equal(server.job.notes, 'edited');
  assert.deepEqual(server.job.operationsRun, ['data-review']);
});

test('an unchanged job is not sent, and signing out (settled) sends what is waiting', async () => {
  reset(); await sync.loadWorkspace();
  write(job('In Progress'), { kind: 'save' });
  assert.equal(saves().length, 0, 'no save without a change');
  write(job('In Progress', { notes: 'x' }), { kind: 'save', defer: true });
  assert.equal(sync.unsavedChanges(), true);
  await sync.settled();
  assert.equal(saves().length, 1);
  assert.equal(sync.unsavedChanges(), false);
});
