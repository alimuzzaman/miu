import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-pre-'));
const { PAUSES, checked, clearLimits, lastError, limitEnds, limitIn, limitOn, mayAsk, preflightOn, pushed, recordLimit, requeueNotReady, runsOn, stackWhy, usageLimit, waitMark } = await import('../lib/preflight.mjs');
const { holdReason, nextIndex, pick, stackKeys, takeNext } = await import('../lib/queuectl.mjs');
const MIN = 60 * 1000, HOUR = 60 * MIN;
const found = { why: 'w', heads: { 'o/hub#1': 'a', 'o/free#2': 'b' } };
const st = { mode: 'auto', paused: false };

test('the pauses grow, then a person is needed; a push on the pull request or its pair starts the count again', () => {
  let m = null, now = 0;
  for (const p of PAUSES) { m = waitMark(m, found, now); assert.equal(m.next - now, p); assert.equal(m.person, false); now = m.next; }
  assert.equal(now, 2 * HOUR);
  m = waitMark(m, found, now);
  assert.deepEqual([m.person, m.next], [true, null]);
  assert.equal(holdReason({ by: 'person', notReady: m }, st), 'stuck');
  assert.ok(!pushed(m, (k) => found.heads[k]));
  assert.ok(!pushed(m, () => undefined), 'an unknown head is not a push');
  assert.ok(pushed(m, (k) => (k === 'o/free#2' ? 'c' : 'a')));
  assert.equal(waitMark(m, { ...found, heads: { 'o/hub#1': 'new' } }, now).tries, 1);
});

test('an entry that is not ready is passed over until its pause is over', async () => {
  const line = [1, 2, 3].map((pr) => ({ repo: 'o/hub', pr, by: 'person' }));
  const waits = async (q) => { if (q.pr === 3) return null; q.notReady = waitMark(q.notReady, found, 0); return 'w'; };
  const took = await takeNext(line, () => st, { readPr: async () => null, asks: [], waits });
  assert.equal(took.next.pr, 3);
  assert.deepEqual(line.map((q) => q.pr), [1, 2]);
  assert.equal(nextIndex(line, { ...st, now: PAUSES[0] - 1 }), -1);
  assert.equal(nextIndex(line, { ...st, now: PAUSES[0] }), 0);
  assert.equal(holdReason(line[0], { ...st, paused: true }), 'paused');
  assert.equal(pick(line, [{ repo: 'o/hub', pr: 2 }])[0].notReady, undefined, 'a person tries it again');
});

test('what Miu queued by itself asks for two stacks at a time, and one waiting for its turn is not trying', () => {
  const line = [1, 2, 3].map((pr) => ({ repo: 'o/hub', pr, by: 'auto' }));
  for (const q of line) q.notReady = waitMark(null, { ...found, asked: mayAsk(line, q) }, 0);
  assert.deepEqual(line.map((q) => [q.notReady.asked, q.notReady.tries]), [[true, 1], [true, 1], [false, 0]]);
  assert.deepEqual([...stackKeys(line)], ['o/hub#1', 'o/hub#2']);
  assert.ok(mayAsk(line, { by: 'person' }));
  line[0].notReady.person = true;
  assert.ok(mayAsk(line, line[2]), 'one that needs a person makes room');
  assert.deepEqual([...stackKeys(line)], ['o/hub#2']);
  line[1].notReady.person = true; line[1].by = 'person';
  assert.deepEqual([...stackKeys(line)], [], 'a person\'s own entry too');
});

test('a run that found out itself goes back first, and its tries go on', () => {
  const line = [{ repo: 'o/r', pr: 5 }], entry = { repo: 'o/hub', pr: 1, by: 'person', notReady: { ...waitMark(null, found, 0), tries: 4 } };
  assert.equal(requeueNotReady(line, entry, found, 0).notReady.tries, 5);
  assert.deepEqual(line.map((q) => q.pr), [1, 5]);
  assert.equal(requeueNotReady(line, entry, null).notReady, undefined);
  assert.deepEqual(line.map((q) => q.pr), [5, 1], 'at the usage limit: to the back');
});

test('the last error of a run is one line: its error, else its last words', () => {
  assert.equal(lastError("[qa 10:00:00] gather o/r#1\nfile:///x.mjs:3\n    throw new Error('x');\n    ^\n\nError: GitHub 404: Not Found\n    at f (x.mjs:3:9) {\n  status: 404\n}\n\nNode.js v22.1.0\n"), 'Error: GitHub 404: Not Found');
  assert.equal(lastError('[qa 10:00:00] gather o/r#1\nNo test profile for o/r.\n'), 'No test profile for o/r.');
  assert.equal(lastError(`Error: ${'x'.repeat(500)}`).length, 200);
  assert.deepEqual([lastError(null), lastError('')], ['', '']);
});

test('a check that throws or hangs says ready, and is logged', async () => {
  const said = [], log = (m) => said.push(m);
  assert.equal(await checked('x', async () => { throw new Error('down'); }, { log }), null);
  assert.equal(await checked('x', () => new Promise(() => {}), { log, ms: 20 }), null);
  assert.deepEqual(said, ['x could not be checked (down); starting it', 'x could not be checked (no answer in 0.02 s); starting it']);
  assert.ok(preflightOn({}) && !preflightOn({ preflight: false }));
});

test('the stacks: up at the commit, or why not', () => {
  const base = { permanent: true, name: 'base', state: 'following', applied: true }, sha = 'a'.repeat(40);
  const why = (s, dev = base, on = true) => stackWhy([...(s ? [{ key: 'k', name: 'pr-hub-1', ...s }] : []), ...(dev ? [dev] : [])], { key: 'k', sha, on });
  const up = { state: 'following', applied: true, appliedHead: sha };
  assert.equal(why(up), null);
  assert.equal(why({ ...up, failed: true }), null, 'a failed build of another commit changes nothing');
  assert.equal(why({ ...up, appliedHead: null }), null);
  assert.match(why({ ...up, appliedHead: 'b'.repeat(40) }), /^The pr Hub stack pr-hub-1 is not ready: it is at bbbbbbb, not aaaaaaa$/);
  assert.match(why({ state: 'following', failed: true, failedReason: 'exit 1' }), /its last build failed: exit 1/);
  assert.match(why({ state: 'following', applied: false }), /being built/);
  for (const [state, text] of [['waiting', /its turn/], ['adding', /being set up/], ['removing', /being removed/], ['removed', /not up yet/], ['refused', /refused for this branch/], ['failed', /that failed/]]) assert.match(why({ state }), text);
  assert.match(why(null), /not up yet/);
  assert.match(why(up, null), /^The dev Hub stack for dev is not ready/);
  assert.match(why(null, base, false), /off in Settings/);
  assert.equal(why({ ...up, appliedHead: 'old' }, base, false), null, 'nobody looks after it now, so the run finds out');
});

test('the usage limit: found in the CLI\'s own errors, held until it ends, the sign-in changes or a person says so', () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-pre-runs-')), now = Date.parse('2026-12-01T18:00:00');
  const message = 'You’ve hit your usage limit. Visit https://x.test/usage to purchase more credits or try again at Dec 6th, 2026 5:01 AM.';
  const say = (l) => fs.writeFileSync(path.join(runs, 'agent-codex.jsonl'), `${JSON.stringify(l)}\n`);
  say({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: JSON.stringify({ type: 'error', message }) } });
  assert.equal(limitIn(runs), null, 'a page under test that says so is not Miu\'s limit');
  say({ type: 'error', message });
  assert.equal(limitIn(runs), message);
  assert.equal(limitEnds(message, now), Date.parse('2026-12-06T05:01:00'));
  assert.equal(limitEnds('try again at 5:01 AM.', now), Date.parse('2026-12-02T05:01:00'));
  assert.equal(limitEnds('try again at 11:30 PM.', now), Date.parse('2026-12-01T23:30:00'));
  assert.equal(limitEnds('try again in 1 day 3 hours 20 minutes.', now), now + 27 * HOUR + 20 * MIN);
  assert.equal(limitEnds('try again later', now), null);

  recordLimit(runs, 'codex', 'plan', message, now);
  assert.ok(usageLimit(runs, 'codex', 'plan', now + 4 * 24 * HOUR));
  assert.equal(usageLimit(runs, 'codex', 'plan', now + 5 * 24 * HOUR), null);
  assert.equal(usageLimit(runs, 'claude', 'plan', now), null);
  fs.mkdirSync(path.join(process.env.HOME, '.config/miu/codex'), { recursive: true });
  fs.writeFileSync(path.join(process.env.HOME, '.config/miu/codex/auth.json'), '{}');
  assert.equal(usageLimit(runs, 'codex', 'plan', now), null, 'another sign-in');

  let at = now;
  for (const h of [1, 2, 4, 8]) { recordLimit(runs, 'codex', 'plan', 'usage limit', at); assert.ok(usageLimit(runs, 'codex', 'plan', at)); at += h * HOUR; assert.equal(usageLimit(runs, 'codex', 'plan', at), null); }
  recordLimit(runs, 'codex', 'plan', 'usage limit', at);
  assert.ok(usageLimit(runs, 'codex', 'plan', at + 30 * 24 * HOUR), 'then a person');
  clearLimits(runs);
  assert.equal(usageLimit(runs, 'codex', 'plan', at), null);
});

test('a request runs on its own model\'s account, for the dashboard and for its run alike, and only that account\'s limit holds it', () => {
  const both = { claude: 'plan', codex: 'api' };
  assert.deepEqual(runsOn('gpt-6-luna', both), { engine: 'codex', mode: 'api', model: 'gpt-6-luna' });
  assert.deepEqual(runsOn('claude-opus-5-5', {}), { engine: 'claude', mode: 'plan', model: 'claude-opus-5-5' });
  // Auto: the first that is on and signed in; its run is told which.
  for (const [on, ready, engine] of [[both, null, 'claude'], [both, new Set(['codex']), 'codex'], [{ claude: 'off', codex: 'plan' }, null, 'codex'], [both, new Set(), null], [{ claude: 'off', codex: 'off' }, null, null]]) assert.equal(runsOn('auto', on, ready).engine, engine);
  for (const m of ['auto', 'gpt-6-luna', 'claude-opus-5-5']) { const a = runsOn(m, both, new Set(['codex'])); assert.equal(runsOn(a.model).engine, a.engine, m); }

  const runs = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-pre-runs-'));
  recordLimit(runs, 'claude', 'plan', 'usage limit');
  assert.match(limitOn(runs, runsOn('claude-opus-5-5')).why, /usage limit is reached/);
  assert.ok(limitOn(runs, runsOn('claude-opus-5-5')).until > Date.now());
  assert.equal(limitOn(runs, runsOn('gpt-6-luna')), null);
  assert.equal(limitOn(runs, runsOn('claude-opus-5-5', { claude: 'api' })), null, 'another account');
  const line = [{ pr: 1 }, { pr: 2, launch: { model: 'gpt-6-luna' } }], hold = (q) => limitOn(runs, runsOn(q.launch?.model ?? 'claude-opus-5-5'));
  assert.deepEqual(line.map((q) => holdReason(q, { ...st, hold })), ['account', null]);
  assert.equal(nextIndex(line, { ...st, hold }), 1);
});

test('a line saved before the checks starts and waits as it did', () => {
  const line = Array.from({ length: 143 }, (_, i) => ({ repo: `o/r${i % 3}`, pr: i, why: 'new commits', by: i % 24 ? 'auto' : 'person', held: i % 50 === 1, full: false, force: false, note: '', at: i, id: `id-${i}`, ...(i % 28 ? {} : { manual: true }) }));
  const saved = JSON.stringify(line);
  for (const mode of ['auto', 'manual']) for (const q of line) assert.equal(holdReason(q, { mode, paused: false }), q.held ? 'held' : mode === 'manual' && q.by === 'auto' ? 'manual' : null);
  assert.deepEqual([...stackKeys(line)], line.filter((q) => q.by === 'person').map((q) => `${q.repo}#${q.pr}`));
  assert.equal(JSON.stringify(line), saved);
});
