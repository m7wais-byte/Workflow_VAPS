import test from 'node:test';
import assert from 'node:assert/strict';
import { httpsRedirect } from '../server/https.ts';

const go = (url, APP_ORIGIN = 'https://central.example.com, http://localhost:3000') => httpsRedirect(new Request(url), { APP_ORIGIN });

test('http visitors of the real address are sent to the same page on https', () => {
  const r = go('http://central.example.com/invite?x=1');
  assert.equal(r.status, 308);
  assert.equal(r.headers.get('location'), 'https://central.example.com/invite?x=1');
});

test('https, local installs, unknown hosts and an unset address are left alone', () => {
  for (const url of ['https://central.example.com/', 'http://localhost:3000/', 'http://192.168.1.5:3000/', 'http://other.example.com/']) assert.equal(go(url), null, url);
  assert.equal(go('http://central.example.com/', ''), null);
});
