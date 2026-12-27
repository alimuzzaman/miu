import assert from 'node:assert/strict';
import test from 'node:test';
import { runReportUrl } from '../lib/run-report.mjs';

const origin = 'https://miu.example.test';

test('links to the existing dashboard route for a run', () => {
  assert.equal(runReportUrl(origin, '/runs', '/runs/qa-1'), `${origin}/#qa-1`);
});

test('only links to a run in the dashboard directory', () => {
  for (const directory of ['/runs/.private', '/runs/settings', '/runs/stats', '/runs/sub/qa-1', '/other/qa-1']) {
    assert.equal(runReportUrl(origin, '/runs', directory), null);
  }
});

test('only links with a configured HTTPS origin', () => {
  for (const url of [undefined, 'http://miu.example.test', 'https://user@miu.example.test',
    `${origin}/path`, `${origin}?extra`, `${origin}#extra`]) {
    assert.equal(runReportUrl(url, '/runs', '/runs/qa-1'), null);
  }
});
