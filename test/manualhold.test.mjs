import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { manualStart, failuresOf } from '../lib/publish.mjs';
import { CI_WAIT_MS, savePending, sweepCiComments } from '../lib/cicomment.mjs';

test('a manual start is a person\'s pick from the terminal or the dashboard\'s queue, nothing else', () => {
  assert.equal(manualStart({ by: 'person', why: 'started by alim (terminal)' }), true, 'miu-queue start');
  assert.equal(manualStart({ by: 'person', manual: true, label: 'Ready for Miu Testing', launch: {} }), true, 'a pick overrides earlier queue metadata');
  assert.equal(manualStart({ by: 'person', why: 'started by alim' }), true, 'Start on the dashboard\'s queue');
  assert.equal(manualStart({ by: 'auto', why: 'new commits' }), false, 'Miu\'s own scan');
  assert.equal(manualStart({ by: 'github', why: '/miu test by someone' }), false, 'a /miu comment');
  assert.equal(manualStart({ by: 'person', why: 'started by alim (terminal)', label: 'Ready for Miu Testing' }), false, 'a request label asked for it: the team expects the result');
  assert.equal(manualStart({ by: 'person', launch: { model: 'auto', dryRun: false } }), false, 'a direct start whose person chose to post');
  assert.equal(manualStart(null), false, 'no queue-entry.json: an older run, or one started some other way');
});

test('failures: a NOT OK verdict, a failed claim, a confirmed blocker or major, a failed CI job; nothing else', () => {
  const fail = { status: 'fail' }, pass = { status: 'pass' };
  assert.deepEqual(failuresOf({ verdict: 'ok', results: { criteria: [{ results: { A: pass } }], issues: [{ severity: 'minor' }, { severity: 'major', unconfirmed: true }, { severity: 'blocker', waived: {} }] } }), []);
  assert.deepEqual(failuresOf({ verdict: 'not_ok', results: { criteria: [{ results: { A: fail } }, { results: { A: fail }, waived_with: 'm1' }], issues: [{ severity: 'major' }] } }), ['verdict not_ok', '1 failed claim', '1 confirmed blocker or major issue']);
  const ci = [{ label: 'xspeed', repo: 'o/xspeed', pr: 1088, rec: { jobs: [{ status: 'failed' }, { status: 'failed' }, { status: 'passed' }] } }, { label: 'Pro', pr: 436, rec: null }];
  assert.deepEqual(failuresOf({ verdict: 'ok', results: { criteria: [], issues: [] }, ci }), ['2 failed CI jobs (xspeed #1088)']);
});

test('manual results wait for CI on the tested head, and a late failure stays on the dashboard', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-manual-post-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sha = 'a'.repeat(40);
  const members = [{ repo: 'o/r', pr: 8, sha }];
  const calls = [];
  const now = 1000;
  let record = { sha: 'b'.repeat(40), state: 'ready', jobs: [{ status: 'passed' }] };
  const sweep = (at = now) => sweepCiComments({
    dir, now: at, lookup: () => record, finishManual: async (...args) => { calls.push(args); return true; },
    rest: () => assert.fail('the comment editor ran for a manual result'),
  });

  savePending(dir, 'run', { members, manual: true, now });
  await sweep();
  record = { sha, state: 'ready', jobs: [{ status: 'running' }] };
  await sweep();
  assert.deepEqual(calls, [], 'other commits and unfinished CI cannot release a manual result');
  record.jobs[0].status = 'failed';
  await sweep();
  assert.deepEqual(calls.pop(), ['run', members, 'CI failed']);
  assert.deepEqual(fs.readdirSync(dir), []);

  savePending(dir, 'pass', { members, manual: true, now });
  record.jobs[0].status = 'passed';
  await sweep();
  assert.deepEqual(calls.pop(), ['pass', members, null]);
  assert.deepEqual(fs.readdirSync(dir), []);

  savePending(dir, 'timeout', { members, manual: true, now });
  record = null;
  await sweep(now + CI_WAIT_MS);
  assert.deepEqual(calls.pop(), ['timeout', members, 'CI did not finish within four hours']);
});

test('qa-run uses the dashboard launch flag and keeps failed manual reports local', () => {
  const dash = fs.readFileSync(new URL('../bin/qa-dashboard', import.meta.url), 'utf8');
  const run = fs.readFileSync(new URL('../bin/qa-run', import.meta.url), 'utf8');
  assert.match(dash, /manual: manualStart\(next\)/);
  assert.match(dash, /if \(manual\) args.push\('--manual-queue-start'\)/);
  assert.match(run, /const manual = flag\('--manual-queue-start'\)/);
  assert.match(run, /const publishNow = !dryRun && !holdWhy.length && !waitToPost/);
  assert.match(run, /Manual run with failures .*result stays on the dashboard/);
});
