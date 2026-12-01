import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { waitApplied, prepareHubStacks, dropSessions, expectedHeads, prStackName, signInsFor } from '../lib/hubstack.mjs';
import { stackBlocked } from '../lib/queuectl.mjs';

const clock = () => { let t = Date.UTC(2026, 10, 17, 7); return { now: () => t, sleep: async (ms) => { t += ms; } }; };
const status = (applied, extra = {}) => ({ code: 0, out: JSON.stringify({ ok: true, follows: [{ applied, ...extra }] }) });
// The worker's wp-session answer for a stack (lib/wpsession.mjs), signatures only.
const wpAnswer = (stack) => ({ code: 0, out: JSON.stringify({ ok: true, host: `wp-${stack}.xspeedcdn.online`, login: 'miu-qa', expires: 1795100000,
  cookies: [{ name: `wordpress_logged_in_${'0'.repeat(32)}`, path: '/', sig: 'c'.repeat(64) }] }) });

test('the pr side waits for the PR head and each partner head; the dev side for any build', () => {
  assert.deepEqual(expectedHeads({ selfRole: 'hub', sha: 'h1' }), { hub: 'h1' });
  assert.deepEqual(expectedHeads({ selfRole: 'free', sha: 'f1', partners: { hub: { number: 9, headRefOid: 'h9' } } }), { free: 'f1', hub: 'h9' });
  assert.equal(prStackName({ selfRole: 'hub', pr: 621 }), 'pr-hub-621');
  assert.equal(prStackName({ selfRole: 'free', pr: 21, partners: { hub: { number: 88 } } }), 'pr-hub-88');
});

test('waitApplied: waits through an older commit, stops at a failed build of this one, and times out', async () => {
  const c = clock();
  const seq = [status({ hub: 'old' }), status(null, { attempt: { status: 'running' } }), status({ hub: 'new', free: 'f' })];
  const ok = await waitApplied({ run: async () => seq.shift() ?? seq.at(-1), name: 'pr-hub-9', want: { hub: 'new' }, ...c });
  assert.equal(ok.ok, true);
  const failed = await waitApplied({ run: async () => status({ hub: 'old' }, { failed_heads: { hub: 'new' }, attempt: { status: 'failed', reason: 'stack_apply_failed: exit 1', heads: { hub: 'new' } }, last_check: { reason: 'waiting_after_failure' } }), name: 'pr-hub-9', want: { hub: 'new' }, ...c });
  assert.equal(failed.ok, false);
  assert.match(failed.why, /build of this commit failed: stack_apply_failed/);
  const late = await waitApplied({ run: async () => status({ hub: 'old' }), name: 'pr-hub-9', want: { hub: 'new' }, timeoutMs: 5 * 60 * 1000, ...c });
  assert.equal(late.ok, false);
  assert.match(late.why, /did not reach this commit in time \(at hub old/);
});

test('prepareHubStacks writes both sides, signs in through the helper, and dropSessions removes the states', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-hubstack-'));
  const calls = [];
  const run = async (args) => {
    if (args[0] === 'wp-session') return wpAnswer(args[1]);
    calls.push(args.join(' '));
    if (args[0] === 'status') return status(args[1] === 'pr-hub-base' ? { hub: 'devsha', free: 'a', pro: 'b' } : { hub: 'h1', free: 'a', pro: 'b' });
    if (args[0] === 'ports') return { code: 0, out: JSON.stringify({ ok: true, slug: args[1], created_at: '2026-11-17T07:00:00Z', copy_id: 'c1', ports: { mailpit: args[1] === 'pr-hub-base' ? 18101 : 18102 } }) };
    return { code: 1, out: '' };
  };
  const signed = [];
  const signin = async (args) => {
    signed.push(args);
    const at = (k) => args[args.indexOf(k) + 1];
    for (const k of ['--admin-out', '--app-out']) if (args.includes(k)) fs.writeFileSync(at(k), '{}', { mode: 0o600 });
    return { code: 0, out: JSON.stringify({ ok: true, stack: at('--stack'), enrolled: true }) };
  };
  const { hubs, infra } = await prepareHubStacks({ run, signin, selfRole: 'hub', pr: 621, sha: 'h1', runDir, runsDir: runDir, ...clock() });
  assert.deepEqual(infra, []);
  assert.equal(hubs.pr.stack, 'pr-hub-621');
  assert.equal(hubs.pr.admin, 'https://admin-pr-hub-621.xspeedcdn.online');
  assert.equal(hubs.dev.stack, 'pr-hub-base');
  assert.equal(hubs.dev.commit, 'devsha');
  assert.ok(fs.existsSync(hubs.pr.admin_state) && fs.existsSync(hubs.dev.app_state));
  assert.ok(signed.some((a) => a.includes('2026-11-17T07:00:00Z/c1') && a.includes('18102')), 'incarnation and Mailpit port from ports');
  assert.equal(fs.statSync(path.join(runDir, 'private')).mode & 0o777, 0o700);
  const ended = [];
  assert.deepEqual(dropSessions(runDir, { endWp: (stack) => { ended.push(stack); return true; } }), []);
  assert.deepEqual(ended.sort(), ['pr-hub-621', 'pr-hub-base'], 'each stack\'s wp-admin session is ended');
  assert.equal(fs.existsSync(path.join(runDir, 'private')), false);
});

test('a stack that is not ready blocks the run; a failed sign-in leaves the states null and says why', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-hubstack-'));
  const run = async (args) => {
    if (args[0] === 'wp-session') return wpAnswer(args[1]);
    if (args[0] === 'status') return args[1] === 'pr-hub-base' ? status({ hub: 'd' }) : status({ hub: 'old' });
    return { code: 0, out: JSON.stringify({ ok: true, created_at: 'x', copy_id: 'y', ports: { mailpit: 18100 } }) };
  };
  const signin = async () => ({ code: 1, out: JSON.stringify({ ok: false, error: 'hub sign-in: link answered 429 rate_limited' }) });
  // One clock for both sides: a sleep lets the other side use its answer before time moves.
  const c = clock();
  const { hubs, infra } = await prepareHubStacks({ run, signin, selfRole: 'hub', pr: 7, sha: 'new', runDir, runsDir: runDir, timeoutMs: 60_000, now: c.now, sleep: async (ms) => { await new Promise(setImmediate); await c.sleep(ms); } });
  assert.ok(infra.some((i) => i.blocking && /pr Hub stack pr-hub-7 is not ready/.test(i.what)));
  assert.equal(hubs.dev.admin_state, null);
  assert.ok(infra.some((i) => !i.blocking && /could not sign in to pr-hub-base admin: hub sign-in: link answered 429/.test(i.what)));
});

test('no stack coming: a refused plan or a missing follow ends the wait at once', async () => {
  const c = clock();
  let asked = 0;
  const notFound = async () => { asked++; return { code: 1, out: '{"ok":false,"code":"follow_not_found"}' }; };
  const r1 = await waitApplied({ run: notFound, name: 'pr-hub-7', want: { hub: 'x' }, ...c });
  assert.equal(r1.ok, false);
  assert.match(r1.why, /no test stack follows it/);
  assert.equal(asked, 1);
  const r2 = await waitApplied({ run: notFound, name: 'pr-hub-7', want: { hub: 'x' }, planned: { state: 'refused', why: 'fork' }, ...c });
  assert.match(r2.why, /no test stack: .*fork/);
  assert.equal(asked, 1, 'not even asked');
  const queued = await waitApplied({ run: notFound, name: 'pr-hub-7', want: { hub: 'x' }, planned: { state: 'waiting' }, timeoutMs: 3 * 60 * 1000, ...c });
  assert.match(queued.why, /in time/, 'a stack the dashboard is about to add is waited for');
});

test('the staff console is signed in to only when the pull request touches it (the Hub caps staff links at 5 an hour)', async () => {
  assert.deepEqual(signInsFor({ hub: true, admin: false }), { admin: false, app: true });
  assert.deepEqual(signInsFor({ admin: true }), { admin: true, app: true });
  assert.deepEqual(signInsFor({ hub: true }), { admin: true, app: true }, 'a profile with no admin area always signs in to the console');
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-hubstack-'));
  const run = async (args) => {
    if (args[0] === 'wp-session') return wpAnswer(args[1]);
    if (args[0] === 'status') return status(args[1] === 'pr-hub-base' ? { hub: 'd' } : { hub: 'h1' });
    return { code: 0, out: JSON.stringify({ ok: true, created_at: 'x', copy_id: 'y', ports: { mailpit: 18100 } }) };
  };
  const signed = [];
  const signin = async (args) => {
    signed.push(args);
    const i = args.indexOf('--app-out');
    if (i > -1) fs.writeFileSync(args[i + 1], '{}', { mode: 0o600 });
    return { code: 0, out: JSON.stringify({ ok: true, enrolled: false }) };
  };
  const { hubs, infra } = await prepareHubStacks({ run, signin, selfRole: 'hub', pr: 7, sha: 'h1', runDir, runsDir: runDir, need: signInsFor({ hub: true, admin: false }), ...clock() });
  assert.deepEqual(infra, []);
  assert.equal(signed.length, 2);
  assert.ok(signed.every((a) => !a.includes('--admin-out') && a.includes('--app-out')), 'no staff link is asked for');
  for (const side of ['pr', 'dev']) {
    assert.equal(hubs[side].admin_state, null);
    assert.match(hubs[side].admin_skipped, /does not touch the admin console/);
    assert.ok(fs.existsSync(hubs[side].app_state));
  }
});

test('admin failing and app signing in: the app state is used, and the admin failure is reported with its code', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-hubstack-'));
  const run = async (args) => {
    if (args[0] === 'wp-session') return wpAnswer(args[1]);
    if (args[0] === 'status') return status(args[1] === 'pr-hub-base' ? { hub: 'd' } : { hub: 'h1' });
    return { code: 0, out: JSON.stringify({ ok: true, created_at: 'x', copy_id: 'y', ports: { mailpit: 18100 } }) };
  };
  const signin = async (args) => ({ code: 0, out: JSON.stringify({ ok: true, stack: args[args.indexOf('--stack') + 1], enrolled: false,
    admin: { ok: false, code: 'staff_factor_without_secret', error: 'hub sign-in: miu-qa@wpdeveloper.com already has an authenticator on pr-hub-7' }, app: { ok: true } }) });
  const { hubs, infra } = await prepareHubStacks({ run, signin, selfRole: 'hub', pr: 7, sha: 'h1', runDir, runsDir: runDir, ...clock() });
  for (const side of ['pr', 'dev']) {
    assert.equal(hubs[side].admin_state, null);
    assert.match(hubs[side].app_state, /hub-.*-app\.json$/);
  }
  assert.ok(infra.some((i) => !i.blocking && /could not sign in to pr-hub-7 admin \(staff_factor_without_secret\)/.test(i.what) && /admin console needs a manual sign-in/.test(i.impact)));
  assert.ok(!infra.some((i) => / app/.test(i.what)), 'the app side signed in');
});

test('each stack\'s WordPress gets a wp-admin session on its own; one refused is reported and leaves the others', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-hubstack-'));
  const asked = [];
  const run = async (args, opts) => {
    if (args[0] === 'wp-session') { asked.push({ args, input: opts?.input }); return args[1] === 'pr-hub-base' ? { code: 1, out: '{"ok":false,"code":"wp_qa_user_missing"}' } : wpAnswer(args[1]); }
    if (args[0] === 'status') return status(args[1] === 'pr-hub-base' ? { hub: 'd' } : { hub: 'h1' });
    return { code: 0, out: JSON.stringify({ ok: true, created_at: 'x', copy_id: 'y', ports: { mailpit: 18100 } }) };
  };
  const signin = async () => ({ code: 0, out: JSON.stringify({ ok: true, admin: { ok: true }, app: { ok: true } }) });
  const { hubs, infra } = await prepareHubStacks({ run, signin, selfRole: 'hub', pr: 7, sha: 'h1', runDir, runsDir: runDir, ...clock() });
  assert.equal(hubs.pr.wp, 'https://wp-pr-hub-7.xspeedcdn.online');
  assert.equal(hubs.pr.wp_state, path.join(runDir, 'private', 'wp-pr-hub-7.json'));
  assert.equal(hubs.dev.wp_state, null);
  assert.ok(hubs.dev.admin_state && hubs.dev.app_state, 'the Hub sign-ins do not wait on WordPress');
  assert.ok(infra.some((i) => !i.blocking && /could not sign in to pr-hub-base wp-admin \(wp_qa_user_missing\)/.test(i.what)));
  assert.deepEqual(asked.map((a) => a.args[0] + ' ' + a.args[1]).sort(), ['wp-session pr-hub-7', 'wp-session pr-hub-base']);
  assert.ok(asked.every((a) => /^[A-Za-z0-9]{43}\n$/.test(a.input) && !a.args.join(' ').includes(a.input.trim())));
  assert.ok(!JSON.stringify(hubs).includes(asked[0].input.trim()), 'hubs.json never holds a token');
});

// Hub #373 (2026-11-30): pr-hub-373's follow was paused (owner) with no stack,
// and the run waited its whole 45 minutes for a build that never came. A
// paused follow that already has the commits is used; any other stops the run
// at once. Miu never resumes a follow and never removes or adds a stack.
const pausedAs = (reason, applied = { hub: 'old' }) => status(applied, { paused: true, pause_reason: reason });
// A worker that answers by verb, from a list per verb (the last answer repeats), and records every call.
function worker(answers) {
  const calls = [];
  const run = async (args, opts = {}) => {
    calls.push({ args, timeoutMs: opts.timeoutMs });
    const list = answers[args[0]];
    if (!list) throw new Error(`unexpected worker call: ${args.join(' ')}`);
    const a = list.length > 1 ? list.shift() : list[0];
    return typeof a === 'function' ? a() : a;
  };
  return { run, calls, verbs: () => calls.map((c) => c.args[0]) };
}
const blockedAs = (r, reason, name = 'pr-hub-373') => {
  assert.equal(r.ok, false);
  assert.deepEqual(r.paused, { name, reason }, r.why);
  assert.match(r.why, new RegExp(`follow ${name} is paused \\(`), 'names the follow and its reason');
  assert.match(r.why, new RegExp(`sb host follow resume --name ${name} --here`), 'and the resume remedy');
  assert.match(r.why, new RegExp(`pr-stack remove ${name}`), 'and the remove-and-add-again one');
};

test('waitApplied: a paused follow without the commits stops at once for every reason, with one status read and no resume', async () => {
  for (const reason of ['owner', 'stack_removed', 'stack_reaped', 'sandbox_update_hold', null, 'constructor', '__proto__', 'toString']) {
    const c = clock();
    const t0 = c.now();
    const w = worker({ status: [pausedAs(reason)] });
    const r = await waitApplied({ run: w.run, name: 'pr-hub-373', want: { hub: 'new' }, ...c });
    blockedAs(r, reason);
    assert.deepEqual(w.verbs(), ['status'], `${reason}: only the status read`);
    assert.equal(c.now(), t0, `${reason}: no wait at all`);
  }
  const r = await waitApplied({ run: worker({ status: [pausedAs('owner', { hub: 'old' })] }).run, name: 'pr-hub-373', want: { hub: 'new' }, ...clock() });
  assert.deepEqual(stackBlocked([`The pr Hub stack pr-hub-373 is not ready: ${r.why}`]), [{ name: 'pr-hub-373', reason: 'owner' }], 'the queue reads the pause back to park on it');
});

test('waitApplied: a paused follow that already has the heads asked for is ready: no block', async () => {
  for (const reason of ['owner', 'stack_removed', 'stack_reaped', 'sandbox_update_hold', null, 'constructor']) {
    const c = clock();
    const t0 = c.now();
    const pr = worker({ status: [pausedAs(reason, { hub: 'new', app: 'a1' })] });
    const r = await waitApplied({ run: pr.run, name: 'pr-hub-373', want: { hub: 'new', app: 'a1' }, ...c });
    assert.equal(r.ok, true, `${reason}: ${r.why}`);
    assert.deepEqual(r.applied, { hub: 'new', app: 'a1' });
    assert.deepEqual(pr.verbs(), ['status'], `${reason}: only the status read`);
    assert.equal(c.now(), t0, `${reason}: no wait`);
  }
  // pr-hub-base held by an operator: the dev side asks for anything applied.
  const base = worker({ status: [pausedAs('owner', { hub: 'd1' })] });
  const b = await waitApplied({ run: base.run, name: 'pr-hub-base', want: {}, ...clock() });
  assert.equal(b.ok, true, b.why);
  assert.deepEqual(base.verbs(), ['status']);
  // Paused with nothing applied, or one role behind, still stops.
  blockedAs(await waitApplied({ run: worker({ status: [pausedAs('owner', null)] }).run, name: 'pr-hub-base', want: {}, ...clock() }), 'owner', 'pr-hub-base');
  blockedAs(await waitApplied({ run: worker({ status: [pausedAs('owner', { hub: 'new', app: 'a0' })] }).run, name: 'pr-hub-373', want: { hub: 'new', app: 'a1' }, ...clock() }), 'owner');
});

test('waitApplied: the deadline is checked before each call and before its answer is used; calls and sleeps are held to the time left', async () => {
  const min = 60 * 1000;
  // Status errors: the wait ends by its own timeout, each call cut to the time left.
  {
    const c = clock();
    const slept = [];
    const t0 = c.now();
    const w = worker({ status: [{ code: 1, out: '', err: 'sudo: timed out' }] });
    const r = await waitApplied({ run: w.run, name: 'pr-hub-9', want: { hub: 'new' }, timeoutMs: 10 * min, everyMs: 4 * min, now: c.now, sleep: async (ms) => { slept.push(ms); await c.sleep(ms); } });
    assert.match(r.why, /did not reach this commit in time \(status exit 1\)/);
    assert.equal(c.now() - t0, 10 * min);
    assert.deepEqual(slept, [4 * min, 4 * min, 2 * min], 'the last sleep is cut to the time left');
    assert.deepEqual(w.calls.map((x) => x.timeoutMs), [10 * min, 6 * min, 2 * min]);
  }
  // No time left: no call at all.
  {
    const w = worker({ status: [status({ hub: 'new' })] });
    const r = await waitApplied({ run: w.run, name: 'pr-hub-9', want: { hub: 'new' }, timeoutMs: 0, ...clock() });
    assert.equal(r.ok, false);
    assert.deepEqual(w.verbs(), []);
  }
  // A call that answers after the deadline: an unpaused answer is not used, and nothing waits on.
  for (const late of [status({ hub: 'old' }), status({ hub: 'new' })]) {
    const c = clock();
    const w = worker({ status: [() => { c.sleep(11 * min); return late; }] });
    const r = await waitApplied({ run: w.run, name: 'pr-hub-9', want: { hub: 'new' }, timeoutMs: 10 * min, ...c });
    assert.equal(r.ok, false);
    assert.match(r.why, /did not reach this commit in time/);
    assert.deepEqual(w.verbs(), ['status'], 'no second call');
  }
  // A pause read after the deadline still ends as a pause, so the queue parks.
  {
    const c = clock();
    const w = worker({ status: [() => { c.sleep(11 * min); return pausedAs('owner'); }] });
    blockedAs(await waitApplied({ run: w.run, name: 'pr-hub-373', want: { hub: 'new' }, timeoutMs: 10 * min, ...c }), 'owner');
  }
  // A pause after some waiting ends there, not at the timeout.
  {
    const c = clock();
    const t0 = c.now();
    const w = worker({ status: [status({ hub: 'old' }), status({ hub: 'old' }), pausedAs('owner'), status({ hub: 'new' })] });
    blockedAs(await waitApplied({ run: w.run, name: 'pr-hub-373', want: { hub: 'new' }, ...c }), 'owner');
    assert.equal(c.now() - t0, 2 * min);
    assert.equal(w.calls.length, 3);
  }
});

test('waitApplied: a healthy follow is unchanged', async () => {
  const w = worker({ status: [status({ hub: 'old' }), status({ hub: 'new' })] });
  const r = await waitApplied({ run: w.run, name: 'pr-hub-9', want: { hub: 'new' }, ...clock() });
  assert.equal(r.ok, true);
  assert.deepEqual(w.verbs(), ['status', 'status']);
});

// A paused side stops the run, so the other side stops waiting on its build
// at once, even mid-call or mid-sleep; the run then exits (bin/qa-run).
test('prepareHubStacks: a paused side ends the other side\'s wait at once, and only the pause is reported', async () => {
  for (const pausedSide of ['pr-hub-373', 'pr-hub-base']) {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-hubstack-'));
    const calls = [];
    const never = new Promise(() => {});
    const run = async (args) => {
      calls.push(args.join(' '));
      if (args[0] !== 'status') throw new Error(`unexpected worker call: ${args.join(' ')}`);
      if (args[1] === pausedSide) { await new Promise((r) => setTimeout(r, 20)); return pausedAs('owner', null); }
      // The other side: the first status hangs (a slow sudo), so only the stop ends it.
      return calls.filter((x) => x === args.join(' ')).length === 1 ? never : status(null, { attempt: { status: 'running' } });
    };
    const signin = async () => { throw new Error('no sign-in on a stopped run'); };
    const logs = [];
    const t0 = Date.now();
    const r = await prepareHubStacks({ run, signin, selfRole: 'hub', pr: 373, sha: 'new', runDir, runsDir: runDir, log: (m) => logs.push(m), sleep: () => never, timeoutMs: 45 * 60 * 1000 });
    assert.ok(Date.now() - t0 < 5000, 'returned at once');
    assert.equal(r.paused, true);
    assert.deepEqual(r.hubs, {});
    assert.equal(r.infra.length, 1, JSON.stringify(r.infra));
    assert.ok(r.infra[0].blocking);
    assert.deepEqual(stackBlocked(r.infra.map((i) => i.what)), [{ name: pausedSide, reason: 'owner' }]);
    assert.ok(logs.some((m) => /not waited on, the other side's follow is paused/.test(m)));
    assert.equal(calls.length, 2, `one status read a side: ${calls.join(', ')}`);
  }
});

test('prepareHubStacks: a side that is ready signs in as before; no pause, no stop', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-hubstack-'));
  const run = async (args) => {
    if (args[0] === 'wp-session') return wpAnswer(args[1]);
    if (args[0] === 'status') return args[1] === 'pr-hub-base' ? pausedAs('owner', { hub: 'd' }) : status({ hub: 'new' });
    return { code: 0, out: JSON.stringify({ ok: true, created_at: 'x', copy_id: 'y', ports: { mailpit: 18100 } }) };
  };
  const signin = async () => ({ code: 0, out: JSON.stringify({ ok: true, admin: { ok: true }, app: { ok: true } }) });
  const r = await prepareHubStacks({ run, signin, selfRole: 'hub', pr: 373, sha: 'new', runDir, runsDir: runDir, ...clock() });
  assert.equal(r.paused, false);
  assert.deepEqual(r.infra.filter((i) => i.blocking), [], 'a held pr-hub-base that has a build is used');
  assert.ok(r.hubs.pr.admin_state && r.hubs.dev.admin_state);
});

// Nothing reachable from a pause resumes, removes, takes down or adds a stack.
test('pause handling never resumes or removes: no resume, remove, add or stack down in the wait, the refresh or the worker', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const body = (file, start, stop) => { const s = read(file); const a = s.indexOf(start); assert.ok(a > -1, `${file}: ${start}`); return s.slice(a, s.indexOf(stop, a + start.length)); };
  for (const [file, start, stop] of [['lib/hubstack.mjs', 'export async function waitApplied', '\n}\n'], ['lib/hubstack.mjs', 'export async function prepareHubStacks', '\n}\n'], ['lib/prstackctl.mjs', 'async function refresh(', '\n  }\n'], ['lib/prstackctl.mjs', 'async function settleAdding(', '\n  }\n']]) {
    const code = body(file, start, stop);
    for (const bad of [/'resume'/, /'remove'/, /'add'/, /\bdown\b/, /removeOne|addOne/, /state: 'removing'/]) assert.doesNotMatch(code, bad, `${file} ${start}`);
  }
  assert.doesNotMatch(read('bin/miu-pr-stack'), /follow resume|^\s*resume\)/m, 'the worker has no resume verb');
  // qa-run exits on a pause before it sets up rexenv, and its cleanup deletes nothing it did not list.
  const qa = read('bin/qa-run');
  const exit = qa.indexOf('if (stackPaused) await waitAndExit(');
  assert.ok(exit > -1 && exit < qa.indexOf("await rex.call('stack_status')"), 'the run stops before rexenv');
  assert.match(body('bin/qa-run', 'async function rexCleanup() {', '\n}\n'), /if \(!rexBefore\) return;/);
});
