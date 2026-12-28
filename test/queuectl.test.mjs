import test from 'node:test';
import assert from 'node:assert/strict';
import { modeOf, holdReason, leftOut, nextIndex, pick, dismissal, labelDismissed, labelOf, labelGone, takeNext, pairCandidates, pairCovered, stackKeys, stackWaited, requeueWaited, stackHold, stackComing, STACK_HOLD_MS, parallelOf, MAX_PARALLEL, freeLane, besideReason, requeueBeside } from '../lib/queuectl.mjs';

const auto = { mode: 'auto', paused: false };
const manual = { mode: 'manual', paused: false };

test('auto-test on is auto mode, off is manual', () => {
  assert.equal(modeOf({ autoTest: true }), 'auto');
  assert.equal(modeOf({}), 'auto');
  assert.equal(modeOf({ autoTest: false }), 'manual');
});

test('auto mode starts what Miu queued; manual mode starts only a person\'s pick', () => {
  const line = [{ repo: 'a/b', pr: 1, by: 'auto' }, { repo: 'a/b', pr: 2, by: 'github' }, { repo: 'a/b', pr: 3, by: 'person' }, { repo: 'a/b', pr: 4 }];
  assert.equal(nextIndex(line, auto), 0);
  assert.equal(nextIndex(line, manual), 2, 'a label or /miu comment waits in manual mode, like Miu\'s own scan');
  assert.equal(holdReason(line[0], manual), 'manual');
  assert.equal(holdReason(line[1], manual), 'manual', 'the label scan\'s entries do not start on their own in manual mode');
  assert.equal(holdReason(line[1], auto), null);
  assert.equal(holdReason(line[2], manual), null);
  assert.equal(holdReason(line[3], manual), null, 'an entry saved before "by" existed was asked for (auto-test off queued nothing)');
});

test('paused starts nothing, a person\'s pick included; a held entry waits in either mode', () => {
  const line = [{ repo: 'a/b', pr: 1, by: 'person', held: true }, { repo: 'a/b', pr: 2, by: 'person' }];
  assert.equal(nextIndex(line, { ...auto, paused: true }), -1);
  assert.equal(holdReason(line[1], { ...manual, paused: true }), 'paused');
  assert.equal(nextIndex(line, auto), 1);
  assert.equal(holdReason(line[0], auto), 'held');
});

test('pick puts the chosen pull requests first, in order, as a person\'s, and releases a held one', () => {
  const line = [{ repo: 'a/b', pr: 1, by: 'auto' }, { repo: 'a/b', pr: 2, by: 'auto', held: true }, { repo: 'a/b', pr: 3, by: 'auto' }];
  const front = pick(line, [{ repo: 'a/b', pr: 3 }, { repo: 'a/b', pr: 2 }, { repo: 'a/b', pr: 9 }, { repo: 'a/b', pr: 3 }], { full: true, now: 5 });
  assert.deepEqual(line.map((q) => q.pr), [3, 2, 9, 1]);
  assert.equal(front.length, 3);
  assert.ok(front.every((q) => q.by === 'person' && q.held === false && q.full === true));
  assert.equal(line[2].at, 5);
  assert.equal(nextIndex(line, manual), 0);
});

test('a person removing a waiting entry keeps it out at this commit: Miu\'s own and a label\'s', () => {
  assert.deepEqual(dismissal({ by: 'auto' }, 'h1'), { baseline: 'h1' });
  assert.deepEqual(dismissal({ by: 'github' }, 'h1'), { baseline: 'h1', label: 'h1' }, 'the label stays on the PR, so the label scan must skip it');
  assert.equal(dismissal({ by: 'person' }, 'h1'), null);
  assert.equal(dismissal({ by: 'github' }, undefined), null);
  const cfg = { labelDismissed: { 'a/b#2': 'h1' } };
  assert.equal(labelDismissed(cfg, 'a/b#2', 'h1'), true);
  assert.equal(labelDismissed(cfg, 'a/b#2', 'h2'), false, 'a new commit asks again');
  assert.equal(labelDismissed({}, 'a/b#2', 'h1'), false);
});

const asks = ['Needs Testing', 'Needs Re-Test'];
const st = () => auto;

test('a label\'s entry whose label came off while it waited is dropped, and the next one starts', async () => {
  const line = [
    { repo: 'a/b', pr: 822, why: 'labelled Needs Re-Test', by: 'github', label: 'Needs Re-Test' },
    { repo: 'a/b', pr: 831, why: 'labelled Needs Re-Test', by: 'github', label: 'Needs Re-Test' },
  ];
  const now = { 822: { state: 'OPEN', labels: ['Miu Tested'] }, 831: { state: 'OPEN', labels: ['Needs Re-Test'] } };
  const read = [];
  const took = await takeNext(line, st, { readPr: async (repo, pr) => { read.push(pr); return now[pr]; }, asks });
  assert.deepEqual(read, [822, 831]);
  assert.equal(took.next.pr, 831, 'the PR that still asks starts');
  assert.deepEqual(took.dropped.map((d) => [d.pr, d.dropWhy]), [[822, 'label removed while queued']]);
  assert.equal(line.length, 0, 'both left the line: one dropped, one started');
});

test('a label\'s entry whose label is still there starts', async () => {
  const line = [{ repo: 'a/b', pr: 7, why: 'labelled Needs Testing', by: 'github', label: 'Needs Testing' }];
  const took = await takeNext(line, st, { readPr: async () => ({ state: 'OPEN', labels: [{ name: 'Needs Testing' }] }), asks });
  assert.equal(took.next.pr, 7);
  assert.deepEqual(took.dropped, []);
});

test('a closed PR\'s label entry goes; an unreadable PR starts as before', async () => {
  const closed = [{ repo: 'a/b', pr: 1, by: 'github', label: 'Needs Testing', why: 'labelled Needs Testing' }];
  const t1 = await takeNext(closed, st, { readPr: async () => ({ state: 'CLOSED', labels: ['Needs Testing'] }), asks });
  assert.equal(t1.next, null);
  assert.equal(t1.dropped[0].dropWhy, 'closed while queued');
  const logs = [];
  const unread = [{ repo: 'a/b', pr: 2, by: 'github', label: 'Needs Testing', why: 'labelled Needs Testing' }];
  const t2 = await takeNext(unread, st, { readPr: async () => { throw new Error('GitHub 502'); }, asks, log: (m) => logs.push(m) });
  assert.equal(t2.next.pr, 2);
  assert.match(logs[0], /unread \(GitHub 502\); starting it/);
});

test('the rules decide on what GitHub says last, and an entry it cannot read keeps its place while the next starts', async () => {
  const titles = { 1: 'ready', 2: 'ready', 3: 'ready' }, order = [];
  const line = [1, 2, 3].map((pr) => ({ repo: 'a/b', pr, by: 'github', why: '/miu from x' }));
  const took = await takeNext(line, () => ({ ...st(), skips: (q) => titles[q.pr] !== 'ready' }), {
    readPr: async () => null, asks, waits: async (q) => { order.push(`waits ${q.pr}`); return null; },
    reread: async (q) => { order.push(`reread ${q.pr}`); if (q.pr === 1) titles[1] = 'WIP'; if (q.pr === 2) throw new Error('GitHub 502'); },
  });
  assert.equal(took.next.pr, 3);
  assert.deepEqual(line.map((q) => q.pr), [1, 2], 'both keep their places');
  assert.deepEqual(order, ['waits 1', 'reread 1', 'waits 2', 'reread 2', 'waits 3', 'reread 3']);
});

test('what the last read says ends an entry too: its label came off, or its PR closed', async () => {
  const label = 'Needs Testing', open = { state: 'OPEN', labels: [label] };
  const line = [{ repo: 'a/b', pr: 1, by: 'github', label }, { repo: 'a/b', pr: 2, by: 'github', why: '/miu from x' }, { repo: 'a/b', pr: 3, by: 'github', label }];
  const now = { 1: { state: 'OPEN', labels: [] }, 2: { state: 'CLOSED', labels: [] }, 3: open };
  const took = await takeNext(line, st, { readPr: async () => open, asks, reread: async (q) => now[q.pr] });
  assert.equal(took.next.pr, 3);
  assert.deepEqual(took.dropped.map((d) => [d.pr, d.dropWhy]), [[1, 'label removed while queued'], [2, 'closed while queued']]);
});

test('a person\'s pick, a /miu comment and Miu\'s own scan are not checked against labels', async () => {
  let reads = 0;
  const readPr = async () => { reads += 1; return { state: 'OPEN', labels: [] }; };
  for (const q of [
    { repo: 'a/b', pr: 1, by: 'person', label: 'Needs Testing', why: 'labelled Needs Testing' },
    { repo: 'a/b', pr: 2, by: 'github', label: null, why: 'labelled Needs Testing' },
    { repo: 'a/b', pr: 3, by: 'github', why: '/miu from someone' },
    { repo: 'a/b', pr: 4, by: 'auto', why: 'new commits' },
  ]) {
    const took = await takeNext([q], st, { readPr, asks });
    assert.equal(took.next?.pr, q.pr, `entry ${q.pr} starts`);
  }
  assert.equal(reads, 0, 'no GitHub read for entries no label decides');
});

test('an entry saved before q.label existed is a label\'s entry by its why', () => {
  assert.equal(labelOf({ by: 'github', why: 'labelled Needs Re-Test' }), 'Needs Re-Test');
  assert.equal(labelOf({ by: 'github', why: '/miu from x' }), null);
  assert.equal(labelOf({ by: 'github', why: 'labelled Needs Re-Test', label: null }), null, 'a /miu comment or a person cleared it');
  assert.equal(labelGone({ by: 'github', why: 'labelled Needs Re-Test' }, { state: 'OPEN', labels: [] }, asks), 'label removed while queued');
});

test('a run that started meanwhile stops the pick before anything leaves the line', async () => {
  let running = false;
  const line = [{ repo: 'a/b', pr: 9, by: 'github', label: 'Needs Testing', why: 'labelled Needs Testing' }];
  const took = await takeNext(line, st, { readPr: async () => { running = true; return { state: 'OPEN', labels: ['Needs Testing'] }; }, asks, busy: () => running });
  assert.equal(took.next, null);
  assert.equal(line.length, 1, 'it keeps its place for the next pump');
});

test('a pause, a hold or a limit that comes during any check stops the entry it was for', async () => {
  const label = { by: 'github', label: 'Needs Testing', why: 'labelled Needs Testing' };
  for (const during of ['beside', 'readPr', 'covered', 'waits']) {
    for (const [what, change] of Object.entries({ paused: (s) => { s.paused = true; }, held: (s, line) => { line[0].held = true; }, account: (s) => { s.hold = (q) => q.pr === 9; } })) {
      const line = [{ repo: 'a/b', pr: 9, ...label }, { repo: 'a/b', pr: 10, ...label }], now = { mode: 'auto', paused: false };
      const at = (name, answer) => async (x, pr) => { if (name === during && (x.pr ?? pr) === 9) { await null; change(now, line); } return answer; };
      const took = await takeNext(line, () => now, { asks, readPr: at('readPr', { state: 'OPEN', labels: ['Needs Testing'] }), beside: at('beside', null), covered: at('covered', null), waits: at('waits', null) });
      assert.equal(took.next?.pr, what === 'paused' ? undefined : 10, `${what} during ${during}`);
      assert.deepEqual([line[0].pr, line.length, took.dropped], [9, what === 'paused' ? 2 : 1, []], 'it keeps its place');
    }
  }
});

test('a stack goes to the live run, its pair and what a person queued', () => {
  const queue = [
    { repo: 'a/free', pr: 1, by: 'person', why: 'asked from the dashboard' },
    { repo: 'a/free', pr: 2, by: 'auto', why: 'new commits' },
    { repo: 'a/pro', pr: 3, by: 'github', why: 'labelled Needs Testing', label: 'Needs Testing' },
    { repo: 'a/hub', pr: 4, by: 'github', why: '/miu from x' },
  ];
  // The terminal and the dashboard's Start pick the entry, which makes it a person's.
  pick(queue, [{ repo: 'a/free', pr: 5 }]);
  const keys = stackKeys(queue, ['a/free#9', 'a/pro#10']);
  assert.deepEqual([...keys].sort(), ['a/free#1', 'a/free#5', 'a/free#9', 'a/pro#10']);
});

test('auto-queued entries waiting for a person get no stack', () => {
  const queue = Array.from({ length: 24 }, (_, i) => ({ repo: 'a/free', pr: 100 + i, by: 'auto', why: 'new commits' }));
  assert.equal(stackKeys(queue, []).size, 0, 'no live run, nothing a person asked for: no stacks');
  assert.deepEqual([...stackKeys(queue, ['a/free#100'])], ['a/free#100'], 'only the live run, even when it is also in the line');
});

test('a run that waited for its test stack is found by the stack name it waited for', () => {
  assert.deepEqual(stackWaited(['The pr Hub stack pr-hub-276 is not ready: no test stack: Being removed: 48 hours after the verdict with no new commits.']), ['pr-hub-276']);
  assert.deepEqual(stackWaited(['rexenv is not ready: x', 'The dev Hub stack pr-hub-base is not ready: building']), ['pr-hub-base']);
  assert.deepEqual(stackWaited(['The pr Hub stack pr-hub-276 is not ready: x', 'The dev Hub stack pr-hub-base is not ready: y']), ['pr-hub-276', 'pr-hub-base'], 'both sides');
  assert.deepEqual(stackWaited(['rexenv is not ready: x']), []);
  assert.deepEqual(stackWaited(undefined), []);
});

// 2026-11-22: #696 went into waiting on pr-hub-276 and exited; the dashboard
// took that as a free slot and started #276, a person's later entry.
test('a waiting run keeps its turn: it goes first and nothing else starts while its stack comes', () => {
  const t = Date.UTC(2026, 10, 22, 9, 25);
  const queue = [{ repo: 'WPDevelopers/xspeed-hub', pr: 276, by: 'person' }];
  requeueWaited(queue, { repo: 'WPDevelopers/xspeed', pr: 696, by: 'person' }, 'pr-hub-276', t);
  assert.deepEqual(queue.map((q) => q.pr), [696, 276]);
  assert.equal(nextIndex(queue, auto), 0, 'once it may start, the waited run starts first');
  const stack = { name: 'pr-hub-276', state: 'adding' };
  const of = (name) => (name === stack.name ? stack : null);
  assert.match(stackHold(queue, of, t + 60_000), /696 keeps its turn/);
  stack.state = 'following'; stack.applied = false;
  assert.match(stackHold(queue, of, t + 120_000) ?? '', /keeps its turn/, 'still building');
  // Its stack is wanted while it waits, even if Miu queued it by itself.
  queue[0].by = 'auto';
  assert.ok(stackKeys(queue).has('WPDevelopers/xspeed#696'));
  stack.applied = true;
  assert.equal(stackHold(queue, of, t + 180_000), null, 'ready: the hold ends');
  assert.equal(queue[0].stackWait, undefined, 'and its mark goes');
  assert.ok(!stackKeys(queue).has('WPDevelopers/xspeed#696'), 'an auto entry no longer pins a stack once its hold ends');
});

test('a hold ends when the stack cannot come, or after an hour', () => {
  const t = Date.UTC(2026, 10, 22, 9, 25);
  for (const s of [null, { state: 'refused' }, { state: 'failed' }, { state: 'following', applied: false, failed: true }]) {
    const q = [];
    requeueWaited(q, { repo: 'a/b', pr: 1 }, 'pr-hub-1', t);
    assert.equal(stackHold(q, () => s, t + 1000), null, JSON.stringify(s));
  }
  const q = [];
  requeueWaited(q, { repo: 'a/b', pr: 1 }, 'pr-hub-1', t);
  assert.ok(stackHold(q, () => ({ state: 'adding' }), t + STACK_HOLD_MS - 1));
  assert.equal(stackHold(q, () => ({ state: 'adding' }), t + STACK_HOLD_MS), null);
});

test('requeueing moves an entry already in line instead of adding a second', () => {
  const queue = [{ repo: 'a/b', pr: 2 }, { repo: 'a/b', pr: 1, why: 'x', held: true }];
  requeueWaited(queue, { repo: 'a/b', pr: 1 }, 'pr-hub-1', 0);
  assert.deepEqual(queue.map((q) => q.pr), [1, 2]);
  assert.equal(queue[0].why, 'x');
  assert.equal(queue[0].held, false);
});

// Sol review 2026-11-22: a stack that never comes must not hold the line for
// ever, by an hour granted again on each retry or by retries with no hold.
test('the hour counts from the first wait: a run that waits again after it goes to the back', () => {
  const t = 0;
  const adding = () => ({ state: 'adding' });
  const queue = [{ repo: 'a/b', pr: 2 }];
  const first = requeueWaited(queue, { repo: 'a/b', pr: 1 }, ['pr-hub-1'], t, adding);
  assert.equal(first.deferred, false);
  assert.equal(stackHold(queue, adding, t + STACK_HOLD_MS), null, 'the hour is up');
  // It starts again (the pump keeps waitedSince on the entry it starts from) and waits again.
  const { stackWait, ...entry } = queue.shift();
  const again = requeueWaited(queue, entry, ['pr-hub-1'], t + STACK_HOLD_MS + 1000, adding);
  assert.equal(again.deferred, true);
  assert.deepEqual(queue.map((q) => q.pr), [2, 1], 'the next PR starts');
  assert.equal(queue[1].stackWait, undefined);
  assert.equal(queue[1].waitedSince, undefined, 'its next turn may wait an hour again');
});

test('a run whose stack cannot come goes to the back instead of holding the line', () => {
  for (const s of [null, { state: 'refused' }, { state: 'failed' }, { state: 'following', applied: false, failed: true }]) {
    const queue = [{ repo: 'a/b', pr: 2 }];
    const r = requeueWaited(queue, { repo: 'a/b', pr: 1 }, ['pr-hub-1'], 0, () => s);
    assert.equal(r.deferred, true, JSON.stringify(s));
    assert.deepEqual(queue.map((q) => q.pr), [2, 1]);
    assert.equal(stackHold(queue, () => s, 1), null);
  }
});

test('the hold lasts until every stack the run waited for is ready, at the head it was asked for', () => {
  const st = { 'pr-hub-1': { state: 'following', applied: true, head: 'b', appliedHead: 'a' }, 'pr-hub-base': { state: 'adding' } };
  const of = (n) => st[n] ?? null;
  const queue = [];
  requeueWaited(queue, { repo: 'a/b', pr: 1 }, ['pr-hub-1', 'pr-hub-base'], 0, of);
  assert.match(stackHold(queue, of, 1), /pr-hub-1 and pr-hub-base/, 'an older commit applied is not ready');
  st['pr-hub-1'].appliedHead = 'b';
  assert.match(stackHold(queue, of, 2), /pr-hub-base/, 'the dev stack still builds');
  st['pr-hub-base'] = { state: 'following', applied: true, head: null, appliedHead: null };
  assert.equal(stackHold(queue, of, 3), null);
  assert.equal(stackComing({ state: 'following', applied: true }), false);
  assert.equal(stackComing({ state: 'removed' }), false);
});

test('an old mark with one name still holds', () => {
  const queue = [{ repo: 'a/b', pr: 1, stackWait: { name: 'pr-hub-1', until: 10 } }];
  assert.ok(stackHold(queue, () => ({ state: 'adding' }), 1));
});

// The CFE set, 2026-11-22: a person queued Hub #643, Free #896 and Pro #366;
// the Hub run tested all three, and #896 then started again on the same heads.
const cfeRun = { name: 'xspeed-hub-643-r3', key: 'o/hub#643', doneAt: 2000, members: [
  { key: 'o/hub#643', sha: 'h3', verdict: 'ok' }, { key: 'o/free#896', sha: 'f3', verdict: 'ok' }, { key: 'o/pro#366', sha: 'p3', verdict: 'ok' }] };
const atRun = { 'o/hub#643': 'h3', 'o/free#896': 'f3', 'o/pro#366': 'p3' };
const headsAt = (over = {}) => (k) => ({ ...atRun, ...over })[k];

test('a PR its pair\'s finished run tested at every head does not start again; the next one does', async () => {
  const line = [
    { repo: 'o/free', pr: 896, by: 'person', at: 1000 },
    { repo: 'o/pro', pr: 366, by: 'person', at: 1000 },
    { repo: 'o/other', pr: 5, by: 'person', at: 1000 },
  ];
  const covered = async (q) => pairCovered(q, headsAt(), [cfeRun]);
  const took = await takeNext(line, st, { readPr: async () => null, asks, covered });
  assert.equal(took.next.pr, 5);
  assert.deepEqual(took.dropped.map((d) => [d.pr, d.dropWhy]), [[896, 'xspeed-hub-643-r3'], [366, 'xspeed-hub-643-r3']]);
  assert.equal(line.length, 0);
});

test('a pair run does not cover a moved head or partner, a full, forced or noted re-run, its own PR, an inconclusive member, or a later entry', () => {
  const q = { repo: 'o/free', pr: 896, at: 1000 };
  assert.equal(pairCovered(q, headsAt(), [cfeRun]), 'xspeed-hub-643-r3');
  assert.equal(pairCovered({ ...q, repo: 'O/Free' }, headsAt(), [cfeRun]), 'xspeed-hub-643-r3', 'repo names compare without case');
  assert.equal(pairCovered(q, headsAt({ 'o/free#896': 'f4' }), [cfeRun]), null, 'new commits on the PR');
  assert.equal(pairCovered(q, headsAt({ 'o/hub#643': 'h4' }), [cfeRun]), null, 'a partner moved: tested against its old commit');
  assert.equal(pairCovered(q, headsAt({ 'o/pro#366': undefined }), [cfeRun]), null, 'a partner head unknown');
  assert.equal(pairCovered({ ...q, full: true }, headsAt(), [cfeRun]), null);
  assert.equal(pairCovered({ ...q, force: true }, headsAt(), [cfeRun]), null);
  assert.equal(pairCovered({ ...q, note: 'check the expiry banner' }, headsAt(), [cfeRun]), null, 'a /miu note the run never read');
  assert.equal(pairCovered({ ...q, at: 3000 }, headsAt(), [cfeRun]), null, 'queued after the pair run finished: a person wants it again');
  assert.equal(pairCovered({ repo: 'o/hub', pr: 643, at: 1000 }, headsAt(), [cfeRun]), null, 'the run of the PR itself is not a pair cover');
  const unsure = { ...cfeRun, members: cfeRun.members.map((m) => ({ ...m, verdict: 'inconclusive' })) };
  assert.equal(pairCovered(q, headsAt(), [unsure]), null);
  assert.deepEqual(pairCandidates({ ...q, at: 3000 }, [cfeRun]), [], 'no candidate, so no GitHub reads');
});

test('a failing pair check starts the entry, as an unreadable label does', async () => {
  const line = [{ repo: 'o/free', pr: 896, by: 'person', at: 1000 }];
  const took = await takeNext(line, st, { readPr: async () => null, asks, covered: async () => { throw new Error('GitHub down'); } });
  assert.equal(took.next.pr, 896);
});

test('tests at once: one unless a person set more, and each run gets a free lane', () => {
  assert.equal(parallelOf({}), 1);
  assert.equal(parallelOf({ parallel: 2 }), 2);
  assert.equal(parallelOf({ parallel: 9 }), MAX_PARALLEL);
  assert.equal(parallelOf({ parallel: 0 }), 1);
  assert.equal(parallelOf({ parallel: '2' }), 1);
  assert.equal(parallelOf({ testParallel: 2 }), 2, 'the setting\'s earlier name');
  assert.equal(parallelOf({ testParallel: 2, parallel: 1 }), 1);
  assert.equal(freeLane([]), '');
  assert.equal(freeLane(['']), '2');
  assert.equal(freeLane(['2']), '', 'the first run ended: the main lane is free again');
  assert.equal(freeLane(['', '2'], 3), '3');
  assert.equal(freeLane(['', '2'], 2), null, 'an isolated RexEnv has two lanes');
  assert.equal(freeLane(['', '2', '3'], 3), null);
});

test('what cannot run beside a run: its own pull requests, or a second app test', () => {
  const isHub = (k) => k.startsWith('o/hub#');
  const free = [{ name: 'r1', keys: ['o/free#1', 'o/pro#2'] }], hub = [{ name: 'r2', keys: ['o/free#3', 'o/hub#4'] }];
  assert.equal(besideReason(['o/free#9'], [], isHub), null);
  assert.equal(besideReason(['o/free#9'], free, isHub), null);
  assert.equal(besideReason(['o/hub#9'], free, isHub), null, 'one Hub test beside a plugin test');
  assert.match(besideReason(['O/Pro#2'], free, isHub), /r1 is testing O\/Pro#2/);
  assert.match(besideReason(['o/free#9', 'o/pro#2'], free, isHub), /r1 is testing/, 'a partner counts');
  assert.match(besideReason(['o/hub#9'], hub, isHub), /only one app test/);
  assert.match(besideReason(['o/pro#8', 'o/hub#9'], hub, isHub), /only one app test/, 'a plugin PR paired with a Hub PR too');
  assert.match(besideReason(null, free, isHub), /could not be read/);
  assert.equal(besideReason(null, [], isHub), null, 'alone, an unread pair does not matter');
});

test('an entry that cannot run beside the others keeps its place, and the next one starts', async () => {
  const line = [{ repo: 'o/hub', pr: 1, by: 'person' }, { repo: 'o/free', pr: 2, by: 'person' }, { repo: 'o/free', pr: 3, by: 'person' }];
  const beside = async (q) => (q.repo === 'o/hub' ? 'busy' : null);
  const took = await takeNext(line, st, { readPr: async () => null, asks, beside });
  assert.equal(took.next.pr, 2);
  assert.deepEqual(line.map((q) => q.pr), [1, 3]);
  const none = await takeNext(line, st, { readPr: async () => null, asks, beside: async () => 'busy' });
  assert.equal(none.next, null);
  assert.deepEqual(line.map((q) => q.pr), [1, 3]);
});

test('a run that found its place taken goes back first in line, and to the back after three tries', () => {
  const line = [{ repo: 'o/r', pr: 5 }];
  let q = { repo: 'o/r', pr: 1, by: 'person' };
  for (let i = 0; i < 3; i++) { q = requeueBeside(line, q); assert.equal(line[0].pr, 1); line.shift(); }
  requeueBeside(line, q);
  assert.deepEqual(line.map((x) => x.pr), [5, 1]);
});

test('what the rules leave out waits for a person when they decide for every request', () => {
  const skips = (q) => q.pr === 2, st = { mode: 'auto', paused: false };
  for (const by of ['auto', 'github']) {
    assert.equal(holdReason({ repo: 'a/b', pr: 2, by }, { ...st, skips }), 'rule', by);
    assert.equal(holdReason({ repo: 'a/b', pr: 1, by }, { ...st, skips }), null, by);
    assert.equal(holdReason({ repo: 'a/b', pr: 2, by }, st), null, by);
  }
  assert.equal(holdReason({ repo: 'a/b', pr: 2, by: 'person' }, { ...st, skips }), null);
  assert.equal(holdReason({ repo: 'a/b', pr: 2 }, { ...st, skips }), 'rule', 'an old entry that does not say who queued it');
  assert.equal(leftOut({ repo: 'a/b', pr: 2, by: 'github', held: true }, skips), true, 'also when something else holds it');
  assert.equal(nextIndex([{ repo: 'a/b', pr: 2, by: 'github' }, { repo: 'a/b', pr: 1, by: 'auto' }], { ...st, skips }), 1);
});

test('an automatic entry approved while waiting gives its turn to the next PR', async () => {
  const line = [1307, 1239].map((pr) => ({ repo: 'a/b', pr, by: 'auto', why: 'new commits' }));
  const humanOk = ['Tested & Ready For Merge'];
  const took = await takeNext(line, st, { asks, humanOk, reread: async (q) => ({
    state: 'OPEN', labels: q.pr === 1307 ? humanOk : [],
  }) });
  assert.equal(took.next.pr, 1239);
  assert.deepEqual(took.dropped.map((q) => q.pr), [1307]);
});

test('an unread approval waits, a custom approval protects old queue entries, and a requested retest runs', async () => {
  const line = [{ pr: 1, by: 'auto' }, { pr: 2 }, { pr: 3, by: 'github', label: 'Needs Re-Test' }];
  const now = { state: 'OPEN', labels: [{ name: 'Approved' }, { name: 'Needs Re-Test' }] };
  const took = await takeNext(line, st, { asks, humanOk: ['Approved'], readPr: async () => now,
    reread: async (q) => q.pr === 1 ? { state: 'OPEN' } : now });
  assert.equal(took.next.pr, 3);
  assert.deepEqual(took.dropped.map((q) => q.pr), [2]);
  assert.deepEqual(line.map((q) => q.pr), [1]);
});
