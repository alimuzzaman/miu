// What a crashed or killed run held stays its own until its agent has ended and
// the dashboard has cleaned up after it: real dashboards, real qa-runs and real
// orphans, with GitHub, rexenv and the Codex CLI faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE = path.join(ROOT, 'test/fixtures/fake-github.mjs');
const put = (f, v, mode) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v), { mode }); };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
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
function server({ config = {} } = {}) {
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
  put(path.join(tmp, 'codex'), `#!/usr/bin/env bash
case "$*" in *--version*) echo 'codex-cli 1'; exit;; 'login status') echo 'Logged in using ChatGPT'; exit;; esac
echo "$$" >> ${tmp}/agents
[ -e ${tmp}/agent-ends ] && exit
trap '' TERM
while :; do sleep 0.2; done
`, 0o755);
  // The dashboard looks for runs started from a terminal; those of another test are not its own.
  put(path.join(tmp, 'bin/pgrep'), '#!/bin/sh\nexit 1\n', 0o755);
  const env = { ...process.env, HOME: tmp, PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, MIU_PROFILES: path.join(tmp, 'profiles'), MIU_AUTH: '', MIU_HOST: '127.0.0.1', MIU_SANDBOX_USER: '', MIU_SANDBOX_WORKER: '', MIU_AGENT_USER: '', GITHUB_TOKEN: 'test', CLOUDINARY_URL: '', AGENT_NOTES_MCP_URL: '',
    GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'), QA_CACHE_DIR: cache, QA_CODEX_BIN: path.join(tmp, 'codex'), QA_REX_BIN: path.join(ROOT, 'test/fixtures/fake-rex.mjs'), FAKE_GITHUB: tmp, FAKE_REX: tmp, NODE_OPTIONS: `--import=file://${FAKE}` };
  for (const k of ['QA_LANE', 'NODE_TEST_CONTEXT']) delete env[k];
  const kids = [];
  const s = { tmp, runs, claims, cache, env, log: '', dash: null,
    async start() {
      const child = s.dash = spawn(process.execPath, [path.join(ROOT, 'bin/qa-dashboard'), '--port', String(await freePort()), '--runs', runs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      kids.push(child);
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
    worker(name, names, { sites = [], cleanup = true, at = path.join(runs, name) } = {}) {
      put(path.join(tmp, 'qa-run.mjs'), `import { spawn } from 'node:child_process';
        const { claim } = await import(${JSON.stringify(path.join(ROOT, 'lib/claims.mjs'))});
        const [dir, names, sites, cleanup] = process.argv.slice(2);
        if (names !== '[]') { const c = claim(${JSON.stringify(claims)}, dir.split('/').pop(), JSON.parse(names), { cleanup: cleanup === 'true' }); if (!c.release) { console.log(JSON.stringify(c)); process.exit(); } for (const x of JSON.parse(sites)) c.made?.(x); }
        const kid = spawn('sleep', ['300'], { stdio: 'ignore' });
        console.log(kid.pid);
        setInterval(() => {}, 1000);`);
      const child = spawn(process.execPath, [path.join(tmp, 'qa-run.mjs'), path.join(runs, name), JSON.stringify(names), JSON.stringify(sites), String(cleanup)], { env: { ...env, NODE_OPTIONS: '' }, detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
      kids.push(child);
      return new Promise((resolve) => child.stdout.once('data', (d) => { const v = JSON.parse(String(d)); resolve(typeof v === 'number' ? { child, kid: v } : v); }))
        .then((w) => { if (w.child) put(path.join(at, 'qa-run.json'), { pid: child.pid, repo: 'acme/free', pr: 12, started: new Date().toISOString() }); return w; });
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

test('a claim says what a dead run left, waits for it, and never longer than its limit', { timeout: 60000 }, async () => {
  const s = server();
  const age = () => { const f = path.join(s.claims, fs.readdirSync(s.claims).find((x) => x.endsWith('.ended'))); const t = new Date(Date.now() - 16 * 60 * 1000); fs.utimesSync(f, t, t); };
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
    age();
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

test('the clean-up deletes the sites a run made and no other; it does not start over what a restart cut short', { timeout: 120000 }, async () => {
  const s = server();
  const site = (id, domain) => ({ id, domain: `${domain}.scratch.rex` });
  const left = () => readJson(path.join(s.tmp, 'sites.json')).map((x) => x.id);
  try {
    const mine = site('s1', 'qa12-a');
    put(path.join(s.tmp, 'sites.json'), [mine, site('s2', 'qa123-b'), site('s3', 'qa12-other-repo')]);
    const w = await s.worker('free-12-x', ['lane:', 'pr:acme/free#12'], { sites: [mine] });
    put(path.join(s.runs, 'free-12-x/context/pr.json'), { number: 12, url: 'https://github.com/acme/free/pull/12' });
    put(path.join(s.runs, 'free-12-x/labels-before.json'), { repo: 'acme/free', pr: 12, labels: ['mine'], members: [{ repo: 'acme/free', pr: 12, labels: ['mine'] }] });
    await die(w); process.kill(w.kid, 'SIGKILL');
    // The dashboard before this one began the clean-up and died in it.
    put(path.join(s.runs, 'free-12-x/cleanup.json'), { at: new Date().toISOString(), why: 'x' });
    await s.start();
    await until(() => `cleaned up: ${s.log}`, () => !left().includes('s1'));
    await until('the claim goes', () => !fs.readdirSync(s.claims).length);
    assert.deepEqual(left(), ['s2', 's3']);
    assert.deepEqual(readJson(path.join(s.tmp, 'labels.json'))['acme/free#12'], ['mine']);
  } finally { await s.end(); }
});

test('a run from before sites were recorded: its exact number only, and none once a live run may own them', { timeout: 120000 }, async () => {
  for (const taken of [false, true]) {
    const s = server();
    const left = () => readJson(path.join(s.tmp, 'sites.json'))?.map((x) => x.id);
    try {
      put(path.join(s.tmp, 'sites.json'), [{ id: 's1', domain: 'qa12-a.scratch.rex' }, { id: 's2', domain: 'qa123-b.scratch.rex' }]);
      put(path.join(s.runs, 'free-12-old/qa-run.json'), { pid: 0, repo: 'acme/free', pr: 12, started: new Date().toISOString() });
      put(path.join(s.runs, 'free-12-old/context/pr.json'), { number: 12, url: 'https://github.com/acme/free/pull/12' });
      if (taken) {
        // Number 12 of another repo, whose run shows up while the sites are being listed.
        const at = path.join(s.tmp, 'pro-12-live');
        await s.worker('pro-12-live', [], { at });
        put(path.join(at, 'qa-run.json'), { ...readJson(path.join(at, 'qa-run.json')), repo: 'acme/pro' });
        put(path.join(s.tmp, 'during.json'), { from: at, to: path.join(s.runs, 'pro-12-live') });
      }
      await s.start();
      await until(() => `swept: ${s.log}`, () => (taken ? !fs.existsSync(path.join(s.tmp, 'during.json')) : !left()?.includes('s1')));
      await new Promise((r) => setTimeout(r, 1500));
      assert.deepEqual(left(), taken ? ['s1', 's2'] : ['s2']);
    } finally { await s.end(); }
  }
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
