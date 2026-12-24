// When the "session ending soon" warning appears (app/session-warning.tsx). The server part is in auth-server.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const out = await build({ entryPoints: ['app/session-warning.tsx'], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("file:///");' } });
const { nextCheck, countdown, WARN_SECONDS } = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

test('the warning opens five minutes before the end and is looked at again while it is open', () => {
  assert.equal(WARN_SECONDS, 300);
  assert.deepEqual(nextCheck({ remainingSeconds: 7200, endsBy: 'idle' }), { warn: false, inMs: 6_900_500 });
  assert.deepEqual(nextCheck({ remainingSeconds: 301, endsBy: 'idle' }), { warn: false, inMs: 1500 });
  assert.deepEqual(nextCheck({ remainingSeconds: 300, endsBy: 'maximum' }), { warn: true, inMs: 30_000 });
  assert.deepEqual(nextCheck({ remainingSeconds: 10, endsBy: 'idle' }), { warn: true, inMs: 10_500 }, 'the last look is just after the end');
  assert.equal(nextCheck({ remainingSeconds: 0, endsBy: 'idle' }).inMs, 1500);
  assert.deepEqual([300, 61, 5, 0, -3].map(countdown), ['5:00', '1:01', '0:05', '0:00', '0:00']);
});
