// The job's OneDrive panel (app/onedrive-panel.tsx): findings of 3 Dec. The count and the badge disagreed, a copy that
// OneDrive had not confirmed stopped the live updates, and the panel did not re-read after an upload without a copy result.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'esbuild';

const out = await build({ entryPoints: ['app/onedrive-panel.tsx'], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', jsx: 'automatic' });
const { oneDriveSummary, copyInProgress, pollDelay, uploadNotice } = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

const job = { status: 'ok', error: null, folderUrl: null, updatedAt: '' };
const row = (status) => ({ id: status + Math.random(), purpose: 'sampling-report', folder: 'Sampling', name: 'f', status, copyName: null, renamed: false, error: null, savedInVaps: true, updatedAt: '' });

test('one count drives the summary and the badge', () => {
  assert.deepEqual(oneDriveSummary({ connected: true, job, files: [row('ok')] }), { state: 'ok', text: 'Synced · 1 file', badge: 'Synced', copied: 1, failed: 0, waiting: 0 });
  // Two copied and one replaced: "2 files", not "3 files" (the plural used to follow every row).
  assert.equal(oneDriveSummary({ connected: true, job, files: [row('ok'), row('ok'), row('replaced')] }).text, 'Synced · 2 files');
  assert.equal(oneDriveSummary({ connected: true, job, files: [row('ok'), row('replaced')] }).text, 'Synced · 1 file');
  const failing = oneDriveSummary({ connected: true, job, files: [row('ok'), row('error')] });
  assert.equal(failing.badge, 'Needs retry'); assert.equal(failing.text, '1 problem · originals saved in VAPS Central · 1 file copied');
  assert.equal(oneDriveSummary({ connected: true, job: { ...job, status: 'error', error: 'x' }, files: [] }).failed, 1, 'a folder failure counts as a problem');
  assert.equal(oneDriveSummary({ connected: false, job, files: [row('ok')] }).badge, 'Not connected');
  assert.equal(oneDriveSummary({ connected: true, job: null, files: [] }).text, 'Folders not created yet');
});

test('a copy OneDrive has not confirmed counts as in progress, so the panel keeps reading', () => {
  for (const s of ['pending', 'copying', 'uncertain']) assert.equal(copyInProgress(s), true, s);
  for (const s of ['ok', 'error', 'replaced']) assert.equal(copyInProgress(s), false, s);
  const waiting = oneDriveSummary({ connected: true, job, files: [row('uncertain'), row('pending'), row('ok')] });
  assert.equal(waiting.state, 'pending'); assert.equal(waiting.badge, 'Pending'); assert.equal(waiting.text, '2 waiting · 1 file copied');
});

test('live reading: every 5 s for 30 s, then every 20 s, stopping after 5 minutes', () => {
  const delays = []; for (let n = 0; pollDelay(n) !== null; n++) delays.push(pollDelay(n));
  assert.deepEqual(delays.slice(0, 7), [5000, 5000, 5000, 5000, 5000, 5000, 20000]);
  assert.equal(delays.reduce((a, b) => a + b, 0), 30000 + 12 * 20000);
});

test('an upload without a copy result still makes the panel re-read, with no message', () => {
  assert.equal(uploadNotice({ jobId: 'J', name: 'a.pdf', purpose: 'sampling-report' }), null);
  assert.equal(uploadNotice({ jobId: 'J', name: 'a.pdf', purpose: 'sampling-report', copy: { status: 'error', message: 'Down.' } }).tone, 'risk');
  const sync = fs.readFileSync('app/workspace-sync.ts', 'utf8');
  assert.match(sync, /if \(target && typeof window !== "undefined"\) window\.dispatchEvent\(new CustomEvent<CopyUpload>\("vaps-file-copy"/);
  const panel = fs.readFileSync('app/onedrive-panel.tsx', 'utf8');
  assert.match(panel, /if \(mine === seq\.current\)/, 'an older read arriving late is ignored');
});
