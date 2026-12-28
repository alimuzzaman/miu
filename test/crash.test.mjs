// What a crashed or killed run held stays its own until its agent has ended and
// the dashboard has cleaned up after it: real dashboards, real qa-runs and real
// orphans, with GitHub, rexenv and the Codex CLI faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resultsDir } from '../lib/nextresult.mjs';
import { readOwn } from '../lib/savefile.mjs';
import { issueId } from '../lib/waivers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE = path.join(ROOT, 'test/fixtures/fake-github.mjs');
const put = (f, v, mode) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v), { mode }); };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const readOwnJson = (f) => { try { return JSON.parse(readOwn(f)); } catch { return null; } };
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what, fn, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`not in ${seconds} s: ${typeof what === 'function' ? what() : what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const freePort = () => new Promise((resolve) => { const l = net.createServer().listen(0, '127.0.0.1', () => { const { port } = l.address(); l.close(() => resolve(port)); }); });

// One server: runs, cache, acme/free with pull requests 1 and 2, and a Codex
// that works until it is killed and does not listen to SIGTERM (or ends at
// once, with $tmp/agent-ends there).
// hubs: also acme/hub with these pull requests, tested on the stacks of test/fixtures/providers/fake.
function server({ config = {}, hubs = [] } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'miu-crash-')));
  const runs = path.join(tmp, 'runs'), cache = path.join(tmp, 'cache'), claims = path.join(cache, 'claims');
  put(path.join(tmp, 'profiles/project.json'), { owner: 'acme' });
  put(path.join(tmp, 'profiles/free.json'), { repo: 'acme/free', role: 'main', label: 'Free' });
  put(path.join(runs, '.config.json'), { autoTest: false, post: true, model: 'gpt-6-luna', connections: { claude: 'off', codex: 'plan' }, ...config });
  const work = path.join(tmp, 'work');
  const git = (...a) => { const r = spawnSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  fs.mkdirSync(work); git('init', '-q', '-b', 'main');
  put(path.join(work, 'free.php'), '<?php // Version: 1.0\n'); git('add', '-A'); git('commit', '-qm', 'x');
  const heads = {};
  for (const n of [1, 2]) {
    git('checkout', '-q', '-b', `pr-${n}`, 'main'); put(path.join(work, 'docs/x.md'), `${n}\n`); git('add', '-A'); git('commit', '-qm', `pr ${n}`);
    git('update-ref', `refs/pull/${n}/head`, 'HEAD'); heads[`acme/free#${n}`] = git('rev-parse', 'HEAD');
  }
  fs.mkdirSync(path.join(tmp, 'git/acme'), { recursive: true });
  spawnSync('git', ['clone', '-q', '--mirror', work, path.join(tmp, 'git/acme/free.git')]);
  put(path.join(tmp, 'gitconfig'), `[url "file://${tmp}/git/"]\n\tinsteadOf = https://github.com/\n`);
  put(path.join(tmp, 'heads.json'), heads);
  put(path.join(tmp, 'labels.json'), { 'acme/free#1': ['mine'], 'acme/free#2': [] });
  put(path.join(tmp, 'sites.json'), []);
  if (hubs.length) {
    put(path.join(tmp, 'profiles/project.json'), { owner: 'acme', providers: { stack: 'fake' } });
    put(path.join(tmp, 'profiles/hub.json'), { repo: 'acme/hub', role: 'app', label: 'Hub', stack: { kind: 'full' } });
    for (const n of hubs) heads[`acme/hub#${n}`] = String(n).repeat(40);
    put(path.join(tmp, 'heads.json'), heads);
    put(path.join(tmp, 'open.json'), { 'acme/hub': hubs.map((number) => ({ number, sha: heads[`acme/hub#${number}`] })), 'acme/free': [{ number: 1, sha: heads['acme/free#1'] }] });
    put(path.join(tmp, 'files.json'), Object.fromEntries(hubs.map((n) => [`acme/hub#${n}`, ['src/x.js']])));
  }
  put(path.join(tmp, 'codex'), `#!/usr/bin/env bash
case "$*" in *--version*) echo 'codex-cli 1'; exit;; 'login status') echo 'Logged in using ChatGPT'; exit;; 'debug models'*) exit;; esac
echo "$$" >> ${tmp}/agents
[ -e ${tmp}/agent-ends ] && { cat > /dev/null; exit; }
trap '' TERM
while :; do sleep 0.2; done
`, 0o755);
  // The dashboard looks for runs started from a terminal; those of another test are not its own.
  put(path.join(tmp, 'bin/pgrep'), '#!/bin/sh\nexit 1\n', 0o755);
  const env = { ...process.env, HOME: tmp, PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, MIU_PROFILES: path.join(tmp, 'profiles'), MIU_AUTH: '', MIU_HOST: '127.0.0.1', MIU_SANDBOX_USER: '', MIU_SANDBOX_WORKER: '', MIU_AGENT_USER: '', GITHUB_TOKEN: 'test', CLOUDINARY_URL: '', AGENT_NOTES_MCP_URL: '',
    GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'), QA_CACHE_DIR: cache, QA_CODEX_BIN: path.join(tmp, 'codex'), QA_REX_BIN: path.join(ROOT, 'test/fixtures/fake-rex.mjs'), FAKE_GITHUB: tmp, FAKE_REX: tmp, NODE_OPTIONS: `--import=file://${FAKE}` };
  for (const k of ['QA_LANE', 'NODE_TEST_CONTEXT']) delete env[k];
  if (hubs.length) { env.MIU_SANDBOX_USER = 'nobody'; env.NODE_OPTIONS += ` --import=file://${path.join(ROOT, 'test/fixtures/fake-stacks.mjs')}`; }
  const kids = [];
  const claimFile = (run) => path.join(claims, fs.readdirSync(claims).find((f) => f.startsWith(`${run}.`) && f.endsWith('.json')));
  const s = { tmp, runs, claims, cache, env, log: '', dash: null,
    change(run, fn) { const f = claimFile(run); put(f, fn(readJson(f))); },
    // Its run was first seen gone 16 minutes ago.
    age(run) { const f = `${claimFile(run)}.ended`, t = new Date(Date.now() - 16 * 60 * 1000); put(f, ''); fs.utimesSync(f, t, t); },
    note: (run) => read(path.join(runs, run, 'run.log')),
    async start() {
      const child = s.dash = spawn(process.execPath, [path.join(ROOT, 'bin/qa-dashboard'), '--port', String(await freePort()), '--runs', runs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      kids.push(child);
      s.port = Number(child.spawnargs[child.spawnargs.indexOf('--port') + 1]);
      for (const o of [child.stdout, child.stderr]) o.on('data', (d) => { s.log += d; });
      const from = s.log.length;
      await until(() => `dashboard: ${s.log}`, () => /listening on/.test(s.log.slice(from)));
    },
    async kill() { if (s.dash && alive(s.dash.pid) && s.dash.exitCode === null && !s.dash.signalCode) { const gone = new Promise((r) => s.dash.on('exit', r)); s.dash.kill('SIGKILL'); await gone; } },
    cli: (...args) => new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'bin/miu-queue'), ...args, '--runs', runs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; for (const o of [c.stdout, c.stderr]) o.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
    }),
    // A process that looks like a run of this folder; it holds what a run holds and starts a child that outlives it.
    // check: also a fast check, in a process group of its own.
    worker(name, names, { sites = [], cleanup = true, check = false } = {}) {
      put(path.join(tmp, 'qa-run.mjs'), `import { spawn } from 'node:child_process';
        const { claim } = await import(${JSON.stringify(path.join(ROOT, 'lib/claims.mjs'))});
        const { runFastCommand } = await import(${JSON.stringify(path.join(ROOT, 'lib/fastchecks.mjs'))});
        const [dir, names, sites, cleanup, check] = process.argv.slice(2);
        let started;
        if (names !== '[]') { const c = claim(${JSON.stringify(claims)}, dir.split('/').pop(), JSON.parse(names), { cleanup: cleanup === 'true' }); if (!c.release) { console.log(JSON.stringify(c)); process.exit(); } for (const x of JSON.parse(sites)) c.made?.(x); started = c.started; }
        const kid = spawn('sleep', ['300'], { stdio: 'ignore' });
        if (check === 'true') runFastCommand({ cmd: 'echo $$ > "$0.check"; exec sleep 300'.replace('$0', dir) }, '/', process.env, started);
        // Seen alive since the child began (lib/claims.mjs beat).
        setTimeout(() => console.log(kid.pid), names === '[]' ? 0 : 6000);
        setInterval(() => {}, 1000);`);
      const child = spawn(process.execPath, [path.join(tmp, 'qa-run.mjs'), path.join(runs, name), JSON.stringify(names), JSON.stringify(sites), String(cleanup), String(check)], { env: { ...env, NODE_OPTIONS: '' }, detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
      kids.push(child);
      return new Promise((resolve) => child.stdout.once('data', (d) => { const v = JSON.parse(String(d)); resolve(typeof v === 'number' ? { child, kid: v } : v); }))
        .then((w) => { if (w.child) put(path.join(runs, name, 'qa-run.json'), { pid: child.pid, repo: 'acme/free', pr: 12, started: new Date().toISOString() }); return w; });
    },
    agents: () => read(path.join(tmp, 'agents')).split('\n').filter(Boolean).map(Number),
    names: () => fs.readdirSync(runs).filter((n) => !n.startsWith('.')).sort(),
    async end() {
      await s.kill();
      const pids = [...kids.map((k) => k.pid), ...s.names().map((n) => readJson(path.join(runs, n, 'qa-run.json'))?.pid)].filter((p) => p > 1);
      for (const p of pids) { try { process.kill(-p, 'SIGKILL'); } catch { /* gone */ } }
      for (const p of s.agents()) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } };
  return s;
}
const die = (w) => new Promise((r) => { w.child.on('exit', r); process.kill(w.child.pid, 'SIGKILL'); });

test('a killed run keeps its lane and pull requests while its agent works; then it is cleaned up after, and the next one starts', { timeout: 240000 }, async () => {
  const s = server();
  try {
    // The same pull request twice, in the only lane, as runs that put labels on it.
    const entry = { repo: 'acme/free', pr: 1, why: 'x', by: 'person', at: 1, launch: { model: 'gpt-6-luna', dryRun: false } };
    put(path.join(s.runs, '.queue.json'), [entry, entry]);
    await s.start();
    const first = await until(() => s.log, () => s.agents()[0]);
    const run = s.names()[0], pid = readJson(path.join(s.runs, run, 'qa-run.json')).pid;
    assert.deepEqual(readJson(path.join(s.tmp, 'labels.json'))['acme/free#1'], ['mine', 'Test Ongoing']);
    await new Promise((r) => setTimeout(r, 6000)); // seen alive since its agent began (lib/claims.mjs beat)
    process.kill(pid, 'SIGKILL');
    await until('the run is gone', () => !alive(pid));
    assert.ok(alive(first), 'its agent goes on without it');
    const overlap = [];
    const second = await until(() => `a second agent: ${s.log}`, () => { const a = s.agents()[1]; if (alive(first)) overlap.push(s.names().length > 1); return a; }, 120);
    assert.ok(!alive(first), 'the old agent has ended before the new run has one');
    assert.ok(!overlap.includes(true), 'no run began while the old agent worked');
    assert.ok(alive(second));
    const log = read(path.join(s.runs, run, 'run.log'));
    assert.match(s.log, new RegExp(`${run} ended, but what it started still works \\(.*\\); lane:, pr:acme/free#1 stay reserved until then, \\d\\d:\\d\\d at the latest`));
    assert.match(log, /ending what the run left going: .*\(SIGKILL\)/);
    assert.match(log, /labels acme\/free#1: put back mine/);
    // The new run's label is the last word.
    assert.deepEqual(readJson(path.join(s.tmp, 'labels.json'))['acme/free#1'], ['mine', 'Test Ongoing']);
    const moves = read(path.join(s.tmp, 'writes.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((w) => /labels/.test(w.path)).map((w) => w.method);
    assert.deepEqual(moves, ['POST', 'DELETE', 'POST']);
  } finally { await s.end(); }
});

test('a claim says what a dead run left, waits for it, and for its clean-up never longer than its limit', { timeout: 120000 }, async () => {
  const s = server();
  try {
    const a = await s.worker('a', ['lane:', 'hub']);
    assert.deepEqual(await s.worker('b', ['lane:2', 'hub']), { taken: 'hub', by: 'a' });
    await die(a);
    assert.ok(alive(a.kid));
    let b = await s.worker('b', ['lane:2', 'hub']);
    assert.deepEqual([b.taken, b.by], ['hub', 'a']);
    assert.match(b.why, new RegExp(`what it started still works \\(sleep ${a.kid}\\)`));
    process.kill(a.kid, 'SIGKILL');
    b = await s.worker('b', ['lane:2', 'hub']);
    assert.match(b.why, /the dashboard has not finished cleaning up after it/);
    const c = await s.worker('c', ['lane:2']);
    assert.ok(c.child, 'what it does not hold is free');
    await die(c);
    s.age('a');
    b = await s.worker('b', ['lane:', 'hub']);
    assert.ok(b.child, 'nobody cleaned up in 15 minutes: it no longer blocks');
    assert.ok(!fs.readdirSync(s.claims).some((f) => f.startsWith('a.')));
    await die(b); process.kill(b.kid, 'SIGKILL'); process.kill(c.kid, 'SIGKILL');
    // A run no dashboard looks after has nothing left once its processes are gone.
    fs.rmSync(s.claims, { recursive: true });
    const d = await s.worker('d', ['hub'], { cleanup: false });
    await die(d);
    assert.equal((await s.worker('b', ['hub'])).by, 'd');
    process.kill(d.kid, 'SIGKILL');
    assert.ok((await s.worker('b', ['hub'])).child);
  } finally { await s.end(); }
});

test('past the limit a dead run keeps its lane, and nothing else, while its fast check goes on; the clean-up ends that', { timeout: 120000 }, async () => {
  const s = server();
  try {
    const a = await s.worker('a', ['lane:', 'pr:acme/free#1', 'hub', '*'], { check: true });
    const check = Number(read(path.join(s.runs, 'a.check')));
    fs.rmSync(path.join(s.runs, 'a.check'));
    await die(a); process.kill(a.kid, 'SIGKILL');
    assert.ok(alive(check), 'it does not end with its run');
    const early = await s.worker('b', ['lane:2', 'hub']);
    assert.match(early.why, new RegExp(`what it started still works \\(sleep ${check}\\)`));
    s.age('a');
    const b = await s.worker('b', ['lane:2', 'pr:acme/free#1', 'hub']);
    assert.ok(b.child, 'its pull request and the Hub are free');
    await die(b); process.kill(b.kid, 'SIGKILL');
    fs.rmSync(path.join(s.runs, 'b'), { recursive: true });
    const c = await s.worker('c', ['lane:']);
    assert.deepEqual([c.taken, c.by, c.until], ['lane:', 'a', null]);
    await s.start();
    await until(() => `the check has ended: ${s.log}`, () => !alive(check));
    await until('the lane is free', () => !fs.readdirSync(s.claims).some((f) => f.startsWith('a.')));
    assert.match(s.log, new RegExp(`a ended, but what it started still works \\(sleep ${check}\\); only lane: stays reserved, for as long as that goes on`));
  } finally { await s.end(); }
});

test('the clean-up signals nothing it cannot tell is the run\'s: another boot, a reused pid', { timeout: 180000 }, async () => {
  for (const boot of [true, false]) {
    const s = server();
    try {
      const w = await s.worker('x', ['lane:']);
      await die(w);
      // What still runs under the old number began after the run was last seen: in another boot, or after a pid was reused.
      s.change('x', (c) => (boot ? { ...c, boot: 'the one before' } : { ...c, procs: c.procs?.map((p) => ({ ...p, seen: 1 })) }));
      await s.start();
      if (boot) await until(() => `cleaned up: ${s.log}`, () => !fs.readdirSync(s.claims).length);
      else {
        await until(() => `said so: ${s.log}`, () => s.note('x').includes(`left alone, not surely this run's: sleep ${w.kid}`));
        await new Promise((r) => setTimeout(r, 13000)); // past the SIGKILL
        assert.equal(fs.readdirSync(s.claims).filter((f) => f.endsWith('.json')).length, 1, 'its lane waits');
        s.age('x');
        await until(() => `free again: ${s.log}`, () => !fs.readdirSync(s.claims).length);
        await until(() => `said so: ${s.log}`, () => /these may be its own: sleep \d+/.test(s.log), 10);
      }
      assert.ok(alive(w.kid), boot ? 'another boot' : 'a reused pid');
      process.kill(w.kid, 'SIGKILL');
    } finally { await s.end(); }
  }
});

test('Stop ends the run itself, and not another process that has its pid', { timeout: 60000 }, async () => {
  const s = server();
  try {
    const { BOOT, startOf } = await import('../lib/procs.mjs');
    const w = await s.worker('x', ['lane:']);
    const file = path.join(s.runs, 'x/qa-run.json'), meta = { ...readJson(file), boot: BOOT, start: startOf(w.child.pid) };
    await s.start();
    for (const other of [{ boot: 'the one before' }, { start: meta.start - 1 }]) {
      put(file, { ...meta, ...other });
      const r = await s.cli('stop', 'x');
      assert.equal(r.code, 1);
      assert.match(r.out, /is not surely this run/);
      assert.ok(alive(w.child.pid));
    }
    put(file, meta);
    const gone = new Promise((r) => w.child.on('exit', r));
    assert.equal((await s.cli('stop', 'x')).code, 0);
    await gone;
  } finally { await s.end(); }
});

test('the clean-up deletes the sites a run made, with the checks of its own clean-up, and no other', { timeout: 120000 }, async () => {
  const s = server();
  const site = (id, name) => { const domain = `${name}.scratch.rex`, at = path.join(s.tmp, 'sites', domain); fs.mkdirSync(at, { recursive: true }); return { id, domain, path: at }; };
  const left = () => readJson(path.join(s.tmp, 'sites.json')).map((x) => x.id);
  try {
    const mine = site('s1', 'qa12-a'), kept = site('s4', 'qa12-tree'), mounted = site('s5', 'qa12-mount');
    const bare = path.join(s.cache, 'repos/free.git'), tree = path.join(kept.path, 'wp-content/plugins/free');
    for (const args of [['clone', '-q', '--bare', path.join(s.tmp, 'work'), bare], ['-C', bare, 'worktree', 'add', '-q', '--detach', tree]]) assert.equal(spawnSync('git', args).status, 0);
    put(path.join(tree, 'unsaved.txt'), 'keep this');
    put(path.join(s.tmp, 'mountinfo'), `1 1 0:1 / ${mounted.path}/src rw - ext4 x rw\n`);
    put(path.join(s.tmp, 'sites.json'), [mine, site('s2', 'qa123-b'), site('s3', 'qa12-other-repo'), kept, mounted]);
    const w = await s.worker('free-12-x', ['lane:', 'pr:acme/free#12'], { sites: [mine, kept, mounted] });
    put(path.join(s.runs, 'free-12-x/context/pr.json'), { number: 12, url: 'https://github.com/acme/free/pull/12' });
    put(path.join(s.runs, 'free-12-x/labels-before.json'), { repo: 'acme/free', pr: 12, labels: ['mine'], members: [{ repo: 'acme/free', pr: 12, labels: ['mine'] }] });
    await die(w); process.kill(w.kid, 'SIGKILL');
    // The dashboard before this one began the clean-up and died in it.
    put(path.join(s.runs, 'free-12-x/cleanup.json'), { at: new Date().toISOString(), why: 'x' });
    await s.start();
    await until(() => `cleaned up: ${s.log}`, () => !fs.readdirSync(s.claims).length);
    const log = s.note('free-12-x');
    assert.deepEqual(left(), process.platform === 'linux' ? ['s2', 's3', 's5'] : ['s2', 's3'], log);
    if (process.platform === 'linux') assert.match(log, /could not delete qa12-mount\.scratch\.rex: Scratch docroot has a filesystem mount/);
    assert.match(log, /left qa12-other-repo\.scratch\.rex, which is not recorded as this run's/);
    assert.doesNotMatch(log, /qa123/);
    const saved = path.join(s.cache, 'retained-scratch/free-12-x/s4');
    assert.equal(read(path.join(saved, fs.readdirSync(saved)[0], 'free/unsaved.txt')), 'keep this');
    assert.deepEqual(readJson(path.join(s.tmp, 'labels.json'))['acme/free#12'], ['mine']);
  } finally { await s.end(); }
});

test('a run without recorded sites: nothing is deleted, and its log says what was left', { timeout: 120000 }, async () => {
  const s = server();
  try {
    const sites = [{ id: 's1', domain: 'qa12-a.scratch.rex' }, { id: 's2', domain: 'qa123-b.scratch.rex' }];
    put(path.join(s.tmp, 'sites.json'), sites);
    put(path.join(s.runs, 'free-12-old/qa-run.json'), { pid: 0, repo: 'acme/free', pr: 12, started: new Date().toISOString() });
    put(path.join(s.runs, 'free-12-old/context/pr.json'), { number: 12, url: 'https://github.com/acme/free/pull/12' });
    await s.start();
    await until(() => `swept: ${s.log}`, () => s.note('free-12-old').includes('rexenv: left qa12-a.scratch.rex') || readJson(path.join(s.tmp, 'sites.json')).length < 2);
    assert.deepEqual(readJson(path.join(s.tmp, 'sites.json')), sites);
    assert.doesNotMatch(s.note('free-12-old'), /qa123/);
  } finally { await s.end(); }
});

test('a request that was saved in the line and in its run\'s folder starts once', { timeout: 180000 }, async () => {
  const s = server();
  try {
    put(path.join(s.tmp, 'agent-ends'), '');
    await s.start();
    // Killed after the run's folder has the request and before the line is saved without it.
    put(path.join(s.tmp, 'die.json'), { file: '.queue.json', after: 'queue-entry.json' });
    const gone = new Promise((r) => s.dash.on('exit', r));
    s.cli('start', 'acme/free#1');
    await gone;
    const first = s.names()[0], entry = readJson(path.join(s.runs, first, 'queue-entry.json'));
    assert.deepEqual(readJson(path.join(s.runs, '.queue.json')).map((q) => q.pr), [entry.pr], 'it is in both');
    const f = path.join(s.runs, first, 'queue-entry.json'), t = new Date(Date.now() - 30000);
    fs.utimesSync(f, t, t);
    await s.start();
    await until(() => `an agent: ${s.log}`, () => s.agents().length, 90);
    await new Promise((r) => setTimeout(r, 60000));
    assert.equal(s.names().filter((n) => fs.existsSync(path.join(s.runs, n, 'qa-run.json'))).length, 1, s.log);
    assert.deepEqual(readJson(path.join(s.runs, '.queue.json')), []);
  } finally { await s.end(); }
});

test('a request whose run a reboot ended goes back in line once', { timeout: 180000 }, async () => {
  const s = server();
  try {
    await s.start();
    await s.cli('start', 'acme/free#1');
    const agent = await until(() => `an agent: ${s.log}`, () => s.agents()[0]);
    const first = s.names()[0], file = path.join(s.runs, first, 'qa-run.json');
    // The power goes, and the server comes back.
    await s.kill();
    for (const p of [readJson(file).pid, agent]) process.kill(p, 'SIGKILL');
    put(file, { ...readJson(file), boot: 'the one before' });
    s.change(first, (c) => ({ ...c, boot: 'the one before' }));
    put(path.join(s.tmp, 'agent-ends'), '');
    await s.start();
    await until(() => `a second run: ${s.log}`, () => s.agents()[1], 90);
    assert.match(s.log, /the run of acme\/free#1 was ended by a reboot; it is back in the line/);
    // Restarted once more in the same boot: nothing starts again.
    await until('the second run is over', () => !fs.readdirSync(s.claims).length);
    await s.kill();
    await s.start();
    await new Promise((r) => setTimeout(r, 35000));
    assert.equal(s.names().length, 2, s.log);
    assert.deepEqual(readJson(path.join(s.runs, '.queue.json')), []);
  } finally { await s.end(); }
});

test('a start is never lost when the dashboard dies between the line and the run', { timeout: 180000 }, async () => {
  for (const file of ['queue-entry.json', 'qa-run.out']) {
    const s = server();
    try {
      await s.start();
      put(path.join(s.tmp, 'die.json'), { file });
      const gone = new Promise((r) => s.dash.on('exit', r));
      s.cli('start', 'acme/free#1');
      await gone;
      assert.ok(!fs.existsSync(path.join(s.tmp, 'die.json')), `it died at ${file}`);
      const cfg = path.join(s.runs, '.config.json');
      put(cfg, { ...readJson(cfg), paused: true });
      // A minute later, when the run's process would have said it is there.
      for (const n of s.names()) { const f = path.join(s.runs, n, 'queue-entry.json'); if (fs.existsSync(f)) fs.utimesSync(f, 1, 1); }
      await s.start();
      await new Promise((r) => setTimeout(r, 17000)); // one round of the queue
      assert.deepEqual(readJson(path.join(s.runs, '.queue.json')).map((q) => [`${q.repo}#${q.pr}`, q.by]), [['acme/free#1', 'person']], file);
    } finally { await s.end(); }
  }
});

test('qa-run: an error keeps the claim, a clean end gives it back, and a run.lock with a reused pid blocks nothing', { timeout: 120000 }, async () => {
  const s = server();
  const qaRun = (name, ...more) => new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'bin/qa-run'), '--repo', 'acme/free', '--pr', '1', '--dry-run', '--skip-agent', '--run-dir', path.join(s.runs, name), ...more], { env: s.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; for (const o of [c.stdout, c.stderr]) o.on('data', (d) => { out += d; });
    c.on('close', (code) => resolve({ code, out }));
  });
  try {
    put(path.join(s.cache, 'run.lock'), String(process.pid)); // alive, and no run
    let r = await qaRun('clean');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /dry run: comment at/);
    assert.deepEqual(fs.readdirSync(s.claims), []);
    fs.mkdirSync(path.join(s.runs, '.inbox'));
    const hook = path.join(s.tmp, 'throw.mjs');
    put(hook, `import fs from 'node:fs'; const was = fs.writeFileSync; fs.writeFileSync = (f, ...a) => { if (/run\\.lock$/.test(String(f))) throw new Error('crashed here'); return was(f, ...a); };`);
    s.env.NODE_OPTIONS += ` --import=file://${hook}`;
    r = await qaRun('error');
    assert.equal(r.code, 1);
    assert.match(r.out, /crashed here/);
    assert.match(fs.readdirSync(s.claims).join(), /^error\.\d+\.json$/, 'the dashboard gives it back once it has cleaned up');
  } finally { await s.end(); }
});

test('qa-run: the new result goes beside the old one, which stays the one published; the setting publishes the new one', { timeout: 180000 }, async () => {
  const s = server();
  const run = async (name, env = {}, before = () => {}, { how = '--dry-run', ends = 0 } = {}) => {
    const dir = path.join(s.runs, name);
    put(path.join(dir, 'evidence/a.log'), 'x\n');
    put(path.join(dir, 'evidence/index.jsonl'), ['ev-001', 'ev-002'].map((id) => `${JSON.stringify({ id, kind: 'cmd', label: id, file: 'a.log', exit: 0 })}\n`).join(''));
    const evidence = ['ev-001', 'ev-002'];
    put(path.join(dir, 'results.json'), { environments: [{ id: 'A', label: 'A' }], criteria: [{ id: 1, claim: 'c', visible: false, baseline: { status: 'same_before', evidence }, results: { A: { status: 'pass', evidence } } }],
      issues: [{ severity: 'major', title: 'The cart is empty', evidence }], published: 'new', MIU_PUBLISH_RESULT: 'new' });
    before(dir);
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'bin/qa-run'), '--repo', 'acme/free', '--pr', '1', how, '--skip-agent', '--run-dir', dir], { env: { ...s.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; for (const o of [c.stdout, c.stderr]) o.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, ends, r.out);
    return { ...r, comment: read(path.join(dir, 'comment.md')).replaceAll(name, 'RUN'), verdict: readJson(path.join(dir, 'verdict.json')).verdict, next: readOwnJson(path.join(resultsDir(dir), 'nextresult.json')) };
  };
  try {
    const old = await run('old');
    assert.equal(old.verdict, 'ok');
    assert.match(old.comment, /^## ✅ FOUND OK\n/);
    assert.doesNotMatch(old.comment, /open problems/i);
    assert.match(old.out, /\] verdict ok, [^]*\] dry run: comment at .*\n.*\] result of acme\/free#1: old OK, new OK with open problems; OK with open problems: 1 new major problem\.\n/);
    assert.equal(old.next.published, 'old');
    assert.deepEqual(old.next.results.map((x) => [x.key, x.old, x.new]), [['acme/free#1', 'ok', 'open_problems']]);
    // The new one cannot be saved, or a pipe and a link wait where it goes: the run ends as it would have.
    const broken = await run('broken', {}, (dir) => fs.mkdirSync(path.join(resultsDir(dir), 'nextresult.json'), { recursive: true }));
    assert.match(broken.out, /nextresult\.json not saved/);
    assert.deepEqual([broken.verdict, broken.comment], [old.verdict, old.comment]);
    const kept = path.join(s.tmp, 'kept');
    fs.writeFileSync(kept, 'mine');
    const planted = await run('planted', {}, (dir) => {
      for (const d of [dir, resultsDir(dir)]) { fs.mkdirSync(d, { recursive: true }); execFileSync('mkfifo', [path.join(d, 'nextresult.json')]); fs.symlinkSync(kept, path.join(d, 'suites.json')); }
    });
    assert.deepEqual([planted.verdict, planted.comment, planted.next, read(kept)], [old.verdict, old.comment, old.next, 'mine']);
    assert.equal(fs.statSync(resultsDir(path.join(s.runs, 'old'))).mode & 0o077, 0);
    // Killed as it saves the new one: today's was out by then, labels and all.
    put(path.join(s.tmp, 'die.json'), { file: 'nextresult.json' });
    const killed = await run('killed', {}, () => {}, { how: '--no-slack', ends: null });
    assert.deepEqual([killed.verdict, killed.next], [old.verdict, null]);
    assert.equal(readJson(path.join(s.runs, 'killed/posted.json')).verdict, 'ok', killed.out);
    assert.match(killed.out, /labels acme\/free#1: /);
    const now = await run('now', { MIU_PUBLISH_RESULT: 'new' });
    assert.match(now.comment, /^## 🟡 FOUND OK WITH OPEN PROBLEMS\n\nOK with open problems: 1 new major problem\.\n/);
    assert.deepEqual([now.verdict, now.next.published], ['ok', 'new']);
    // A waiver given for another finding with this one's id: what the headline counts is not under "Waived" below it.
    const id = issueId({ title: 'The cart is empty' });
    put(path.join(s.runs, '.waivers.json'), { 'acme/free#1': [{ id, by: 'alim', reason: 'fine', title: 'Another finding', severity: 'major' }] });
    const [wasWaived, isOpen] = [await run('waived'), await run('counted', { MIU_PUBLISH_RESULT: 'new' })];
    assert.match(wasWaived.comment, /\*\*Waived, tested and not counted:\*\*\n- The cart is empty/);
    assert.match(isOpen.comment, /^## 🟡 FOUND OK WITH OPEN PROBLEMS\n\nOK with open problems: 1 new major problem\.\n/);
    for (const text of [isOpen.comment, read(path.join(s.runs, 'counted/report.md'))]) { assert.match(text, /The cart is empty/); assert.doesNotMatch(text, /Waived/); }
    fs.rmSync(path.join(s.runs, '.waivers.json'));
    // The repo's suite fails on both sides, in another folder, with one more failure on the pull request.
    put(path.join(s.tmp, 'files.json'), ['free.php']);
    put(path.join(s.tmp, 'suite.sh'), `n=1; [ -e docs/x.md ] && n=2
printf 'Time: 00:01, Memory: 6.00 MB\\n\\nThere were %s failures:\\n\\n1) A::old\\nbroken with a-secret-of-this-run\\n\\n%s/a.php:3\\n\\n' $n "$PWD"
[ $n = 2 ] && printf '2) A::fresh\\nbroken\\n\\n'
printf 'FAILURES!\\nTests: 9, Assertions: 9, Failures: %s.\\n' $n; exit 1\n`);
    put(path.join(s.tmp, 'profiles/free.json'), { repo: 'acme/free', role: 'main', label: 'Free', base_branch: 'main', fast_checks: [{ label: 'PHP tests', when: '.', cmd: `bash ${s.tmp}/suite.sh` }] });
    const both = await run('both', {}, (dir) => put(path.join(dir, 'private/redact.list'), 'a-secret-of-this-run\n'));
    const { pr, dev } = readOwnJson(path.join(s.runs, '.results/both/suites.json'))['PHP tests'];
    assert.deepEqual([pr, dev].map((x) => [x.finished, x.failed.map((t) => t.name)]), [[true, ['A::old', 'A::fresh']], [true, ['A::old']]], both.out);
    assert.ok(/^[0-9a-f]{40}$/.test(pr.commit) && /^[0-9a-f]{40}$/.test(dev.commit) && pr.commit !== dev.commit);
    assert.equal(pr.failed[0].error, 'broken with [redacted]\na.php');
    assert.equal(both.next.results[0].headline, 'OK with open problems: 1 new major problem, PHP tests: 1 new failure (A::fresh). 1 test also fails on dev.');
    assert.match(both.comment, /^## ✅ FOUND OK\n/);
    // Tested with an add-on's pull request of the same branch: the suite counts for both, and with the setting on, in both comments.
    put(path.join(s.tmp, 'profiles/pro.json'), { repo: 'acme/pro', role: 'addon', label: 'Pro' });
    fs.cpSync(path.join(s.tmp, 'git/acme/free.git'), path.join(s.tmp, 'git/acme/pro.git'), { recursive: true });
    const heads = readJson(path.join(s.tmp, 'heads.json')), sha = heads['acme/free#1'];
    put(path.join(s.tmp, 'heads.json'), { ...heads, 'acme/pro#1': sha });
    put(path.join(s.tmp, 'open.json'), { 'acme/pro': [{ number: 1, sha }], 'acme/free': [{ number: 1, sha }] });
    const pair = await run('pair', { MIU_PUBLISH_RESULT: 'new' });
    const line = 'OK with open problems: 1 new major problem, free PHP tests: 1 new failure (A::fresh). 1 free test also fails on dev.';
    assert.deepEqual(pair.next?.results.map((x) => [x.key, x.headline]), [['acme/free#1', line], ['acme/pro#1', line]], pair.out);
    for (const c of ['comment.md', 'comment-pro-1.md']) assert.ok(read(path.join(s.runs, 'pair', c)).includes(line), c);
  } finally { await s.end(); }
});

test('a run that cannot test ends its fast check before it gives its claim back', { timeout: 120000 }, async () => {
  const s = server();
  let check = null;
  try {
    put(path.join(s.tmp, 'files.json'), ['free.php']);
    put(path.join(s.tmp, 'profiles/free.json'), { repo: 'acme/free', role: 'main', label: 'Free', base_branch: 'main',
      fast_checks: [{ label: 'slow', when: '.', cmd: `trap '' TERM; echo $$ > ${s.tmp}/check; while :; do sleep 0.2; done` }] });
    // rexenv does not answer, which qa-run learns before the check starts and acts on after.
    const c = spawn(process.execPath, [path.join(ROOT, 'bin/qa-run'), '--repo', 'acme/free', '--pr', '1', '--dry-run', '--model', 'gpt-6-luna', '--run-dir', path.join(s.runs, 'x')], { env: s.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; for (const o of [c.stdout, c.stderr]) o.on('data', (d) => { out += d; });
    const code = await new Promise((r) => c.on('exit', r));
    check = Number(read(path.join(s.tmp, 'check')));
    assert.equal(code, 0, out);
    assert.match(out, /check slow: running[\s\S]*waiting: not testing until this is fixed: .*rexenv is not ready/);
    assert.ok(check > 1, out);
    assert.ok(!alive(check), 'the check has ended');
    assert.deepEqual(fs.readdirSync(s.claims), []);
  } finally { if (check > 1) { try { process.kill(-check, 'SIGKILL'); } catch { /* gone */ } } await s.end(); }
});

test('a run ended right after its first label change: the labels go back', { timeout: 120000 }, async () => {
  const s = server();
  try {
    put(path.join(s.runs, '.queue.json'), [{ repo: 'acme/free', pr: 1, why: 'x', by: 'person', at: 1, launch: { model: 'gpt-6-luna', dryRun: false } }]);
    put(path.join(s.tmp, 'die.json'), { label: true });
    await s.start();
    await until(() => `it was ended: ${s.log}`, () => !fs.existsSync(path.join(s.tmp, 'die.json')));
    const labels = () => readJson(path.join(s.tmp, 'labels.json'))?.['acme/free#1'];
    assert.deepEqual(labels(), ['mine', 'Test Ongoing']);
    await until(() => `put back: ${s.log}`, () => labels()?.join() === 'mine', 45);
  } finally { await s.end(); }
});

test('nothing starts while the line cannot be saved; then it starts once', { timeout: 120000 }, async () => {
  const s = server();
  try {
    await s.start();
    // A folder in its place, so that no write of it works.
    const file = path.join(s.runs, '.queue.json');
    fs.rmSync(file, { force: true });
    put(path.join(file, 'x'), '');
    await s.cli('start', 'acme/free#1');
    await until(() => `said so: ${s.log}`, () => /could not save the line/.test(s.log) || s.names().length, 20);
    await new Promise((r) => setTimeout(r, 17000)); // one round of the queue
    assert.deepEqual(s.names(), [], s.log);
    fs.rmSync(file, { recursive: true });
    await until(() => `an agent: ${s.log}`, () => s.agents().length, 40);
    assert.equal(s.names().length, 1);
    assert.deepEqual(readJson(file), []);
  } finally { await s.end(); }
});

test('a saved line that cannot be read is kept, and nothing starts until a person moved it away', { timeout: 120000 }, async () => {
  const s = server();
  const bad = () => fs.readdirSync(s.runs).filter((f) => f.startsWith('.queue.json.bad-'));
  try {
    put(path.join(s.runs, '.queue.json'), '[{"repo": "acme/fr');
    await s.start();
    assert.equal(bad().length, 1, s.log);
    await s.cli('start', 'acme/free#1');
    // Also after a restart, with a line that can be read again.
    await s.kill();
    await s.start();
    await new Promise((r) => setTimeout(r, 17000)); // one round of the queue
    assert.deepEqual(s.names(), [], s.log);
    assert.match(s.log, /queue held: the saved queue could not be read\. Look at .*\.queue\.json\.bad-\d+/);
    assert.equal(read(path.join(s.runs, bad()[0])), '[{"repo": "acme/fr');
    fs.renameSync(path.join(s.runs, bad()[0]), path.join(s.tmp, 'seen'));
    await until(() => `an agent: ${s.log}`, () => s.agents().length, 40);
  } finally { await s.end(); }
});

test('a request whose run is over does not start again from an old saved line', { timeout: 120000 }, async () => {
  const s = server();
  try {
    put(path.join(s.tmp, 'agent-ends'), '');
    await s.start();
    await s.cli('start', 'acme/free#1');
    const entry = await until(() => `started: ${s.log}`, () => readJson(path.join(s.runs, s.names()[0] ?? 'none', 'queue-entry.json')));
    await until(() => `over: ${s.log}`, () => !fs.existsSync(path.join(s.runs, s.names()[0], 'queue-entry.json')));
    await s.kill();
    put(path.join(s.runs, '.queue.json'), [entry]);
    await s.start();
    await new Promise((r) => setTimeout(r, 20000)); // one round of the queue
    assert.equal(s.names().length, 1, s.log);
    assert.deepEqual(readJson(path.join(s.runs, '.queue.json')), []);
  } finally { await s.end(); }
});

// ---- before a run starts (lib/preflight.mjs)
const person = (repo, pr, more = {}) => ({ repo, pr, why: 'x', by: 'person', held: false, full: false, force: false, note: '', at: pr, ...more });
const line = (s) => readJson(path.join(s.runs, '.queue.json')) ?? [];
const upAt = (sha) => ({ state: 'following', applied: true, appliedHead: sha });
const stacksOf = (rows) => ({ base: { key: 'base', name: 'pr-hub-base', permanent: true, ...upAt('d') }, ...Object.fromEntries(rows.map(([n, s]) => [`acme/hub#${n}`, { key: `acme/hub#${n}`, name: `pr-hub-${n}`, ...s }])) });
const posted = (s) => read(path.join(s.tmp, 'writes.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l).path);
const onStacks = { stacks: { on: true } };

test('two pull requests wait for their stacks, which are asked for, and the one behind them starts; ready, the next one starts by itself', { timeout: 180000 }, async () => {
  const s = server({ hubs: [3, 4], config: onStacks });
  try {
    put(path.join(s.tmp, 'agent-ends'), '');
    put(path.join(s.runs, '.queue.json'), [person('acme/hub', 3), person('acme/hub', 4, { by: 'earlier' }), person('acme/free', 1)]);
    await s.start();
    await until(() => `the ready one: ${s.log}`, () => s.agents().length);
    assert.match(s.names().join(), /^free-1-/);
    assert.deepEqual(line(s).map((q) => [q.pr, q.notReady.tries]), [[3, 1], [4, 1]], 'they keep their places');
    const asked = await until('their stacks', () => { const x = readJson(path.join(s.runs, '.stacks.json')); return x?.base && x; });
    assert.ok(asked['acme/hub#3'] && asked['acme/hub#4']);
    const { out } = await s.cli('status');
    assert.match(out, /1\. acme\/hub#3  not ready .*\n\s+The pr Hub stack for acme\/hub#3 is not ready: it is not up yet \(tried 1\)/);
    const page = await (await fetch(`http://127.0.0.1:${s.port}/api/prs`)).json();
    const row = page.prs.find((p) => p.repo === 'acme/hub' && p.number === 4);
    assert.deepEqual([row.state, row.waits, row.notReady.tries], ['queued', 'notready', 1]);
    assert.deepEqual(posted(s).filter((p) => p.includes('acme/hub')), [], 'nothing is written on them');
    // Its stack is up, and its pause is over.
    await until('the run is over', () => !fs.readdirSync(s.claims).length);
    await s.kill();
    put(path.join(s.runs, '.stacks.json'), stacksOf([[3, { state: 'waiting' }], [4, upAt('4'.repeat(40))]]));
    put(path.join(s.runs, '.queue.json'), line(s).map((q) => ({ ...q, notReady: { ...q.notReady, next: 1 } })));
    await s.start();
    await until(() => `hub 4: ${s.log}`, () => s.names().some((n) => n.startsWith('hub-4-')));
    assert.ok(!s.names().some((n) => n.startsWith('hub-3-')));
    assert.equal(line(s).find((q) => q.pr === 3).notReady.tries, 2, 'its second try');
  } finally { await s.end(); }
});

test('a stack that never comes ends with a person; a push starts the count again, and so does a person', { timeout: 180000 }, async () => {
  const s = server({ hubs: [3, 4], config: onStacks });
  try {
    const mark = (n, sha) => ({ why: 'x', heads: { [`acme/hub#${n}`]: sha }, tries: 7, asked: true, person: false, next: 1 });
    put(path.join(s.runs, '.stacks.json'), stacksOf([[3, { state: 'waiting' }], [4, { state: 'waiting' }]]));
    put(path.join(s.runs, '.queue.json'), [person('acme/hub', 3, { notReady: mark(3, '3'.repeat(40)) }), person('acme/hub', 4, { notReady: { ...mark(4, 'before the push'), tries: 8, person: true, next: null } })]);
    await s.start();
    await until(() => `both looked at: ${s.log}`, () => line(s)[0]?.notReady?.person && line(s)[1]?.notReady?.tries === 1);
    assert.match(s.log, /acme\/hub#3 waits: The pr Hub stack pr-hub-3 is not ready: it is waiting for its turn to be built\. It needs a person now/);
    assert.match((await s.cli('status')).out, /acme\/hub#3  not ready, needs a person: start it to try again/);
    await s.cli('start', 'acme/hub#3');
    await until(() => `tried again: ${s.log}`, () => line(s).find((q) => q.pr === 3)?.notReady?.tries === 1);
    assert.deepEqual(s.names(), [], 'no run was spent');
  } finally { await s.end(); }
});

test('a crash between the check and the claim loses nothing and starts nothing twice', { timeout: 180000 }, async () => {
  const s = server({ hubs: [3], config: onStacks });
  try {
    put(path.join(s.runs, '.stacks.json'), stacksOf([[3, upAt('3'.repeat(40))]]));
    put(path.join(s.runs, '.queue.json'), [person('acme/hub', 3, { notReady: { why: 'x', heads: {}, tries: 2, asked: true, person: false, next: 1 } })]);
    put(path.join(s.tmp, 'die.json'), { file: 'pair.json' });
    await s.start();
    await until(() => `the run died before its claim: ${s.log}`, () => !fs.existsSync(path.join(s.tmp, 'die.json')));
    // By then the stack is gone.
    put(path.join(s.runs, '.stacks.json'), stacksOf([[3, { state: 'removed' }]]));
    await until(() => `back in line, and looked at again: ${s.log}`, () => line(s)[0]?.notReady?.tries === 3);
    assert.match(s.log, /the run of acme\/hub#3 ended before it had its place; it is back in the line/);
    assert.equal(s.names().length, 1);
    assert.equal(line(s).length, 1);
  } finally { await s.end(); }
});

test('a run that dies before it has its place goes back in line once, wherever it died and whoever cleaned up; one a person stopped does not', { timeout: 300000 }, async () => {
  for (const at of [{ file: 'qa-run.json' }, { file: 'pr.json' }, { file: 'pair.json' }, { file: 'companion.json' }, { file: 'qa-run.json', after: 'companion.json' }]) {
    const s = server(), what = JSON.stringify(at);
    try {
      put(path.join(s.tmp, 'agent-ends'), '');
      put(path.join(s.runs, '.queue.json'), [person('acme/free', 1, { launch: { model: 'gpt-6-luna', dryRun: true } })]);
      put(path.join(s.tmp, 'die.json'), at);
      await s.start();
      await until(() => `it died at ${what}: ${s.log}`, () => !fs.existsSync(path.join(s.tmp, 'die.json')));
      const [first] = s.names(), entry = path.join(s.runs, first, 'queue-entry.json');
      // One that never said it is there is given a minute; not here.
      if (!at.after && at.file === 'qa-run.json') fs.utimesSync(entry, 1, 1);
      // A crash clean-up that came before the queue looked.
      else if (at.file === 'pair.json') put(path.join(s.runs, first, 'cleanup.json'), { why: 'x' });
      await until(() => `a second run after ${what}: ${s.log}`, () => s.agents().length, 60);
      assert.match(s.log, /the run of acme\/free#1 (never began|ended before it had its place); it is back in the line/);
      await until('it is over', () => !fs.existsSync(path.join(s.runs, s.names().find((n) => n !== first), 'queue-entry.json')));
      assert.deepEqual([s.names().length, line(s)], [2, []], what);
    } finally { await s.end(); }
  }
  const s = server();
  try {
    put(path.join(s.tmp, 'hang-read'), '/repos/acme/free/pulls/1');
    put(path.join(s.runs, '.queue.json'), [person('acme/free', 1)]);
    await s.start();
    const [name] = await until(() => `it reads: ${s.log}`, () => { const n = s.names(); return n[0] && s.note(n[0]).includes('gather') && n; });
    assert.equal(readJson(path.join(s.runs, name, 'qa-run.json')).claimed, false);
    const r = await fetch(`http://127.0.0.1:${s.port}/api/runs/${name}/stop`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-qa-dashboard': '1', origin: `http://127.0.0.1:${s.port}` }, body: '{}' });
    assert.deepEqual(await r.json(), { ok: true });
    await new Promise((ok) => setTimeout(ok, 17000)); // one round of the queue
    assert.deepEqual([s.names().length, line(s)], [1, []], s.log);
  } finally { await s.end(); }
});

test('a run of an older version, which does not say whether it has its place, goes back once only when it died before its claim', { timeout: 120000 }, async () => {
  const s = server({ config: { paused: true } });
  try {
    for (const [n, file] of [[1, null], [2, 'context/companion.json'], [3, 'cleanup.json']]) {
      const dir = path.join(s.runs, `free-${n}-older`);
      put(path.join(dir, 'queue-entry.json'), person('acme/free', n, { id: `id-${n}` }));
      put(path.join(dir, 'qa-run.json'), { pid: 999999999, repo: 'acme/free', pr: n, started: new Date().toISOString() });
      if (file) put(path.join(dir, file), {});
    }
    await s.start();
    await until(() => `all looked at: ${s.log}`, () => s.names().every((n) => !fs.existsSync(path.join(s.runs, n, 'queue-entry.json'))), 40);
    assert.deepEqual(line(s).map((q) => [q.pr, q.startTries]), [[1, 1]]);
    await s.kill();
    await s.start();
    await new Promise((r) => setTimeout(r, 17000)); // one round of the queue
    assert.deepEqual(line(s).map((q) => [q.pr, q.startTries]), [[1, 1]]);
  } finally { await s.end(); }
});

test('a request whose three starts died waits for a person or a push, says why, and the others go on', { timeout: 300000 }, async () => {
  const s = server({ config: { preflight: false } });
  try {
    const heads = readJson(path.join(s.tmp, 'heads.json')), open = (sha) => put(path.join(s.tmp, 'open.json'), { 'acme/free': [{ number: 1, sha }] });
    const stuck = () => line(s).find((q) => q.pr === 1)?.notReady?.died, starts = () => s.names().filter((n) => n.startsWith('free-1-')).length;
    open('a'.repeat(40));
    put(path.join(s.tmp, 'agent-ends'), '');
    // GitHub does not know it, so each start ends as it reads it.
    put(path.join(s.tmp, 'heads.json'), { ...heads, 'acme/free#1': undefined });
    put(path.join(s.runs, '.queue.json'), [person('acme/free', 1), person('acme/free', 2)]);
    await s.start();
    await until(() => `it needs a person: ${s.log}`, stuck, 90);
    assert.equal(starts(), 3);
    await until(() => `the one behind it: ${s.log}`, () => s.agents().length);
    assert.match((await s.cli('status')).out, /1\. acme\/free#1  not ready, needs a person.*\n\s+stopped 3 times before it began; needs a person\. Last: .*Not Found/);
    assert.deepEqual([line(s)[0].notReady.heads, line(s)[0].startTries], [{ 'acme/free#1': 'a'.repeat(40) }, undefined]);
    // A person releases it: three starts more.
    await until('the other is over', () => !fs.readdirSync(s.claims).length);
    await s.cli('start', 'acme/free#1');
    await until(() => `again: ${s.log}`, () => starts() === 6 && stuck(), 90);
    // Restarted without a push it waits on; with one it starts.
    await s.kill();
    await s.start();
    await new Promise((r) => setTimeout(r, 17000)); // one round of the queue
    assert.deepEqual([starts(), stuck()], [6, true]);
    await s.kill();
    put(path.join(s.tmp, 'heads.json'), heads); open(heads['acme/free#1']);
    await s.start();
    await until(() => `after the push: ${s.log}`, () => s.agents().length === 2, 60);
    assert.deepEqual([starts(), line(s)], [7, []]);
  } finally { await s.end(); }
});

test('a stack that cannot be asked for holds up its own pull request, not the others or dev', { timeout: 120000 }, async () => {
  const s = server({ hubs: [3, 4], config: onStacks });
  try {
    put(path.join(s.runs, '.want-fails'), '3');
    put(path.join(s.runs, '.queue.json'), [person('acme/hub', 3), person('acme/hub', 4)]);
    await s.start();
    await until(() => `the others: ${s.log}`, () => { const x = readJson(path.join(s.runs, '.stacks.json')); return x?.base && x['acme/hub#4'] && !x['acme/hub#3']; });
    await until(() => `it says so: ${s.log}`, () => /stack of acme\/hub#3: no such branch/.test(s.log));
    assert.deepEqual(line(s).map((q) => [q.pr, q.notReady.tries]), [[3, 1], [4, 1]]);
  } finally { await s.end(); }
});

test('a push between the check and the claim: the run stops there, changes nothing and goes back in line', { timeout: 180000 }, async () => {
  const s = server({ hubs: [3], config: onStacks });
  try {
    put(path.join(s.runs, '.stacks.json'), stacksOf([[3, upAt('3'.repeat(40))]]));
    // The dashboard's list still has the old head, and the run reads the new one.
    put(path.join(s.tmp, 'heads.json'), { 'acme/hub#3': '5'.repeat(40) });
    put(path.join(s.runs, '.queue.json'), [person('acme/hub', 3)]);
    await s.start();
    await until(() => `back in line: ${s.log}`, () => line(s)[0]?.notReady);
    assert.match(line(s)[0].notReady.why, /pr-hub-3 is not ready: it is at 3333333, not 5555555/);
    assert.deepEqual([s.names().length, posted(s), fs.readdirSync(s.claims)], [1, [], []]);
    // The dashboard sees the push: looked at again at once, from the first try.
    put(path.join(s.tmp, 'open.json'), { 'acme/hub': [{ number: 3, sha: '5'.repeat(40) }] });
    await until(() => `the push: ${s.log}`, () => line(s)[0]?.notReady?.heads['acme/hub#3'] === '5'.repeat(40), 150);
    assert.deepEqual([line(s)[0].notReady.tries, s.names().length], [1, 1]);
  } finally { await s.end(); }
});

test('a check that fails lets the run start, and so does the setting', { timeout: 180000 }, async () => {
  for (const off of [false, true]) {
    const s = server({ hubs: [3], config: { ...onStacks, ...(off ? { preflight: false } : {}) } });
    try {
      if (!off) put(path.join(s.tmp, 'ask-fails'), '');
      put(path.join(s.runs, '.queue.json'), [person('acme/hub', 3)]);
      await s.start();
      await until(() => `it starts: ${s.log}`, () => s.names().length);
      if (!off) assert.match(s.log, /queue: acme\/hub#3 could not be checked \(.*\); starting it/);
    } finally { await s.end(); }
  }
});

test('at the plan\'s usage limit no other run starts, from the line or by hand, until a person resumes the queue', { timeout: 180000 }, async () => {
  const s = server();
  try {
    const codex = path.join(s.tmp, 'codex');
    put(codex, read(codex).replace('trap', `echo '{"type":"error","message":"You’ve hit your usage limit. Visit https://x.test/usage to purchase more credits or try again at Dec 6th, 2099 5:01 AM."}'; cat > /dev/null; exit 1\ntrap`), 0o755);
    put(path.join(s.runs, '.queue.json'), [person('acme/free', 1), person('acme/free', 2)]);
    await s.start();
    await until(() => `held: ${s.log}${s.names().map((n) => s.note(n) + read(path.join(s.runs, n, 'qa-run.out')).slice(-1500))}`, () => /queue held: .*usage limit is reached/.test(s.log), 90);
    assert.match((await s.cli('status')).out, /On hold: .*Tests go on 6 Dec.*pause and resume the queue/);
    assert.equal(s.agents().length, 1);
    const c = spawn(process.execPath, [path.join(ROOT, 'bin/qa-run'), '--repo', 'acme/free', '--pr', '2', '--dry-run', '--model', 'gpt-6-luna', '--run-dir', path.join(s.runs, 'by-hand')], { env: s.env, stdio: 'ignore' });
    assert.equal(await new Promise((r) => c.on('exit', r)), 0);
    assert.match(readJson(path.join(s.runs, 'by-hand/waiting.json')).reasons[0], /usage limit is reached/);
    assert.equal(s.agents().length, 1);
    await s.cli('pause'); await s.cli('resume');
    await until(() => `tried again: ${s.log}`, () => s.agents().length === 2);
  } finally { await s.end(); }
});

test('a limit on one account holds its own requests only: the others start, and a run it stops goes to the back and is tried when the limit ends', { timeout: 240000 }, async () => {
  const until2099 = Date.UTC(2099, 11, 6), row = async (s, key) => (await (await fetch(`http://127.0.0.1:${s.port}/api/prs`)).json()).control.queue.find((q) => q.key === key);
  const limit = (s, engine) => { const at = path.join(s.runs, '.usage-limit.json'); put(at, spawnSync(process.execPath, ['--input-type=module', '-e', `const { recordLimit } = await import(${JSON.stringify(path.join(ROOT, 'lib/preflight.mjs'))}); recordLimit(${JSON.stringify(s.runs)}, '${engine}', 'plan', 'You hit your usage limit');`], { env: { ...s.env, NODE_OPTIONS: '' }, encoding: 'utf8' }).status === 0 ? { [engine]: { ...readJson(at)[engine], until: until2099 } } : 'no limit'); };
  const codex = { model: 'gpt-6-luna', dryRun: true }, both = { model: 'claude-opus-5-5', connections: { claude: 'plan', codex: 'plan' } };
  // Claude, the one in Settings, is at its limit: a request for Codex behind it starts.
  let s = server({ config: both });
  try {
    limit(s, 'claude');
    put(path.join(s.tmp, 'agent-ends'), '');
    put(path.join(s.runs, '.queue.json'), [person('acme/free', 2), person('acme/free', 1, { launch: codex })]);
    await s.start();
    await until(() => `the Codex one: ${s.log}`, () => s.agents().length);
    assert.match(s.names().join(), /^free-1-/);
    const q = await row(s, 'acme/free#2');
    assert.deepEqual([q.waits, q.notReady.next], ['account', until2099]);
    assert.match(q.notReady.why, /usage limit is reached/);
  } finally { await s.end(); }
  // Codex is at its limit and Settings says Claude: a request for Codex does not start at all.
  s = server({ config: both });
  try {
    limit(s, 'codex');
    put(path.join(s.runs, '.queue.json'), [person('acme/free', 1, { launch: codex })]);
    await s.start();
    await until(() => `held: ${s.log}`, () => /queue held: Codex's usage limit is reached/.test(s.log));
    assert.deepEqual([s.names(), line(s).length], [[], 1]);
  } finally { await s.end(); }
  // The limit is reached while a run reads its pull request.
  s = server();
  try {
    put(path.join(s.tmp, 'hang-read'), '/repos/acme/free/pulls/1');
    put(path.join(s.runs, '.queue.json'), [person('acme/free', 1), person('acme/free', 2)]);
    await s.start();
    await until(() => `it reads: ${s.log}`, () => s.names()[0] && s.note(s.names()[0]).includes('gather'));
    limit(s, 'codex');
    fs.rmSync(path.join(s.tmp, 'hang-read'));
    await until(() => `back in line: ${s.log}`, () => line(s).length === 2);
    assert.deepEqual(line(s).map((q) => q.pr), [2, 1]);
    await new Promise((r) => setTimeout(r, 17000)); // one round of the queue
    const q = await row(s, 'acme/free#1');
    assert.deepEqual([q.waits, q.notReady.next, s.names().length, s.agents()], ['account', until2099, 1, []], s.log);
  } finally { await s.end(); }
});

test('an approval between the dashboard read and worker startup prevents an automatic retest', { timeout: 60000 }, async () => {
  const s = server({ config: { autoTest: true, rulesForAll: false } });
  try {
    // The fake pull request has no labels. The worker's later label read sees the approval.
    const labels = { 'acme/free#1': ['Tested & Ready For Merge'] };
    put(path.join(s.tmp, 'labels.json'), labels);
    put(path.join(s.runs, '.queue.json'), [{ repo: 'acme/free', pr: 1, why: 'new commits', by: 'auto', at: 1 }]);
    await s.start();
    await until(() => s.log, () => s.names().some((n) => s.note(n).includes('automatic test stopped')), 40);
    assert.deepEqual(readJson(path.join(s.tmp, 'labels.json')), labels);
    assert.equal(s.agents().length, 0);
    assert.equal(read(path.join(s.tmp, 'writes.jsonl')), '');
  } finally { await s.end(); }
});
