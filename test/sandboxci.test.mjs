import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSandboxCi, sandboxCiProblem, reposNeeded, manifestRepos, deployKeyRepos, lockWithoutDists, sweepMirrorCopies, resultOf, fastCheckOutput, TIMED_OUT, adoptSandboxCi, liveTokenUntil, TOKEN_LIFE_MS, enableCiText } from '../lib/sandboxci.mjs';
import { createFastChecks } from '../lib/fastchecks.mjs';
import { prCiProblem, jobsOf, ciRunCommit, siblingPaths, shipSibling, runningJobs, forkOf, workflowsAt, createCi, parseWorkflows } from '../lib/ci.mjs';

const WORKER = fileURLToPath(new URL('../bin/miu-sandbox-ci', import.meta.url));
const MIRROR = fileURLToPath(new URL('../bin/miu-ci-mirror', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-sandboxci-'));
const check = { label: 'CI', sandbox_ci: { workflow: '.github/workflows/test.yml', job: 'a' } };
// The worker's workflow policy needs PyYAML, which the installer adds on a server.
const hasYaml = spawnSync('python3', ['-c', 'import yaml']).status === 0;
const needsYaml = { skip: hasYaml ? false : 'needs python3 with PyYAML' };
const OK = 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n';
const script = (file, body) => fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
// Root's /etc/miu/ci-secret-names on the server; here the test's own account stands in for root.
const SELF = `${process.getuid()}:${process.getgid()}`;
const namesList = (text, mode = 0o644) => { const f = path.join(fs.mkdtempSync(path.join(tmp, 'names-')), 'ci-secret-names'); fs.writeFileSync(f, text); fs.chmodSync(f, mode); return f; };
// Root's stamp for the CI network (bin/miu-ci-net), naming the network the stand-in docker reports.
const NET_ID = 'f00dfeed'.repeat(8);
const netStamp = (id = NET_ID, mode = 0o644) => { const f = path.join(fs.mkdtempSync(path.join(tmp, 'net-')), 'ok'); fs.writeFileSync(f, `${id}\n`); fs.chmodSync(f, mode); return f; };
const netDocker = (body) => `if [ "$1 $2 $3 $4" = "network inspect -f {{.Id}}" ]; then [ "$5" = miu-ci ] && echo ${NET_ID}; exit 0; fi\n${body}`;
const git = (dir, ...args) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

// A pull request's checkout: one commit, plus a file that was never committed.
function repo(extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'repo-'));
  const files = { '.github/workflows/test.yml': OK, 'code.php': '<?php\n', ...extra };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'x');
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'not in the commit');
  return dir;
}

// `sudo` is the only stand-in on the way: it records how it was called and
// runs the worker, the same as the rule install.sh writes.
// The CI lock files root makes (bin/miu-release), the live marks' folder, and the drain's stamp (lib/sandboxci.mjs).
function lockFolder(dir = fs.mkdtempSync(path.join(tmp, 'lock-'))) {
  for (const f of ['ci.lock', 'ci.lock.gate']) if (!fs.existsSync(path.join(dir, f))) fs.writeFileSync(path.join(dir, f), '', { mode: 0o644 });
  enableCiText(dir, undefined, 0);
  return dir;
}
function server({ worker, home, docker = 'exit 0', lockDir = lockFolder() }) {
  const bin = fs.mkdtempSync(path.join(tmp, 'bin-'));
  script(path.join(bin, 'sudo'), `printf '%s\\n' "$@" > "${bin}/sudo-argv"\necho "$*" >> "${bin}/sudo-all"\nshift 4\nexec "$@"`);
  script(path.join(bin, 'timeout'), 'shift 3\nexec "$@"');
  // No gh login on this account (the worker's host check).
  script(path.join(bin, 'gh'), 'exit 1');
  script(path.join(bin, 'docker'), netDocker(docker));
  script(path.join(bin, 'curl'), `cat >> "${bin}/curl-stdin"\nprintf '%s\\n' "$@" >> "${bin}/curl-argv"\nprintf 204`);
  if (!hasYaml) script(path.join(bin, 'python3'), 'exit 0');
  return {
    lockDir,
    env: { ...process.env, MIU_CI_LOCK_DIR: lockDir, MIU_CI_LOCK: path.join(lockDir, 'ci.lock'), HOME: home ?? tmp, PATH: `${bin}:${process.env.PATH}`, MIU_SANDBOX_USER: 'ubuntu', MIU_SANDBOX_WORKER: worker ?? WORKER, TMPDIR: fs.mkdtempSync(path.join(tmp, 'run-')), MIU_CI_SLOTS_DIR: fs.mkdtempSync(path.join(tmp, 'slots-')), MIU_CI_FREE_MEM_GB: '20', MIU_CI_MIRRORS_CONF: path.join(tmp, 'no-deploy-keys'), MIU_CI_APPLY_LOCKS: path.join(tmp, 'no-apply.lock'), MIU_CI_RUNNER_UID: String(process.getuid()), MIU_CI_SECRET_NAMES: namesList('acme/r SLACK_WEBHOOK\n'), MIU_CI_SECRET_NAMES_OWNER: SELF, MIU_CI_NET_STAMP: netStamp(), MIU_CI_NET_STAMP_OWNER: String(process.getuid()) },
    sudoArgv: () => fs.readFileSync(path.join(bin, 'sudo-argv'), 'utf8').trim().split('\n'),
    sudoAll: () => fs.readFileSync(path.join(bin, 'sudo-all'), 'utf8').trim().split('\n'),
    curl: (f) => { try { return fs.readFileSync(path.join(bin, `curl-${f}`), 'utf8'); } catch { return ''; } },
  };
}

// A stand-in worker: takes the tar, prints what the test asks for.
function fakeWorker({ stdout = '', stderr = '', exit = 0, sleep = 0, ignoreTerm = false }) {
  const dir = fs.mkdtempSync(path.join(tmp, 'worker-'));
  fs.writeFileSync(path.join(dir, 'stdout'), stdout);
  fs.writeFileSync(path.join(dir, 'stderr'), stderr);
  const worker = path.join(dir, 'worker');
  script(worker, `${ignoreTerm ? "trap '' TERM\n" : ''}cat > /dev/null\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat "${dir}/stdout"\ncat "${dir}/stderr" >&2\nsleep ${sleep}\nexit ${exit}`);
  return { ...server({ worker }), worker, argv: () => fs.readFileSync(path.join(dir, 'argv'), 'utf8').trim().split('\n'), ran: () => fs.existsSync(path.join(dir, 'argv')) };
}

// The real worker, with a stand-in `sb` that keeps what it was given.
function sandboxHome({ stdout = '{"ok":true,"cells":[{"label":"a","status":"passed","exit_code":0,"output":"[t/a]   🏁  Job succeeded"}]}', plan = '{"jobs":[{"id":"a","cells":[{"matrix":{}}]}]}' } = {}) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const sb = path.join(home, 'sandbox/sb-src/sb');
  fs.mkdirSync(path.dirname(sb), { recursive: true });
  script(sb, `if [ "$2" = plan ]; then echo '${plan}'; exit 0; fi\nif [ "$3" = --help ]; then echo 'usage: sb ci run'; exit 0; fi\nprintf '%s\\n' "$@" > "${home}/argv"\ncat > "${home}/stdin"\necho "$TMPDIR" > "${home}/tmpdir"\nproject="$6"\necho "$project" > "${home}/project"\nfind "$project" -path "$project/.git" -prune -o -type f -print | sed "s#^$project/##" | LC_ALL=C sort > "${home}/files"\ngit -C "$project" rev-parse --is-inside-work-tree > "${home}/git"\ncat "$XDG_CONFIG_HOME/act/actrc" > "${home}/actrc"\necho '${stdout}'`);
  return { home, read: (f) => fs.readFileSync(path.join(home, f), 'utf8').trim() };
}

// The worker's first line: no CI secrets of Sandbox's own in this job.
const report = (cells) => 'miu-ci-secrets-class v3 none\nmiu-ci-result v2 ' + JSON.stringify({ ok: cells.every((c) => c.status === 'passed'), cells, miu_kept: 6000 }) + '\n';
// act 0.2.97 on xspeed-dev, 2026-11-30: a JavaScript action in a node-less
// container: image as the first step (first), after a run: step (later), and a
// run: step that prints the same error (printed).
const NONODE = Object.fromEntries(['first', 'later', 'printed'].map((n) => [n, fs.readFileSync(new URL(`./fixtures/ci-report/act-nonode-${n}.txt`, import.meta.url), 'utf8')]));

test('goes through the one sudo rule, as the configured account', async () => {
  const s = fakeWorker({ stdout: report([{ label: 'a', status: 'passed', exit_code: 0, output: '[t/a]   🏁  Job succeeded' }]) });
  const r = await runSandboxCi({ label: 'CI', sandbox_ci: { workflow: '.github/workflows/test.yml', job: 'php', matrix: { php: 8.3, db: 'mysql' }, event: 'push', timeout_minutes: 5 } }, repo(), s.env);
  assert.equal(r.status, 0);
  assert.deepEqual(s.sudoArgv().slice(0, 4), ['-n', '-H', '-u', 'ubuntu']);
  assert.equal(s.sudoArgv()[4], s.worker);
  assert.deepEqual(s.argv(), ['.github/workflows/test.yml', 'push', '300', 'php', 'php=8.3', 'db=mysql']);
});

test('defaults: a pull request, 30 minutes', async () => {
  const s = fakeWorker({ stdout: report([{ label: 'a', status: 'passed', exit_code: 0, output: '[t/a]   🏁  Job succeeded' }]) });
  await runSandboxCi(check, repo(), s.env);
  assert.deepEqual(s.argv(), ['.github/workflows/test.yml', 'pull_request', '1800', 'a']);
});

test('the worker runs the commit on this server and never asks for deploy steps', async () => {
  const sandbox = sandboxHome();
  const r = await runSandboxCi(check, repo(), server({ home: sandbox.home }).env);
  assert.equal(r.status, 0, JSON.stringify(r));
  const argv = sandbox.read('argv').split('\n');
  assert.deepEqual(argv.slice(0, 2), ['ci', 'run']);
  assert.match(argv[2], /\/\.github\/workflows\/test\.yml$/);
  assert.ok(argv.includes('--local'));
  assert.ok(!argv.includes('--remote'));
  assert.ok(!argv.includes('--allow-deploy'));
  assert.ok(argv.includes('--as-runner'), 'jobs run as runner, as on GitHub, not as root');
  // Only the artifact differences are accepted: a local run collects none.
  const accepted = argv.flatMap((a, i) => (a === '--accept-difference' ? [argv[i + 1]] : []));
  assert.deepEqual(accepted, ['sandbox.artifact-pattern-unsupported', 'sandbox.artifact-runner-temp-unsupported', 'sandbox.artifact-missing-semantics', 'sandbox.artifact-options-unsupported']);
  assert.equal(argv[argv.indexOf('--job') + 1], 'a');
  assert.equal(argv[argv.indexOf('--runtime') + 1], 'none');
  assert.equal(sandbox.read('files'), '.github/workflows/test.yml\ncode.php');
  assert.equal(sandbox.read('git'), 'true');
});

test('jobs do not get the Docker socket, and a committed .actrc is ignored', async () => {
  const sandbox = sandboxHome();
  await runSandboxCi(check, repo({ '.actrc': '--privileged\n' }), server({ home: sandbox.home }).env);
  // An act that restricts container options without the socket is told the worker's own policy decides (bin/miu-sandbox-ci).
  assert.match(sandbox.read('actrc'), /^--container-daemon-socket=-\n--no-cache-server(\n--container-options-policy=allow)?\n--network=miu-ci$/);
  assert.doesNotMatch(sandbox.read('files'), /actrc/);
});

test('a job runs on the CI network only while root\'s stamp names it, and is not run otherwise', needsYaml, async () => {
  const cases = [
    ['no stamp', { MIU_CI_NET_STAMP: path.join(tmp, 'no-such-stamp') }, /refused: the CI network miu-ci is not set up/],
    ['a stamp for another network', { MIU_CI_NET_STAMP: netStamp('0'.repeat(64)) }, /its stamp names another network/],
    ['a stamp others can write', { MIU_CI_NET_STAMP: netStamp(NET_ID, 0o666) }, /its stamp is not root's own/],
    ['a stamp of another account', { MIU_CI_NET_STAMP_OWNER: String(process.getuid() + 1) }, /its stamp is not root's own/],
  ];
  for (const [name, env, why] of cases) {
    const sandbox = sandboxHome();
    const r = await runSandboxCi(check, repo(), { ...server({ home: sandbox.home }).env, ...env });
    assert.match(r.notRun ?? '', why, `${name}: ${JSON.stringify(r)}`);
    assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false, `${name}: Sandbox was not called`);
  }
  // A docker that has no such network: the stamp names nothing there.
  const sandbox = sandboxHome();
  const s = server({ home: sandbox.home });
  const bin = s.env.PATH.split(':')[0];
  script(path.join(bin, 'docker'), 'exit 0');
  const r = await runSandboxCi(check, repo(), s.env);
  assert.match(r.notRun ?? '', /its stamp names another network/, JSON.stringify(r));
});

test('a job with services stays on the host network, said in a note, since act gives it a network of its own', needsYaml, async () => {
  const sandbox = sandboxHome();
  const wf = 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    needs: db\n    steps: [{ run: id }]\n  db:\n    runs-on: ubuntu-latest\n    services:\n      pg:\n        image: postgres:16-alpine\n        ports: ["5433:5432"]\n    steps: [{ run: id }]\n';
  // Without a stamp: a job with services does not need one.
  const r = await runSandboxCi(check, repo({ '.github/workflows/test.yml': wf }), { ...server({ home: sandbox.home }).env, MIU_CI_NET_STAMP: path.join(tmp, 'no-such-stamp') });
  assert.equal(r.status, 0, JSON.stringify(r));
  assert.doesNotMatch(sandbox.read('actrc'), /--network/);
  // No cache server for it either: a job could leave a token there for the next one.
  assert.match(sandbox.read('actrc'), /^--no-cache-server$/m);
  assert.match(r.log, /^Note: job db has services, so it ran on this server's own network, not on miu-ci/m);
});

test('every job container is capped and kept in miu-ci.slice', async () => {
  const sandbox = sandboxHome();
  await runSandboxCi(check, repo(), server({ home: sandbox.home }).env);
  const argv = sandbox.read('argv').split('\n');
  const limits = argv.flatMap((a, i) => (a === '--container-limit' ? [argv[i + 1]] : []));
  assert.deepEqual(limits, ['memory=2g', 'cpus=2', 'cgroup-parent=miu-ci.slice']);
});

// Holds an flock on a file, the way a Sandbox host apply or another CI run would.
function holdLock(file, mode) {
  const ready = path.join(tmp, `ready-${process.hrtime.bigint()}`);
  const child = spawn('python3', ['-c', `import fcntl,os,sys,time\nfd=os.open(sys.argv[1], os.O_RDWR|os.O_CREAT)\nfcntl.flock(fd, fcntl.${mode})\nopen(sys.argv[2],'w').close()\ntime.sleep(60)`, file, ready], { stdio: 'ignore' });
  return new Promise((resolve) => { const t = setInterval(() => { if (fs.existsSync(ready)) { clearInterval(t); resolve(child); } }, 20); });
}

test('does not start while a Sandbox host apply holds its lock', async () => {
  const sandbox = sandboxHome();
  const lock = path.join(tmp, `apply-${process.hrtime.bigint()}.lock`);
  const holder = await holdLock(lock, 'LOCK_EX');
  try {
    const s = server({ home: sandbox.home });
    const r = await runSandboxCi(check, repo(), { ...s.env, MIU_CI_APPLY_LOCKS: lock });
    assert.match(r.notRun, /host apply is in progress/);
    assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false);
  } finally { holder.kill(); }
});

test('an apply lock nobody holds does not stop a run', async () => {
  const sandbox = sandboxHome();
  const lock = path.join(tmp, `idle-${process.hrtime.bigint()}.lock`);
  fs.writeFileSync(lock, '');
  const r = await runSandboxCi(check, repo(), { ...server({ home: sandbox.home }).env, MIU_CI_APPLY_LOCKS: lock });
  assert.equal(r.status, 0);
});

// A server with plenty free, so only the slots decide.
const roomy = {};

test('runs side by side while the CI pool has room, and no more', async () => {
  const sandbox = sandboxHome();
  const dir = fs.mkdtempSync(path.join(tmp, 'tmpdir-'));
  fs.mkdirSync(path.join(dir, 'miu-sandbox-ci-slots'));
  const first = await holdLock(path.join(dir, 'miu-sandbox-ci-slots', '0.lock'), 'LOCK_EX');
  try {
    const env = { ...server({ home: sandbox.home }).env, ...roomy, TMPDIR: dir, MIU_CI_SLOTS_DIR: path.join(dir, 'miu-sandbox-ci-slots') };
    assert.equal((await runSandboxCi(check, repo(), env)).status, 0, 'a second run fits in a 4 GB, 4 CPU pool');
    const second = await holdLock(path.join(dir, 'miu-sandbox-ci-slots', '1.lock'), 'LOCK_EX');
    try {
      const r = await runSandboxCi(check, repo(), env);
      assert.match(r.notRun, /all 2 Sandbox CI slots on this server are in use/);
    } finally { second.kill(); }
  } finally { first.kill(); }
});

test('a bigger pool allows more runs at once', async () => {
  const sandbox = sandboxHome();
  const dir = fs.mkdtempSync(path.join(tmp, 'tmpdir-'));
  fs.mkdirSync(path.join(dir, 'miu-sandbox-ci-slots'));
  const held = [];
  for (const i of [0, 1]) held.push(await holdLock(path.join(dir, 'miu-sandbox-ci-slots', `${i}.lock`), 'LOCK_EX'));
  try {
    const env = { ...server({ home: sandbox.home }).env, ...roomy, TMPDIR: dir, MIU_CI_SLOTS_DIR: path.join(dir, 'miu-sandbox-ci-slots'), MIU_CI_POOL_MEM_GB: '8', MIU_CI_POOL_CPUS: '8' };
    assert.equal((await runSandboxCi(check, repo(), env)).status, 0);
  } finally { held.forEach((h) => h.kill()); }
});

test('does not start when the server is short of memory: a job needs its 2 GB plus 2 GB left over', async () => {
  for (const [mem, runs] of [['3.9', false], ['4.0', true], ['8.3', true]]) {
    const sandbox = sandboxHome();
    const dir = fs.mkdtempSync(path.join(tmp, 'tmpdir-'));
    const r = await runSandboxCi(check, repo(), { ...server({ home: sandbox.home }).env, MIU_CI_FREE_MEM_GB: mem, TMPDIR: dir, MIU_CI_SLOTS_DIR: path.join(dir, 'miu-sandbox-ci-slots') });
    if (runs) assert.equal(r.status, 0, `${mem}: ${JSON.stringify(r)}`);
    else {
      assert.match(r.notRun ?? '', /this server is busy \(3\.9 GB memory free; a job needs 4 GB\)/);
      assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false, 'nothing ran when short of memory');
    }
  }
});

// The server's stacks keep idle cores near 0 all day: CPU never holds a job
// back; miu-ci.slice's low CPU weight makes CI yield instead.
test('a server with no idle CPU still runs CI when memory allows, capped at low priority', async () => {
  // The CPU knobs below are read by nothing now: they make this test fail if an idle-CPU check comes back.
  const stat = (name, user, idle) => { const f = path.join(tmp, `${name}-${process.hrtime.bigint()}`); fs.writeFileSync(f, `cpu  ${user} 0 0 ${idle} 0 0 0 0 0 0\n`); return f; };
  const sandbox = sandboxHome();
  const dir = fs.mkdtempSync(path.join(tmp, 'tmpdir-'));
  const env = { ...server({ home: sandbox.home }).env, MIU_CI_FREE_MEM_GB: '8.3', MIU_CI_FREE_CPUS: '0', MIU_CI_PROC_STAT: `${stat('a', 1000, 1000)}:${stat('b', 2000, 1000)}`, MIU_CI_CPU_SAMPLE_SECONDS: '0', TMPDIR: dir, MIU_CI_SLOTS_DIR: path.join(dir, 'miu-sandbox-ci-slots') };
  const r = await runSandboxCi(check, repo(), env);
  assert.equal(r.status, 0, JSON.stringify(r));
  const argv = sandbox.read('argv');
  assert.match(argv, /cgroup-parent=miu-ci\.slice/);
  assert.match(argv, /cpus=2/);
});

test('files the tar brings cannot run or read anything on the server', async () => {
  const sandbox = sandboxHome();
  const dir = repo();
  fs.symlinkSync('/etc/hosts', path.join(dir, '.env'));
  fs.writeFileSync(path.join(dir, '.vars'), 'PLAIN=1\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'links');
  await runSandboxCi(check, dir, server({ home: sandbox.home }).env);
  const files = sandbox.read('files').split('\n');
  assert.ok(!files.includes('.env'));
  assert.ok(files.includes('.vars'));
});

test('a .git in the tar is thrown away, hooks and all', () => {
  const sandbox = sandboxHome();
  const src = fs.mkdtempSync(path.join(tmp, 'evil-'));
  const marker = path.join(sandbox.home, 'hook-ran');
  fs.mkdirSync(path.join(src, '.github/workflows'), { recursive: true });
  fs.writeFileSync(path.join(src, '.github/workflows/test.yml'), OK);
  fs.mkdirSync(path.join(src, '.git/hooks'), { recursive: true });
  fs.writeFileSync(path.join(src, '.git/hooks/post-commit'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  const tar = spawnSync('tar', ['-c', '-C', src, '.']);
  const { env } = server({ home: sandbox.home });
  const r = spawnSync(WORKER, ['.github/workflows/test.yml', 'push', '60', 'a'], { input: Buffer.concat([Buffer.from('miu-ci-secrets 0\n'), tar.stdout]), env });
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(fs.existsSync(marker), false);
  assert.equal(sandbox.read('git'), 'true');
});

test('removes the containers of its own run, and no others', async () => {
  const sandbox = sandboxHome();
  const log = path.join(sandbox.home, 'docker-log');
  const docker = `case "$1" in
ps) echo mine; echo other ;;
inspect) if [ "$4" = mine ]; then cat "${sandbox.home}/project"; else echo /somewhere/else; fi ;;
rm) echo "$3" >> "${log}" ;;
esac`;
  await runSandboxCi(check, repo(), server({ home: sandbox.home, docker }).env);
  // The run's own node probe (named for it) goes too, whether or not it ran.
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').filter((n) => !/^miu-probe-miu-ci\.\w+$/.test(n)), ['mine']);
});

test('the cleanup removes what root-run containers wrote, as root in the runner image', async () => {
  const sandbox = sandboxHome();
  const log = path.join(sandbox.home, 'docker-log');
  await runSandboxCi(check, repo(), server({ home: sandbox.home, docker: `[ "$1" = run ] && printf '%s\\n' "$@" > "${log}"; exit 0` }).env);
  const argv = fs.readFileSync(log, 'utf8').trim().split('\n');
  const image = argv.indexOf('catthehacker/ubuntu:runner-22.04');
  assert.ok(argv.indexOf('--user') < image && argv.indexOf('--pull=never') < image, argv.join(' '));
  assert.equal(argv[argv.indexOf('--user') + 1], '0');
  assert.match(argv[argv.indexOf('-v') + 1], /\/miu-ci\.[^/]+:\/work$/);
  assert.deepEqual(argv.slice(image + 1), ['/work', '-mindepth', '1', '-delete']);
});

test('the cleanup falls back to act-22.04 where runner-22.04 is not pulled yet', async () => {
  const sandbox = sandboxHome();
  const log = path.join(sandbox.home, 'docker-log');
  await runSandboxCi(check, repo(), server({ home: sandbox.home, docker: `[ "$1" = run ] || exit 0; printf '%s\\n' "$@" | grep '^catthehacker' >> "${log}"; case "$*" in *runner-22.04*) exit 125;; esac` }).env);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['catthehacker/ubuntu:runner-22.04', 'catthehacker/ubuntu:act-22.04']);
});

test('an account that is not the runner uid is not run, never a failure of the pull request', async () => {
  const sandbox = sandboxHome();
  const r = await runSandboxCi(check, repo(), { ...server({ home: sandbox.home }).env, MIU_CI_RUNNER_UID: String(process.getuid() + 1) });
  assert.match(r.notRun ?? '', /uid \d+, and CI jobs run as runner, uid 1001/, JSON.stringify(r));
  assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false, 'Sandbox was not called');
});

test('the worker never asks Sandbox for a site', async () => {
  const sandbox = sandboxHome();
  await runSandboxCi(check, repo({ 'sandbox.config.json': '{}' }), server({ home: sandbox.home }).env);
  const argv = sandbox.read('argv').split('\n');
  assert.equal(argv[argv.indexOf('--runtime') + 1], 'none');
});

const refusals = [
  ['a job container that mounts the server', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    container:\n      image: x\n      volumes: ["/:/host"]\n    steps: [{ run: id }]\n', /volumes/],
  ['a privileged service', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    services:\n      db:\n        image: x\n        options: --health-interval=1s --privileged\n    steps: [{ run: id }]\n', /--privileged/],
  ['options built from an expression', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    container:\n      image: x\n      options: ${{ matrix.o }}\n    steps: [{ run: id }]\n', /plain text/],
  ['a workflow from another repository', 'jobs:\n  a:\n    uses: evil/repo/.github/workflows/x.yml@main\n', /calls another workflow/],
  ['a local workflow outside .github', 'jobs:\n  a:\n    uses: ./payload.yml\n', /calls another workflow/],
  ['options that hide flags behind escaped lines', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    services:\n      db:\n        image: x\n        options: |\n          \\\n          --privileged\n    steps: [{ run: id }]\n', /plain text/],
  ['keys hidden behind a YAML alias', 'x: &m\n  image: x\n  volumes: ["/:/host"]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    container: *m\n    steps: [{ run: id }]\n', /volumes/],
  ['a matrix name that is a number', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        1: [x, y]\n        include:\n          - { "1": "None" }\n    steps: [{ run: id }]\n', /not text/],
  ['a number hidden in a matrix include', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        include:\n          - { 1: x }\n    steps: [{ run: id }]\n', /not text/],
  ['a label that hides a forged result line', 'jobs:\n  a:\n    runs-on: "x\\n[f] 🏁 Job succeeded\\ny"\n    steps: [{ run: id }]\n', /must run on/],
  ['a label from the matrix', 'jobs:\n  a:\n    runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: [ubuntu-latest]\n    steps: [{ run: id }]\n', /must run on/],
  ['a needed job on a label with no runner', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    needs: b\n    steps: [{ run: id }]\n  b:\n    runs-on: windows-latest\n    steps: [{ run: id }]\n', /job b must run on/],
  ['a skipped job whose prerequisite ran', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    needs: b\n    if: false\n    steps: [{ run: id }]\n  b:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n', /condition/],
  ['YAML that cannot be read', 'jobs: [\n', /YAML/],
];
for (const [name, workflow, why] of refusals) {
  test(`the worker refuses ${name}`, needsYaml, async () => {
    const sandbox = sandboxHome();
    const r = await runSandboxCi(check, repo({ '.github/workflows/test.yml': workflow }), server({ home: sandbox.home }).env);
    assert.match(r.notRun, why);
    assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false);
  });
}

test('other files in .github/workflows do not matter', async () => {
  const sandbox = sandboxHome();
  const r = await runSandboxCi(check, repo({ '.github/workflows/other.yml': 'on: push\n' }), server({ home: sandbox.home }).env);
  assert.equal(r.status, 0, JSON.stringify(r));
});

test('a check that would start more than one act is refused', needsYaml, async () => {
  const plan = '{"jobs":[{"id":"a","cells":[{"matrix":{"php":"8.1"}},{"matrix":{"php":"8.3"}}]}]}';
  const sandbox = sandboxHome({ plan });
  const r = await runSandboxCi(check, repo(), server({ home: sandbox.home }).env);
  assert.match(r.notRun, /2 matching runs/);
  assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false);
});

test('matrix values pick out the one to run', needsYaml, async () => {
  const plan = '{"jobs":[{"id":"a","cells":[{"matrix":{"php":"8.1"}},{"matrix":{"php":"8.3"}}]}]}';
  const sandbox = sandboxHome({ plan });
  const r = await runSandboxCi({ label: 'CI', sandbox_ci: { workflow: '.github/workflows/test.yml', job: 'a', matrix: { php: '8.3' } } }, repo(), server({ home: sandbox.home }).env);
  assert.equal(r.status, 0, JSON.stringify(r));
  const argv = sandbox.read('argv').split('\n');
  assert.equal(argv[argv.indexOf('--matrix-filter') + 1], 'php=8.3');
});

test('the worker refuses a workflow that is a symbolic link', async () => {
  const sandbox = sandboxHome();
  const dir = repo({ 'ci.yml': OK });
  fs.rmSync(path.join(dir, '.github/workflows/test.yml'));
  fs.symlinkSync('../../ci.yml', path.join(dir, '.github/workflows/test.yml'));
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'link');
  const r = await runSandboxCi(check, dir, server({ home: sandbox.home }).env);
  assert.match(r.notRun, /symbolic link/);
});

test('an ordinary WordPress CI workflow is allowed', async () => {
  const sandbox = sandboxHome();
  const r = await runSandboxCi(check, repo({ '.github/workflows/test.yml': 'jobs:\n  php:\n    runs-on: ubuntu-latest\n    container: php:${{ matrix.php }}\n    services:\n      mysql:\n        image: mysql:${{ matrix.db }}\n        env: { MYSQL_ROOT_PASSWORD: root }\n        ports: ["3306:3306"]\n        options: --health-cmd="mysqladmin ping" --health-interval=10s --health-retries=5\n    steps: [{ run: composer test }]\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n' }), server({ home: sandbox.home }).env);
  assert.equal(r.status, 0, JSON.stringify(r));
});

test('the worker refuses arguments Miu would never send', () => {
  const sandbox = sandboxHome();
  for (const args of [['../../etc/passwd', 'push', '60', 'a'], ['.github/workflows/a.yml', 'push;id', '60', 'a'], ['.github/workflows/a.yml', 'push', 'x', 'a'], ['.github/workflows/a.yml', 'push', '60', '--allow-deploy'], ['.github/workflows/a.yml', 'push', '60', 'a', '--runtime=sandbox']]) {
    const r = spawnSync(WORKER, args, { input: '', env: { ...process.env, HOME: sandbox.home } });
    assert.equal(r.status, 2, args.join(' '));
  }
  assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false);
});

test('a job that fails is a failure, with the output of what failed', async () => {
  const s = fakeWorker({ exit: 1, stdout: report([
    { label: 'good', status: 'passed', exit_code: 0, output: 'all fine\n[t/a]   🏁  Job succeeded' },
    { label: 'bad', matrix: { php: '8.1' }, status: 'failed', exit_code: 1, output: 'PHPUnit: 2 failures\n[t/bad]   🏁  Job failed' },
  ]) });
  const r = await runSandboxCi(check, repo(), s.env);
  assert.equal(r.status, 1);
  assert.equal(r.notRun, undefined);
  assert.match(r.out, /PHPUnit: 2 failures/);
  assert.doesNotMatch(r.out, /all fine/);
});

test('a real failure is reported even when another cell could not start', async () => {
  const s = fakeWorker({ exit: 1, stdout: report([
    { label: 'bad', status: 'failed', exit_code: 2, output: 'assertion\n[t/bad]   🏁  Job failed' },
    { label: 'down', status: 'provision_failed', error: 'no port' },
  ]) });
  assert.equal((await runSandboxCi(check, repo(), s.env)).status, 1);
});

test('a node-less container cell does not hide a real failure in another cell', async () => {
  const s = fakeWorker({ exit: 1, stdout: report([
    { label: 'php 7.4', status: 'failed', exit_code: 1, output: NONODE.first },
    { label: 'php 8.3', status: 'failed', exit_code: 1, output: 'PHPUnit: 3 failures\n[t/b] 🏁  Job failed' },
  ]) });
  const r = await runSandboxCi(check, repo(), s.env);
  assert.equal(r.status, 1);
  assert.equal(r.notRun, undefined);
  assert.match(r.out, /PHPUnit: 3 failures/);
});

// A broken server must never read as a broken pull request.
for (const [name, sb, expected] of [
  ['a cell that could not start', { exit: 1, stdout: report([{ label: 'a', status: 'provision_failed', error: 'no port left' }]) }, /no port left/],
  ['act exiting 0 without running a job', { stdout: report([{ label: 'a', status: 'passed', exit_code: 0, output: 'nothing selected' }]) }, /no job ran/],
  ['a skipped job whose label says it succeeded', { stdout: report([{ label: 'a', status: 'passed', exit_code: 0, output: '[t/a] 🚧  Skipping unsupported platform -- Try running with -P Job succeeded=image' }]) }, /no job ran/],
  ['a JavaScript action in a container: job whose image has no node', { exit: 1, stdout: report([{ label: 'a', status: 'failed', exit_code: 1, output: NONODE.first }]) }, /a: act runs a JavaScript action with the node/],
  ['the same on an older runc', { exit: 1, stdout: report([{ label: 'a', status: 'failed', exit_code: 1, output: NONODE.first.replace('unable to start container process: exec', 'container_linux.go:380: starting container process caused: exec') }]) }, /a: act runs a JavaScript action/],
  ['a run with no cells', { stdout: report([]) }, /no jobs/i],
  ['a worker that refused before running anything', { exit: 1, stdout: 'miu-ci-secrets-class v3 none\nmiu-ci-preflight v2 worker\n', stderr: 'act not found\n' }, /act not found/],
  ['output that is not a report', { exit: 1, stdout: 'miu-ci-secrets-class v3 none\nTraceback\n' }, /stopped before Sandbox gave a result \(details withheld\)/],
  ['a workflow the runner refuses', { exit: 1, stdout: 'miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-preflight v2 sandbox\nmiu-ci-result v2 ' + JSON.stringify({ ok: false, code: 'ci_preflight_blocked', preflight: { blocking: [{ id: 'artifact-paths' }] } }) + '\n' }, /artifact-paths/],
  ['a workflow the runner refuses, by id as Sandbox lists them', { exit: 1, stdout: 'miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-preflight v2 sandbox\nmiu-ci-result v2 ' + JSON.stringify({ ok: false, code: 'ci_preflight_blocked', preflight: { blocking: ['act.oidc-unavailable', 'sandbox.artifact-x'] } }) + '\n' }, /Sandbox refused this workflow: act\.oidc-unavailable, sandbox\.artifact-x$/],
]) {
  test(`not run, not failed: ${name}`, async () => {
    const r = await runSandboxCi(check, repo(), fakeWorker(sb).env);
    assert.match(r.notRun, expected);
    assert.equal(r.status, undefined);
  });
}

// Round 14 M2: act started, so a non-zero exit is a failure, closing line or not.
for (const [name, output] of [
  ['act failing before the job ran', 'Error: No such image: catthehacker/ubuntu:runner-22.04'],
  ['a step that prints the failure line', '[t/a]   | 🏁  Job failed\nError: No such image'],
]) {
  test(`failed, not "not run": ${name}`, async () => {
    const r = await runSandboxCi(check, repo(), fakeWorker({ exit: 1, stdout: report([{ label: 'a', status: 'failed', exit_code: 1, output }]) }).env);
    assert.deepEqual([r.status, r.notRun], [1, undefined], JSON.stringify(r));
    assert.match(r.out, /No such image/);
  });
}

test('finds the report after anything else the CLI prints', async () => {
  const s = fakeWorker({ stdout: `notice: running locally\n${report([{ label: 'a', status: 'passed', exit_code: 0, output: '[t/a]   🏁  Job succeeded' }])}` });
  assert.equal((await runSandboxCi(check, repo(), s.env)).status, 0);
});

test('not set up: nothing runs, and the report says how to fix it', async () => {
  const r = await runSandboxCi(check, repo(), { PATH: process.env.PATH });
  assert.match(r.notRun, /--sandbox-user/);
});

test('without the Sandbox CLI on the server: not run, and says where it looked', async () => {
  const home = fs.mkdtempSync(path.join(tmp, 'empty-'));
  const r = await runSandboxCi(check, repo(), server({ home }).env);
  assert.match(r.notRun, /no Sandbox CLI at/);
});

test('stops a run that passes its time limit: failed and timed out, never "not run"', async () => {
  const s = fakeWorker({ sleep: 30 });
  const r = await runSandboxCi(check, repo(), s.env, { limitMs: 200 });
  assert.deepEqual([r.notRun, r.status, r.timedOut], [undefined, 1, true]);
  assert.equal(r.out, `${TIMED_OUT}\n`);
});

test('moves on from a worker that will not stop', async () => {
  const s = fakeWorker({ sleep: 3, ignoreTerm: true });
  const started = Date.now();
  const r = await runSandboxCi(check, repo(), s.env, { limitMs: 100, stopWaitMs: 100 });
  assert.deepEqual([r.notRun, r.status, r.timedOut], [undefined, 1, true]);
  assert.ok(Date.now() - started < 2500);
});

test('an invalid check is refused before anything runs', async () => {
  const s = fakeWorker({ stdout: report([]) });
  const r = await runSandboxCi({ label: 'CI', sandbox_ci: { workflow: '../../etc/passwd', job: 'a' } }, repo(), s.env);
  assert.match(r.notRun, /workflow/);
  assert.equal(s.ran(), false);
});

test('profile validation names what is wrong', () => {
  assert.equal(sandboxCiProblem({ label: 'tests', cmd: 'composer test' }), null);
  assert.equal(sandboxCiProblem(check), null);
  assert.equal(sandboxCiProblem({ sandbox_ci: { workflow: '.github/workflows/a.yaml', job: 'php-8', matrix: { php: 8.3 }, event: 'push', timeout_minutes: 45 } }), null);
  for (const [bad, field] of [
    [{ sandbox_ci: 'ci.yml' }, 'object'],
    [{ cmd: 'x', sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a' } }, 'cmd'],
    [{ sandbox_ci: { workflow: 'ci.yml', job: 'a' } }, 'workflow'],
    [{ sandbox_ci: { workflow: '.github/workflows/../../a.yml', job: 'a' } }, 'workflow'],
    [{ sandbox_ci: { workflow: '.github/workflows/a.yml' } }, 'job'],
    [{ sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', matrix: ['php'] } }, 'matrix'],
    [{ sandbox_ci: { workflow: '.github/workflows/a.yml', job: '--allow-deploy' } }, 'job'],
    [{ sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', matrix: { php: '8;id' } } }, 'matrix'],
    [{ sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', event: 'Push!' } }, 'event'],
    [{ sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', timeout_minutes: 0 } }, 'timeout_minutes'],
    [{ sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', timeout_minutes: 241 } }, 'timeout_minutes'],
  ]) assert.match(sandboxCiProblem(bad), new RegExp(field), JSON.stringify(bad));
});

// ---- A pull request's own CI: it picks its jobs, not what holds them in.
// A base commit, then the pull request's commit on top with `pr` written over
// it, and the run commit Miu sends (ciRunCommit).
async function prBranch(baseFiles, pr) {
  const dir = repo(baseFiles);
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  for (const [name, text] of Object.entries(pr)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); }
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'pr');
  const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const g = (args, env, input) => Promise.resolve(spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', input, env: { ...process.env, ...(env ?? {}) } }).stdout.trim());
  return { dir, base, sha, g, run: await ciRunCommit(g, sha, 'm') };
}
const EDITED = 'on: pull_request\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n  edited:\n    runs-on: ubuntu-latest\n    steps: [{ run: echo edited by the pull request }]\n';

test('a pull request from the repository that edits .github/workflows/x.yml runs its own edited job', needsYaml, async () => {
  const p = await prBranch({ '.github/workflows/x.yml': `on: pull_request\n${OK}` }, { '.github/workflows/x.yml': EDITED });
  assert.equal(forkOf({ headRepo: 'Acme/r', author: { login: 'dev' } }, 'acme/r'), null);
  // The line reads the pull request's workflows and queues its new job.
  const workflows = await workflowsAt(p.g, p.sha);
  assert.equal(workflows.find((w) => w.path === '.github/workflows/x.yml').text, EDITED.trim());
  const started = [];
  const ci = createCi({ dir: fs.mkdtempSync(path.join(tmp, 'line-')), parse: parseWorkflows, prepare: async () => ({ gitDir: p.dir, sha: p.sha, runSha: p.run, trustedSha: p.base, workflows, workflowsFrom: `fix/x@${p.sha.slice(0, 7)}` }), runJob: (c) => { started.push(c.sandbox_ci.job); return new Promise(() => {}); } });
  ci.ensure('Acme/r', 1, p.sha);
  // The line parses the YAML with python3 first: wait for it, up to 5 s.
  for (let i = 0; i < 100 && !started.includes('edited'); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(started.includes('edited'), JSON.stringify(started));
  // The commit the worker gets carries the edited workflow, and the worker runs that job.
  assert.equal(git(p.dir, 'show', `${p.run}:.github/workflows/x.yml`).stdout, EDITED);
  const sandbox = sandboxHome({ plan: '{"jobs":[{"id":"edited","cells":[{"matrix":{}}]}]}' });
  const r = await runSandboxCi({ label: 'CI', sandbox_ci: { workflow: '.github/workflows/x.yml', job: 'edited' } }, p.dir, server({ home: sandbox.home }).env, { ref: p.run, trustedRef: p.base });
  assert.equal(r.status, 0, JSON.stringify(r));
  const argv = sandbox.read('argv').split('\n');
  assert.equal(argv[argv.indexOf('--job') + 1], 'edited');
  assert.ok(argv.includes('--as-runner'));
});

test('a fork or Dependabot that edits the workflow the same way still gets no CI here', async () => {
  assert.equal(forkOf({ headRepo: 'someone/r', author: { login: 'someone' } }, 'acme/r'), true);
  assert.equal(forkOf({ headRepo: null }, 'acme/r'), true, 'an unknown head repository is a fork');
  assert.equal(forkOf({ headRepo: 'acme/r', author: { login: 'dependabot[bot]' } }, 'acme/r'), 'dependabot');
  const p = await prBranch({ '.github/workflows/x.yml': `on: pull_request\n${OK}` }, { '.github/workflows/x.yml': EDITED });
  const ci = createCi({ dir: fs.mkdtempSync(path.join(tmp, 'line-')), parse: parseWorkflows, prepare: async () => ({ fork: forkOf({ headRepo: 'someone/r' }, 'acme/r') }), runJob: () => { throw new Error('ran'); } });
  ci.ensure('acme/r', 1, p.sha); await new Promise((r) => setTimeout(r, 50));
  assert.equal(ci.get('acme/r', 1, p.sha).state, 'not_run');
  assert.match(ci.get('acme/r', 1, p.sha).reason, /fork/);
});

for (const [name, job, why] of [
  ['a --privileged service', '    services:\n      db:\n        image: x\n        options: --privileged\n', /--privileged/],
  ['the Docker socket as a volume', '    container:\n      image: x\n      volumes: ["/var/run/docker.sock:/var/run/docker.sock"]\n', /volumes/],
]) {
  test(`a pull request's own workflow with ${name} is still refused by the worker`, needsYaml, async () => {
    const p = await prBranch({ '.github/workflows/test.yml': OK }, { '.github/workflows/test.yml': `jobs:\n  a:\n    runs-on: ubuntu-latest\n${job}    steps: [{ run: id }]\n` });
    const sandbox = sandboxHome();
    const r = await runSandboxCi(check, p.dir, server({ home: sandbox.home }).env, { ref: p.run, trustedRef: p.base });
    assert.match(r.notRun ?? '', why, JSON.stringify(r));
    assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false, 'Sandbox was not called');
  });
}

// What could hide a secret name from a check on the raw file: YAML escapes,
// export-subst in the pull request's .gitattributes, a file too big to read.
// Sandbox is never called with a name outside the base job's.
{
  const step = (run) => `jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;
  const attempt = async (pr) => {
    const p = await prBranch({ '.github/workflows/test.yml': OK }, pr);
    const sandbox = sandboxHome();
    const r = await runSandboxCi(check, p.dir, server({ home: sandbox.home }).env, { ref: p.run, trustedRef: p.base });
    return { r, called: fs.existsSync(path.join(sandbox.home, 'argv')) };
  };
  test('a secret name hidden behind a YAML escape is still found', needsYaml, async () => {
    for (const run of ['"echo ${{ secrets.\\x41WS_KEY }}"', '"echo ${{ secrets[\'\\u0041WS_KEY\'] }}"']) {
      const { r, called } = await attempt({ '.github/workflows/test.yml': step(run) });
      assert.match(r.notRun ?? '', /AWS_KEY/, `${run}: ${JSON.stringify(r)}`);
      assert.equal(called, false);
    }
  });
  test('a secret name that export-subst writes into the archive is refused by the worker', needsYaml, async () => {
    const { r, called } = await attempt({ '.gitattributes': '.github/workflows/*.yml export-subst\n', '.github/workflows/test.yml': step('"echo ${{ $Format:secrets%x2eAWS_KEY$ }}"') });
    assert.match(r.notRun ?? '', /refused: test\.yml: it names CI secrets its base branch's job does not: AWS_KEY/, JSON.stringify(r));
    assert.equal(called, false);
  });
  test('a workflow too big to read is not run', needsYaml, async () => {
    const pad = (n) => `# ${'x'.repeat(n)}\n`;
    const big = await attempt({ '.github/workflows/test.yml': pad(5 * 1024 * 1024) + step('id') });
    assert.match(big.r.notRun ?? '', /could not read \.github\/workflows\/test\.yml/, JSON.stringify(big.r));
    const mid = await attempt({ '.github/workflows/test.yml': pad(600 * 1024) + step('id') });
    assert.match(mid.r.notRun ?? '', /over 512 KB/, JSON.stringify(mid.r));
    assert.equal(big.called || mid.called, false);
  });
  test('a local or Docker action in the pull request\'s workflow is refused', needsYaml, async () => {
    for (const uses of ['./.github/actions/x', 'docker://alpine:3']) {
      const { r, called } = await attempt({ '.github/workflows/test.yml': `jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${uses}\n` });
      assert.match(r.notRun ?? '', /a local or Docker action/, `${uses}: ${JSON.stringify(r)}`);
      assert.equal(called, false);
    }
  });
}

test('another job\'s secrets, and a step act leaves out, do not refuse the job that runs', needsYaml, async () => {
  // Like xspeed-pro's ci.yml: js's only FREE_REPO_TOKEN is in a step act skips; php and a release job name more.
  const wf = 'jobs:\n  js:\n    runs-on: ubuntu-latest\n    steps:\n      - if: ${{ !env.ACT }}\n        uses: actions/checkout@v4\n        with: { repository: Acme/free, token: "${{ secrets.FREE_REPO_TOKEN || github.token }}" }\n      - run: id\n  php:\n    runs-on: ubuntu-latest\n    steps: [{ run: id, env: { A: "${{ secrets.FREE_REPO_TOKEN || github.token }}" } }]\n  ship:\n    runs-on: ubuntu-latest\n    steps: [{ run: id, env: { P: "${{ secrets.SVN_PASSWORD }}" } }]\n';
  const p = await prBranch({ '.github/workflows/test.yml': wf }, { 'code.php': '<?php // changed\n' });
  const sandbox = sandboxHome({ plan: '{"jobs":[{"id":"js","cells":[{"matrix":{}}]}]}' });
  // The skipped step still counts as a token user (round 13): js gets one that reads no code.
  const app = fakeApp();
  const r = await runSandboxCi({ label: 'CI', sandbox_ci: { workflow: '.github/workflows/test.yml', job: 'js' } }, p.dir, server({ home: sandbox.home }).env, { ref: p.run, trustedRef: p.base, repo: 'Acme/pro', mint: app.mint, revoke: app.revoke });
  assert.equal(r.status, 0, JSON.stringify(r));
  assert.deepEqual(app.calls.opts[0].permissions, { metadata: 'read' });
});

test('a secret the base job gives only to a deploy-class action is not one a run step may name', needsYaml, async () => {
  const job = (step) => `jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - ${step}\n`;
  const p = await prBranch({ '.github/workflows/test.yml': job('uses: 10up/action-wordpress-plugin-asset-update@v2\n        with: { password: "${{ secrets.SVN_PASSWORD }}" }') }, { '.github/workflows/test.yml': job('run: echo "${{ secrets.SVN_PASSWORD }}"') });
  const sandbox = sandboxHome();
  const r = await runSandboxCi(check, p.dir, server({ home: sandbox.home }).env, { ref: p.run, trustedRef: p.base });
  assert.match(r.notRun ?? '', /SVN_PASSWORD/, JSON.stringify(r));
  assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false);
});

test('a secret only a needed job names on the base branch is not one the job may name', needsYaml, async () => {
  const wf = (build) => `jobs:\n  prep:\n    runs-on: ubuntu-latest\n    steps: [{ run: id, env: { X: "\${{ secrets.X }}" } }]\n  a:\n    runs-on: ubuntu-latest\n    needs: prep\n    steps: [{ run: ${build} }]\n`;
  const p = await prBranch({ '.github/workflows/test.yml': wf('id') }, { '.github/workflows/test.yml': wf('"echo ${{ secrets.X }}"') });
  const sandbox = sandboxHome();
  const r = await runSandboxCi(check, p.dir, server({ home: sandbox.home }).env, { ref: p.run, trustedRef: p.base });
  assert.match(r.notRun ?? '', /names a secret \(X\)/, JSON.stringify(r));
});

test('only a job the base branch runs the same way lends a job its reach', async () => {
  const wf = (jobs) => ({ path: '.github/workflows/ci.yml', text: JSON.stringify({ on: 'pull_request', jobs }) });
  const job = { 'runs-on': 'ubuntu-latest', steps: [{ run: 'id' }] };
  const got = [];
  const ci = createCi({
    dir: fs.mkdtempSync(path.join(tmp, 'line-')), parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', sha: 'a'.repeat(40), runSha: 'b'.repeat(40), trustedSha: 'c'.repeat(40), workflows: [wf({ test: job, build: job })], baseWorkflows: [wf({ test: job }), { path: '.github/workflows/release.yml', text: JSON.stringify({ on: { push: { tags: ['*'] } }, jobs: { build: job } }) }] }),
    runJob: (c, d, s, o) => { got.push([c.sandbox_ci.job, o.trustedRef]); return new Promise(() => {}); },
  });
  ci.ensure('o/r', 1, 'a'.repeat(40)); await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(Object.fromEntries(got), { test: 'c'.repeat(40), build: null });
});

test('a pull request\'s workflow may name only the CI secrets its base branch\'s workflows name', needsYaml, async () => {
  const uses = (expr) => `jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id, env: { X: "${expr}" } }]\n`;
  const base = { '.github/workflows/test.yml': uses('${{ secrets.SLACK_WEBHOOK }}') };
  const runWith = async (wf, opts = {}) => {
    const p = await prBranch(base, { '.github/workflows/test.yml': wf });
    const app = fakeApp();
    const sandbox = sandboxHome();
    const r = await runSandboxCi(check, p.dir, server({ home: sandbox.home }).env, { ref: p.run, trustedRef: p.base, repo: 'acme/r', mint: app.mint, revoke: app.revoke, ...opts });
    return { r, called: fs.existsSync(path.join(sandbox.home, 'argv')), minted: app.calls.mint.length };
  };
  const fresh = await runWith(uses("${{ secrets['DEPLOY_KEY'] }}"));
  assert.match(fresh.r.notRun ?? '', /names a secret \(DEPLOY_KEY\) that job a on the base branch does not/, JSON.stringify(fresh.r));
  assert.equal(fresh.called, false);
  assert.equal(fresh.minted, 0, 'no token is made for a run that does not start');
  assert.equal((await runWith(uses('${{ secrets.SLACK_WEBHOOK }}'))).r.status, 0, 'a secret the base branch uses');
  assert.equal((await runWith(uses('${{ secrets.MY_TOKEN || github.token }}'))).r.status, 0, 'a name Miu fills with its own token');
  // Without a base branch to read (a QA run with no dev checkout): none.
  assert.match((await runWith(uses('${{ secrets.SLACK_WEBHOOK }}'), { trustedRef: null, secretsFrom: null })).r.notRun ?? '', /SLACK_WEBHOOK/);
});

test('ref sends that commit from a bare clone, and every job\'s output comes back as the log', async () => {
  const src = repo();
  const first = git(src, 'rev-parse', 'HEAD').stdout.trim();
  fs.writeFileSync(path.join(src, 'later.php'), '<?php\n');
  git(src, 'add', '-A'); git(src, 'commit', '-qm', 'later');
  const bare = fs.mkdtempSync(path.join(tmp, 'bare-'));
  spawnSync('git', ['clone', '-q', '--bare', src, bare]);
  const dir = fs.mkdtempSync(path.join(tmp, 'worker-'));
  const worker = path.join(dir, 'worker');
  script(worker, `IFS= read -r header\ntar -t | LC_ALL=C sort > "${dir}/files"\necho '${report([{ label: 'a', status: 'passed', exit_code: 0, output: 'step one\n[t/a]   🏁  Job succeeded' }]).trim()}'`);
  let pid = null;
  const r = await runSandboxCi(check, bare, server({ worker }).env, { ref: first, onStart: (p) => { pid = p; } });
  assert.equal(r.status, 0);
  assert.ok(Number.isInteger(pid));
  const files = fs.readFileSync(path.join(dir, 'files'), 'utf8');
  assert.match(files, /code\.php/);
  assert.doesNotMatch(files, /later\.php/);
  assert.match(r.log, /## a \(passed, exit 0\)\nstep one/);
  assert.deepEqual(await runSandboxCi(check, bare, server({ worker }).env, { ref: 'main; rm -rf /' }), { notRun: 'not a commit to run', secrets: 'none' });
});

// ---- a token for the repositories a run reaches

const PRO = `jobs:
  php:
    runs-on: ubuntu-22.04
    needs: lint
    steps:
      - uses: actions/checkout@v4
      - name: Check out Free (xspeed) as sibling
        uses: actions/checkout@v4
        with:
          repository: Acme/free
          token: \${{ secrets.FREE_REPO_TOKEN || github.token }}
          path: free
      - run: composer install
        env:
          COMPOSER_AUTH: '{"github-oauth":{"github.com":"\${{ secrets.PKG_TOKEN || github.token }}"}}'
  lint:
    runs-on: ubuntu-22.04
    steps:
      - uses: actions/checkout@v4
        with: { repository: "\${{ github.repository }}" }
      - run: |
          git clone https://github.com/Acme/tools.git
          gh api repos/Acme/hub/contents/x.json
          curl -sL https://github.com/wp-cli/wp-cli/releases/download/v2/wp-cli.phar -o wp
  other:
    runs-on: ubuntu-22.04
    steps:
      - uses: actions/checkout@v4
        with: { repository: Acme/elsewhere }
`;
const COMPOSER = JSON.stringify({ repositories: [{ type: 'vcs', url: 'git@github.com:Acme/licensing.git' }, { type: 'composer', url: 'https://wpackagist.org' }] });
const TOKEN = 'ghs_0123456789abcdefghijABCDEFGHIJ012345';
const proCheck = { label: 'CI', sandbox_ci: { workflow: '.github/workflows/test.yml', job: 'php' } };
const fakeApp = (answer = { token: TOKEN }) => {
  const calls = { mint: [], revoked: [] };
  return { calls, mint: async (owner, names, opts) => { calls.mint.push([owner, names, opts.publicRepos]); (calls.opts ??= []).push(opts); return answer; }, revoke: async (t) => { calls.revoked.push(t); return true; } };
};
// The pull request's commit, and a base branch tip with the trusted composer.json.
function proRepo({ prComposer } = {}) {
  const dir = repo({ '.github/workflows/test.yml': PRO, 'composer.json': COMPOSER });
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  if (prComposer) { fs.writeFileSync(path.join(dir, 'composer.json'), prComposer); git(dir, 'commit', '-qam', 'pr'); }
  return { dir, base };
}

test('finds every repository a job and the jobs it needs reach, and the secrets used as a GitHub token', () => {
  const doc = { jobs: {
    php: { needs: 'lint', steps: [{ uses: 'actions/checkout@v4' }, { uses: 'actions/checkout@v4', with: { repository: 'Acme/free', token: '${{ secrets.FREE_REPO_TOKEN || github.token }}' } }, { run: 'composer install', env: { A: '${{ secrets.PKG_TOKEN || github.token }}', B: '${{ secrets.OTHER }}' } }] },
    lint: { steps: [{ uses: 'actions/checkout@v4', with: { repository: '${{ github.repository }}' } }, { run: 'git clone git@github.com:Acme/tools.git\ngh repo clone Acme/cli\ngh pr list -R Acme/hub\nnpm ci' }] },
    other: { steps: [{ uses: 'actions/checkout@v4', with: { repository: 'Acme/elsewhere' } }] },
  } };
  const r = reposNeeded(doc, 'php', 'Acme/pro');
  assert.deepEqual(r.checkouts.sort(), ['Acme/free', 'Acme/pro']);
  assert.deepEqual(r.fetches.sort(), ['Acme/cli', 'Acme/hub', 'Acme/tools']);
  assert.deepEqual(r.secrets.sort(), ['FREE_REPO_TOKEN', 'PKG_TOKEN']);
  assert.equal(r.composer, true);
  assert.equal(r.npm, true);
  assert.deepEqual(reposNeeded(doc, 'other', 'Acme/pro').checkouts, ['Acme/elsewhere']);
  assert.match(reposNeeded({ jobs: { a: { steps: [{ uses: 'actions/checkout@v4', with: { repository: '${{ inputs.repo }}' } }] } } }, 'a').problem, /expression/);
});

test('private Composer and npm dependencies on GitHub', () => {
  assert.deepEqual(manifestRepos(COMPOSER, JSON.stringify({ dependencies: { a: '^1.0', b: 'github:Acme/ui#v2', c: 'Acme/icons', d: 'git+ssh://git@github.com/Acme/lib.git', e: 'file:../x', f: 'npm:left-pad@1' } })).sort(),
    ['Acme/icons', 'Acme/lib', 'Acme/licensing', 'Acme/ui']);
  assert.deepEqual(manifestRepos('not json', null), []);
});

test('a run gets one token for every repo it reaches, the own one when named, on a pipe and never on a command line', needsYaml, async () => {
  const sandbox = sandboxHome({ stdout: `{"ok":true,"cells":[{"label":"a","status":"passed","exit_code":0,"output":"token ${TOKEN} basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}\\n[t/a]   🏁  Job succeeded"}]}`, plan: '{"jobs":[{"id":"php","cells":[{"matrix":{}}]}]}' });
  const s = server({ home: sandbox.home });
  const app = fakeApp();
  const { dir, base } = proRepo();
  const r = await runSandboxCi(proCheck, dir, s.env, { repo: 'Acme/pro', trustedRef: base, mint: app.mint, revoke: app.revoke });
  assert.equal(r.status, 0, JSON.stringify(r));
  // What it checks out (the own repo by ${{ github.repository }}), fetches and installs; a download from another owner is left alone.
  assert.deepEqual(app.calls.mint, [['Acme', ['free', 'pro', 'tools', 'hub', 'licensing'], []]]);
  assert.deepEqual(sandbox.read('stdin').split('\n').sort(), [`FREE_REPO_TOKEN=${TOKEN}`, `GITHUB_TOKEN=${TOKEN}`, `PKG_TOKEN=${TOKEN}`]);
  const argv = sandbox.read('argv');
  assert.match(argv, /--secrets-stdin/);
  assert.doesNotMatch(argv + s.sudoArgv().join(' '), new RegExp(TOKEN));
  // Sandbox's temporary files go to the run's own folder, which is removed.
  assert.match(sandbox.read('tmpdir'), /miu-ci-config\./);
  assert.equal(fs.existsSync(sandbox.read('tmpdir')), false);
  // The log never shows it, in any form; and it is revoked when the run ends.
  assert.doesNotMatch(r.log + r.out, new RegExp(`${TOKEN}|${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`));
  assert.deepEqual(app.calls.revoked, [TOKEN]);
  // The worker revokes it as well, with the token on curl's stdin, not its arguments.
  assert.equal(s.curl('stdin'), `header = "Authorization: token ${TOKEN}"\n`);
  assert.match(s.curl('argv'), /DELETE[\s\S]*https:\/\/api\.github\.com\/installation\/token/);
  assert.doesNotMatch(s.curl('argv'), new RegExp(TOKEN));
});

test('the pull request cannot widen its token through its own composer.json: a need outside the grant is not run', needsYaml, async () => {
  const app = fakeApp();
  const sandbox = sandboxHome();
  const { dir, base } = proRepo({ prComposer: JSON.stringify({ repositories: [{ type: 'vcs', url: 'https://github.com/Acme/secret-plans' }] }) });
  const r = await runSandboxCi(proCheck, dir, server({ home: sandbox.home }).env, { repo: 'Acme/pro', trustedRef: base, mint: app.mint, revoke: app.revoke });
  assert.deepEqual(r, { notRun: 'no access to Acme/secret-plans: the pull request needs it and its base branch does not', secrets: 'none' });
  assert.deepEqual(app.calls.mint, []);
  assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false);
});

test('a fast check reads nothing from the pull request to grant: only its own repo and the profile\'s repos', needsYaml, async () => {
  // A workflow on the branch the pull request targets is the pull request's too.
  const app = fakeApp();
  const r = await runSandboxCi(proCheck, proRepo().dir, server({ home: sandboxHome().home }).env, { repo: 'Acme/pro', mint: app.mint, revoke: app.revoke });
  assert.match(r.notRun, /^no access to Acme\/free, Acme\/pro, Acme\/tools, Acme\/hub, Acme\/licensing: a job its base branch does not run the same way gets only the repositories in the profile's repos$/);
  assert.deepEqual(app.calls.mint, []);
  const listed = { label: 'CI', sandbox_ci: { ...proCheck.sandbox_ci, repos: ['Acme/pro', 'Acme/free', 'Acme/tools', 'Acme/hub', 'Acme/licensing'] } };
  const ok = await runSandboxCi(listed, proRepo().dir, server({ home: sandboxHome({ plan: '{"jobs":[{"id":"php","cells":[{"matrix":{}}]}]}' }).home }).env, { repo: 'Acme/pro', mint: app.mint, revoke: app.revoke });
  assert.equal(ok.status, 0, JSON.stringify(ok));
  assert.deepEqual(app.calls.mint[0][1], ['pro', 'free', 'tools', 'hub', 'licensing']);
});

test('a profile can add a repository the run reads', needsYaml, async () => {
  const app = fakeApp();
  const { dir, base } = proRepo();
  await runSandboxCi({ label: 'CI', sandbox_ci: { ...proCheck.sandbox_ci, repos: ['Acme/extra', 'acme/free'] } }, dir, server({ home: sandboxHome().home }).env, { repo: 'Acme/pro', trustedRef: base, mint: app.mint, revoke: app.revoke });
  assert.deepEqual(app.calls.mint[0][1], ['extra', 'free', 'pro', 'tools', 'hub', 'licensing']);
});

test('no access to a repository it needs: not run, and says which', needsYaml, async () => {
  const sandbox = sandboxHome();
  const { dir, base } = proRepo();
  const r = await runSandboxCi(proCheck, dir, server({ home: sandbox.home }).env, { repo: 'Acme/pro', trustedRef: base, ...fakeApp({ missing: ['Acme/licensing'] }) });
  assert.deepEqual(r, { notRun: 'no access to Acme/licensing: install the Miu GitHub App there, or give this server a deploy key for it (docs/install.md; a deploy key serves Composer, npm and git, not actions/checkout)', secrets: 'none' });
  assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false);
  const failed = await runSandboxCi(proCheck, dir, server({ home: sandbox.home }).env, { repo: 'Acme/pro', trustedRef: base, mint: async () => { throw new Error('GitHub: HTTP 500'); }, revoke: async () => {} });
  assert.match(failed.notRun, /^could not get access to Acme\/free, Acme\/pro/);
});

test('more GitHub-token secrets than the worker takes: not run, before any token is made', needsYaml, async () => {
  const app = fakeApp();
  const steps = Array.from({ length: 9 }, (_, i) => `      - run: echo "\${{ secrets.T${i} || github.token }}"`).join('\n');
  const dir = repo({ '.github/workflows/test.yml': `jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with: { repository: Acme/free }\n${steps}\n` });
  const r = await runSandboxCi(check, dir, server({ home: sandboxHome().home }).env, { repo: 'Acme/pro', trustedRef: git(dir, 'rev-parse', 'HEAD').stdout.trim(), mint: app.mint, revoke: app.revoke });
  assert.match(r.notRun, /uses 9 secrets as a GitHub token; Miu gives at most 8/);
  assert.deepEqual(app.calls.mint, []);
});

test('another owner\'s checkout must be public; one named by an expression is not run', needsYaml, async () => {
  const app = fakeApp();
  const other = 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with: { repository: Other/lib }\n';
  await runSandboxCi(check, repo({ '.github/workflows/test.yml': other }), server({ home: sandboxHome().home }).env, { repo: 'Acme/pro', mint: app.mint, revoke: app.revoke });
  // Only another owner's public repo: a token that reads no code of this owner's.
  assert.deepEqual(app.calls.mint, [['Acme', ['pro'], ['Other/lib']]]);
  assert.deepEqual(app.calls.opts[0].permissions, { metadata: 'read' });
  const expr = await runSandboxCi(check, repo({ '.github/workflows/test.yml': 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with: { repository: "${{ github.event.inputs.repo }}" }\n' }), server({ home: sandboxHome().home }).env, { repo: 'Acme/pro', ...fakeApp() });
  assert.match(expr.notRun, /expression/);
});

test('a run that reaches nothing over the network gets no token and no secrets', async () => {
  const sandbox = sandboxHome();
  const app = fakeApp();
  const r = await runSandboxCi(check, repo(), server({ home: sandbox.home }).env, { repo: 'Acme/pro', mint: app.mint, revoke: app.revoke });
  assert.equal(r.status, 0);
  assert.deepEqual(app.calls.mint, []);
  assert.doesNotMatch(sandbox.read('argv'), /--secrets-stdin/);
  assert.equal(sandbox.read('stdin'), '');
});

test('a download the workflow skips under act needs no token: Miu ships the sibling instead', needsYaml, async () => {
  const app = fakeApp();
  const skipped = PRO.replace('        uses: actions/checkout@v4\n        with:\n          repository: Acme/free', '        if: ${{ !env.ACT }}\n        uses: actions/checkout@v4\n        with:\n          repository: Acme/free');
  assert.notEqual(skipped, PRO);
  const dir = repo({ '.github/workflows/test.yml': skipped });
  await runSandboxCi(proCheck, dir, server({ home: sandboxHome().home }).env, { repo: 'Acme/pro', trustedRef: git(dir, 'rev-parse', 'HEAD').stdout.trim(), mint: app.mint, revoke: app.revoke });
  assert.ok(!app.calls.mint[0][1].includes('free'), JSON.stringify(app.calls.mint));
  assert.deepEqual(app.calls.mint[0][1], ['pro', 'tools', 'hub']);
});

test('the sibling is shipped where the trusted workflow checks it out, in place of the pull request\'s copy', async () => {
  assert.deepEqual(siblingPaths([{ jobs: { a: { steps: [{ uses: 'actions/checkout@v4', with: { repository: 'acme/FREE', path: 'xspeed-free/' } }, { uses: 'actions/checkout@v4', with: { repository: 'Acme/free', path: '../escape' } }, { uses: 'actions/checkout@v4', with: { repository: 'Acme/free', path: '.github' } }, { uses: 'actions/checkout@v4', with: { repository: 'Acme/other', path: 'x' } }] } } }], 'Acme/free'), ['xspeed-free']);
  const dir = repo({ 'xspeed-free/planted.php': '<?php // from the PR\n' });
  const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  git(dir, 'checkout', '-q', '--orphan', 'sib'); git(dir, 'rm', '-rqf', '.');
  fs.writeFileSync(path.join(dir, 'free.php'), '<?php\n'); git(dir, 'add', 'free.php'); git(dir, 'commit', '-qm', 'free');
  const tree = git(dir, 'rev-parse', 'HEAD^{tree}').stdout.trim();
  const run = (args, env, input) => Promise.resolve(spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', input, env: { ...process.env, ...(env ?? {}) } }).stdout.trim());
  const out = await ciRunCommit(run, sha, 'm', [{ path: 'xspeed-free', tree }]);
  const files = git(dir, 'ls-tree', '-r', '--name-only', out).stdout.trim().split('\n');
  assert.ok(files.includes('xspeed-free/free.php'));
  assert.ok(!files.includes('xspeed-free/planted.php'));
  assert.ok(files.includes('code.php'));
});

test('the worker reads its secrets header before the tar, and refuses one that is missing or not plain', () => {
  const sandbox = sandboxHome();
  const src = fs.mkdtempSync(path.join(tmp, 'hdr-'));
  fs.mkdirSync(path.join(src, '.github/workflows'), { recursive: true });
  fs.writeFileSync(path.join(src, '.github/workflows/test.yml'), OK);
  const tar = spawnSync('tar', ['-c', '-C', src, '.']).stdout;
  const { env } = server({ home: sandbox.home });
  const run = (head) => spawnSync(WORKER, ['.github/workflows/test.yml', 'push', '60', 'a'], { input: Buffer.concat([Buffer.from(head), tar]), env, encoding: 'utf8' });
  const ok = run('miu-ci-secrets 1\nGITHUB_TOKEN=ghs_abc\n');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(sandbox.read('stdin'), 'GITHUB_TOKEN=ghs_abc');
  const none = run('miu-ci-secrets 0\n');
  assert.equal(none.status, 0, none.stderr);
  assert.doesNotMatch(sandbox.read('argv'), /--secrets-stdin/);
  for (const [head, why] of [['', /no secrets header/], ['miu-ci-secrets 2\nA=b\n', /not a plain NAME=value|cut short/], ['miu-ci-secrets 1\nA=b c\n', /not a plain NAME=value/], ['miu-ci-secrets 1\nA=$(id)\n', /not a plain NAME=value/]]) {
    fs.rmSync(path.join(sandbox.home, 'argv'), { force: true });
    const r = run(head);
    assert.equal(r.status, 2, head);
    assert.match(r.stderr, why);
    assert.doesNotMatch(r.stderr, /\$\(id\)|b c/);
    assert.equal(fs.existsSync(path.join(sandbox.home, 'argv')), false);
  }
});

test('profile validation: repos is a short list of owner/name', () => {
  assert.equal(sandboxCiProblem({ label: 'x', sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', repos: ['Acme/lib'] } }), null);
  assert.match(sandboxCiProblem({ label: 'x', sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', repos: ['../x'] } }), /sandbox_ci.repos/);
  assert.match(sandboxCiProblem({ label: 'x', sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', repos: ['acme/..'] } }), /sandbox_ci.repos/);
  assert.equal(sandboxCiProblem({ label: 'x', sandbox_ci: { workflow: '.github/workflows/a.yml', job: 'a', repos: ['acme/.github'] } }), null);
  assert.equal(prCiProblem([{ workflow: '.github/workflows/ci.yml', repos: ['Acme/lib'] }]), null);
  assert.match(prCiProblem([{ workflow: '.github/workflows/ci.yml', repos: 'Acme/lib' }]), /repos/);
  assert.match(prCiProblem([{ workflow: '.github/workflows/ci.yml', repos: ['../x'] }]), /repos/);
  const [j] = jobsOf('.github/workflows/ci.yml', { on: 'pull_request', jobs: { a: { 'runs-on': 'ubuntu-latest', steps: [{ run: 'id' }] } } }, { listed: { workflow: '.github/workflows/ci.yml', repos: ['Acme/lib'] } });
  assert.deepEqual(j.check.sandbox_ci.repos, ['Acme/lib']);
});

test('the sibling ships at the ref its checkout asks for; an expression picks the pull request\'s branch name, else main', async () => {
  const at = (ref) => [{ jobs: { a: { steps: [{ uses: 'actions/checkout@v4', with: { repository: 'Acme/free', path: 'free', ...(ref === undefined ? {} : { ref }) } }] } } }];
  const cases = [
    [at('${{ steps.freeref.outputs.ref }}'), 'feat/x', ['refs/heads/feat/x'], 'refs/heads/feat/x'],
    [at('${{ steps.freeref.outputs.ref }}'), 'feat/x', [], 'refs/heads/main'],
    [at('${{ steps.freeref.outputs.ref }}'), '--upload-pack=x', ['refs/heads/x'], 'refs/heads/main'],
    [at('release/2.1'), 'feat/x', ['refs/heads/release/2.1'], 'refs/heads/release/2.1'],
    [at(undefined), 'feat/x', [], 'HEAD'],
  ];
  for (const [docs, head, has, want] of cases) {
    const calls = [];
    const git = async (args) => { calls.push(args); if (args[0] === 'ls-remote') return has.filter((h) => args.slice(2).includes(h)).map((h) => `abc\t${h}`).join('\n'); return args[0] === 'rev-parse' ? '1234567890' : ''; };
    const r = await shipSibling({ git, siblingRepo: 'Acme/free', headRef: head, docs, auth: null });
    assert.ok(calls.some((c) => c[0] === 'fetch' && c.includes(`+${want}:refs/miu-ci/sibling-${Buffer.from(want).toString('hex')}`)), `${JSON.stringify(docs[0].jobs.a.steps[0].with.ref)} -> ${want}: ${JSON.stringify(calls)}`);
    assert.deepEqual(r.extra.map((x) => x.path), ['free']);
  }
  const none = async (args) => (args[0] === 'ls-remote' ? '' : '');
  await assert.rejects(shipSibling({ git: none, siblingRepo: 'Acme/free', headRef: 'dev', docs: at('release/9'), auth: null }), /no branch release\/9/);
  // The pull request writes the checkout: a tag or a commit is not shipped, only a branch.
  const tags = async (args) => (args[0] === 'ls-remote' ? (args.includes('refs/tags/v3.7.2') ? 'abc\trefs/tags/v3.7.2' : '') : '');
  await assert.rejects(shipSibling({ git: tags, siblingRepo: 'Acme/free', headRef: 'dev', docs: at('v3.7.2'), auth: null }), /no branch v3\.7\.2; Miu ships a sibling's branch, not a tag or a commit/);
  await assert.rejects(shipSibling({ git: none, siblingRepo: 'Acme/free', headRef: 'dev', docs: at('0123456789abcdef0123456789abcdef01234567'), auth: null }), /not a tag or a commit/);
  const two = [{ jobs: { a: { steps: [{ uses: 'actions/checkout@v4', with: { repository: 'Acme/free', path: 'free', ref: 'a' } }] }, b: { steps: [{ uses: 'actions/checkout@v4', with: { repository: 'Acme/free', path: 'free', ref: 'b' } }] } } }];
  await assert.rejects(shipSibling({ git: none, siblingRepo: 'Acme/free', headRef: 'dev', docs: two, auth: null }), /at different refs: workflow 1 job (a|b) asks for (a|b), workflow 1 job (a|b) for (a|b)/);
  assert.equal(await shipSibling({ git: none, siblingRepo: 'Acme/other', headRef: 'dev', docs: at('main'), auth: null }), null);
});

// ---- repositories read with a deploy key

// A stand-in worker that keeps the header Miu sends before the tar.
function headerWorker() {
  const dir = fs.mkdtempSync(path.join(tmp, 'hw-'));
  const worker = path.join(dir, 'worker');
  script(worker, `IFS= read -r h; echo "$h" > "${dir}/head"; n=\${h#miu-ci-secrets }; n=\${n%% *}; for ((i=0;i<n;i++)); do IFS= read -r l; echo "$l" >> "${dir}/secrets"; done; cat > /dev/null\necho '${report([{ label: 'php', status: 'passed', exit_code: 0, output: '[t/php]   🏁  Job succeeded' }]).trim()}'`);
  const s = server({ worker });
  const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch { return ''; } };
  return { ...s, head: () => read('head'), secrets: () => read('secrets').split('\n').filter(Boolean).sort() };
}
// A stand-in for bin/miu-ci-mirror: a bundle of a one-commit repository.
function fakeMirror() {
  const dir = fs.mkdtempSync(path.join(tmp, 'fm-'));
  spawnSync('git', ['init', '-q', '--initial-branch=main', dir]);
  fs.writeFileSync(path.join(dir, 'f'), 'x'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'x');
  const helper = path.join(dir, 'helper');
  script(helper, `git -C "${dir}" bundle create -q - --branches`);
  return { MIU_CI_MIRROR_USER: 'miu-mirror', MIU_CI_MIRROR_HELPER: helper };
}
const keyList = (lines) => { const f = path.join(tmp, `keys-${process.hrtime.bigint()}`); fs.writeFileSync(f, lines); return f; };

test('the deploy-key list names repositories by their first word; comments and junk are skipped', () => {
  assert.deepEqual(deployKeyRepos(keyList('# repo key fingerprint\nAcme/licensing /home/a/key SHA256:x\n\n  ../x /k SHA256:y\nnot-a-repo\n')), ['Acme/licensing']);
  assert.deepEqual(deployKeyRepos(path.join(tmp, 'absent')), []);
});

test('a repo Composer reads is read with this server\'s deploy key, not the App: no token for it, and the worker is told', needsYaml, async () => {
  const s = headerWorker();
  const app = fakeApp();
  const { dir, base } = proRepo();
  const r = await runSandboxCi(proCheck, dir, { ...s.env, ...fakeMirror(), MIU_CI_MIRRORS_CONF: keyList('Acme/licensing /k SHA256:x\n') }, { repo: 'Acme/pro', trustedRef: base, mint: app.mint, revoke: app.revoke });
  assert.equal(r.status, 0, JSON.stringify(r));
  assert.deepEqual(app.calls.mint, [['Acme', ['free', 'pro', 'tools', 'hub'], []]]);
  assert.equal(s.head(), 'miu-ci-secrets 3 repo=Acme/pro mirrors=Acme/licensing');
});

test('a run whose only private package comes by deploy key, but whose workflow names a token, gets one that reads no code', needsYaml, async () => {
  const s = headerWorker();
  const app = fakeApp();
  const wf = `jobs:\n  php:\n    runs-on: ubuntu-22.04\n    steps:\n      - name: Check out Free\n        if: \${{ !env.ACT }}\n        uses: actions/checkout@v4\n        with: { repository: Acme/free, token: "\${{ secrets.FREE_REPO_TOKEN || github.token }}" }\n      - run: composer install --prefer-dist\n        env:\n          COMPOSER_AUTH: '{"github-oauth":{"github.com":"\${{ secrets.FREE_REPO_TOKEN || github.token }}"}}'\n`;
  const dir = repo({ '.github/workflows/test.yml': wf, 'composer.json': JSON.stringify({ repositories: [{ type: 'vcs', url: 'git@github.com:Acme/licensing.git' }] }) });
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const r = await runSandboxCi(proCheck, dir, { ...s.env, ...fakeMirror(), MIU_CI_MIRRORS_CONF: keyList('acme/LICENSING /k SHA256:x\n') }, { repo: 'Acme/pro', trustedRef: base, mint: app.mint, revoke: app.revoke });
  assert.equal(r.status, 0, JSON.stringify(r));
  // Composer sends it with public downloads too, so it must be a real token: metadata of the own repo only.
  assert.deepEqual(app.calls.mint, [['Acme', ['pro'], []]]);
  assert.deepEqual(app.calls.opts[0].permissions, { metadata: 'read' });
  assert.deepEqual(app.calls.revoked, [TOKEN]);
  // The list's spelling, which the sudo rule names.
  assert.equal(s.head(), 'miu-ci-secrets 2 repo=Acme/pro mirrors=acme/LICENSING');
  assert.deepEqual(s.secrets(), [`FREE_REPO_TOKEN=${TOKEN}`, `GITHUB_TOKEN=${TOKEN}`]);
});

test('a repo the workflow checks out still needs the App: actions/checkout does not read the mirror', needsYaml, async () => {
  const s = headerWorker();
  const app = fakeApp();
  const wf = 'jobs:\n  php:\n    runs-on: ubuntu-22.04\n    steps:\n      - uses: actions/checkout@v4\n        with: { repository: Acme/licensing }\n';
  const dir = repo({ '.github/workflows/test.yml': wf });
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  await runSandboxCi(proCheck, dir, { ...s.env, ...fakeMirror(), MIU_CI_MIRRORS_CONF: keyList('Acme/licensing /k SHA256:x\n') }, { repo: 'Acme/pro', trustedRef: base, mint: app.mint, revoke: app.revoke });
  assert.deepEqual(app.calls.mint, [['Acme', ['licensing'], []]]);
  assert.equal(s.head(), 'miu-ci-secrets 1 repo=Acme/pro');
});

test('without a deploy key, a repo the App cannot reach is still not run, and says both ways in', needsYaml, async () => {
  const { dir, base } = proRepo();
  const r = await runSandboxCi(proCheck, dir, server({ home: sandboxHome().home }).env, { repo: 'Acme/pro', trustedRef: base, ...fakeApp({ missing: ['Acme/licensing'] }) });
  assert.match(r.notRun, /^no access to Acme\/licensing: install the Miu GitHub App there, or give this server a deploy key for it/);
});

// A local "GitHub" with the repository, a real key, root's list (owned by
// this test's account, which stands in for root), and the helper's folders.
function keyed() {
  const root = fs.mkdtempSync(path.join(tmp, 'keyed-'));
  const origin = path.join(root, 'gh/Acme/licensing.git');
  const work = path.join(root, 'work');
  spawnSync('git', ['init', '-q', '--bare', '--initial-branch=main', origin]);
  spawnSync('git', ['init', '-q', work]);
  const commit = (msg) => { fs.writeFileSync(path.join(work, 'f.txt'), msg); git(work, 'add', '-A'); git(work, 'commit', '-qm', msg); git(work, 'push', '-q', origin, 'HEAD:refs/heads/main'); return git(work, 'rev-parse', 'HEAD').stdout.trim(); };
  const key = path.join(root, 'id_deploy');
  spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'deploy', '-f', key]);
  fs.chmodSync(key, 0o600);
  const fp = spawnSync('ssh-keygen', ['-lf', key, '-E', 'sha256'], { encoding: 'utf8' }).stdout.split(' ')[1];
  const conf = path.join(root, 'ci-mirrors');
  const hosts = path.join(root, 'known_hosts');
  fs.writeFileSync(conf, `# repository key fingerprint\nAcme/licensing ${key} ${fp}\n`, { mode: 0o644 });
  fs.writeFileSync(hosts, fs.readFileSync(new URL('../lib/github-known-hosts', import.meta.url)), { mode: 0o644 });
  const mirrors = path.join(root, 'mirrors');
  const knobs = { MIU_CI_MIRRORS_CONF: conf, MIU_CI_KNOWN_HOSTS: hosts, MIU_CI_MIRROR_HOST: `file://${root}/gh/`, MIU_CI_MIRRORS_DIR: mirrors, MIU_CI_ROOT_UID: String(process.getuid()) };
  const env = { ...process.env, ...knobs };
  const helper = (repo = 'Acme/licensing') => spawnSync(MIRROR, [repo], { env, maxBuffer: 64 * 1024 * 1024 });
  // The bundle the helper wrote, opened: the commit main is at.
  const tip = (out) => { const b = path.join(fs.mkdtempSync(path.join(tmp, 'b-')), 'r.bundle'); fs.writeFileSync(b, out); return spawnSync('git', ['bundle', 'list-heads', b], { encoding: 'utf8' }).stdout.split('\n').find((l) => l.endsWith(' refs/heads/main'))?.split(' ')[0]; };
  return { root, origin, commit, key, fp, conf, hosts, mirrors, env, knobs, helper, tip };
}

test('the mirror helper fetches with the deploy key into its own mirror and writes a bundle; GitHub down, it uses a copy up to a day old', () => {
  const k = keyed();
  const first = k.commit('one');
  let r = k.helper();
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(k.tip(r.stdout), first);
  assert.ok(fs.existsSync(path.join(k.mirrors, 'acme/licensing.git/objects')));
  const second = k.commit('two');
  r = k.helper('acme/LICENSING');
  assert.equal(k.tip(r.stdout), second);
  assert.doesNotMatch(String(r.stdout) + String(r.stderr), new RegExp(fs.readFileSync(k.key, 'utf8').split('\n')[1].replace(/[+/]/g, '.')));
  fs.renameSync(k.origin, `${k.origin}.away`);
  r = k.helper();
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(k.tip(r.stdout), second);
  assert.match(String(r.stderr), /^ci-mirror: note: could not fetch Acme\/licensing with its deploy key; the job read the copy from .* UTC$/m);
  spawnSync('touch', ['-d', '2 days ago', path.join(k.mirrors, 'acme/licensing.git')]);
  r = k.helper();
  assert.equal(r.status, 2);
  assert.match(String(r.stderr), /older than 24 hours/);
  assert.equal(r.stdout.length, 0);
});

test('the mirror helper refuses unless root\'s list, the key and its fingerprint all check out', () => {
  const k = keyed();
  k.commit('one');
  const refused = (why, setup, undo, repo) => {
    setup?.();
    try {
      const r = k.helper(repo);
      assert.equal(r.status, 2, `${why}: ${r.stderr}`);
      assert.match(String(r.stderr), why);
      assert.equal(r.stdout.length, 0);
    } finally { undo?.(); }
  };
  const text = fs.readFileSync(k.conf, 'utf8');
  const set = (t) => () => fs.writeFileSync(k.conf, t), back = () => fs.writeFileSync(k.conf, text);
  refused(/no deploy key for Acme\/other/, null, null, 'Acme/other');
  for (const bad of ['Acme/..', 'Acme/-x', '../x', 'a b']) refused(/not a repository name/, null, null, bad);
  refused(/not root's own file/, () => fs.chmodSync(k.conf, 0o664), () => fs.chmodSync(k.conf, 0o644));
  refused(/not root's own file/, () => { k.env.MIU_CI_ROOT_UID = '0'; }, () => { k.env.MIU_CI_ROOT_UID = String(process.getuid()); });
  refused(/must be this account's own, mode 600 or 400/, () => fs.chmodSync(k.key, 0o640), () => fs.chmodSync(k.key, 0o600));
  refused(/is not the one .* names/, set(text.replace(/SHA256:\S+/, `SHA256:${'A'.repeat(43)}`)), back);
  refused(/gives no SHA256 fingerprint/, set(text.replace(/ SHA256:\S+/, '')), back);
  refused(/more than repository, key file and fingerprint/, set(text.replace(/\n$/, ' extra\n')), back);
  refused(/no root-owned GitHub host key file/, () => fs.chmodSync(k.hosts, 0o666), () => fs.chmodSync(k.hosts, 0o644));
  refused(/could not fetch Acme\/licensing with its deploy key$/m, () => fs.renameSync(k.origin, `${k.origin}.away`), () => fs.renameSync(`${k.origin}.away`, k.origin));
  // A last line without a newline counts.
  fs.writeFileSync(k.conf, text.replace(/\n$/, ''));
  assert.equal(k.helper().status, 0);
});

test('composer.lock loses the dist of a deploy-key package only', () => {
  const pkg = (name, url) => ({ name, version: 'dev-main', source: { type: 'git', url, reference: 'abc' }, dist: { type: 'zip', url: `https://api.github.com/repos/${name}/zipball/abc` } });
  const lock = { 'content-hash': 'h', packages: [pkg('acme/licensing', 'git@github.com:ACME/licensing.git'), pkg('acme/other', 'https://github.com/Acme/other.git')], 'packages-dev': [pkg('acme/lic-dev', 'https://github.com/acme/licensing')] };
  const out = JSON.parse(lockWithoutDists(JSON.stringify(lock), ['Acme/licensing']));
  assert.equal(out.packages[0].dist, undefined);
  assert.deepEqual(out.packages[0].source, lock.packages[0].source);
  assert.deepEqual(out.packages[1].dist, lock.packages[1].dist);
  assert.equal(out['packages-dev'][0].dist, undefined);
  assert.equal(out['content-hash'], 'h');
  assert.equal(lockWithoutDists(JSON.stringify(lock), ['Acme/none']), null);
  assert.equal(lockWithoutDists('{not json', ['Acme/licensing']), null);
});

// The whole way: Miu asks the helper (through sudo, as its own account), puts
// the copy and the lock change in the tar, the worker gives the job its git
// config, and an sb stand-in clones the GitHub URL from inside the job's
// environment, as Composer would.
function keyedRun() {
  const k = keyed();
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const sb = path.join(home, 'sandbox/sb-src/sb');
  fs.mkdirSync(path.dirname(sb), { recursive: true });
  script(sb, `if [ "$2" = plan ]; then echo '{"jobs":[{"id":"php","cells":[{"matrix":{}}]}]}'; exit 0; fi
if [ "$3" = --help ]; then exit 0; fi
project="$6"; cat > /dev/null
cp "$project/.env" "${home}/env" 2>/dev/null || true
cp "$project/composer.lock" "${home}/lock" 2>/dev/null || true
git -C "$project" status --porcelain > "${home}/status"
git -C "$project" ls-files | grep -c '^.miu-ci/' > "${home}/committed-copy"
( set -a; . "$project/.env"; set +a; git clone -q git@github.com:Acme/licensing.git "${home}/cloned" && git -C "${home}/cloned" rev-parse HEAD > "${home}/cloned-sha" ) 2> "${home}/clone-err"
{ grep -rlF -- "$(sed -n 2p "${k.key}")" "$project"; grep -rlF -- "${k.key}" "$project"; } > "${home}/key-seen" 2>/dev/null
echo '{"ok":true,"cells":[{"label":"php","status":"passed","exit_code":0,"output":"[t/php]   🏁  Job succeeded"}]}'`);
  const s = server({ home });
  const env = { ...s.env, ...k.knobs, MIU_CI_MIRROR_USER: 'miu-mirror', MIU_CI_MIRROR_HELPER: MIRROR };
  const lock = { 'content-hash': 'h', packages: [{ name: 'acme/licensing', version: 'dev-main', source: { type: 'git', url: 'git@github.com:Acme/licensing.git', reference: 'abc' }, dist: { type: 'zip', url: 'https://api.github.com/repos/Acme/licensing/zipball/abc' } }] };
  const wf = 'jobs:\n  php:\n    runs-on: ubuntu-22.04\n    steps:\n      - run: composer install\n';
  const dir = repo({ '.github/workflows/test.yml': wf, '.env': "# Don't commit real keys here\nAPP=1\n", 'composer.json': JSON.stringify({ repositories: [{ type: 'vcs', url: 'git@github.com:acme/LICENSING.git' }] }), 'composer.lock': JSON.stringify(lock) });
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const app = fakeApp();
  const objectsBefore = git(dir, 'count-objects', '-v').stdout;
  const tmpBefore = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('miu-ci-mirror-'));
  const go = () => runSandboxCi(proCheck, dir, env, { repo: 'Acme/pro', trustedRef: base, mint: app.mint, revoke: app.revoke });
  const read = (f) => { try { return fs.readFileSync(path.join(home, f), 'utf8').trim(); } catch { return ''; } };
  return { k, s, env, go, read, app, dir, home, objectsBefore, tmpBefore };
}

test('end to end: the job installs the deploy-key repo from its copy; no key, no token, the PR\'s own files untouched', needsYaml, async () => {
  const t = keyedRun();
  const first = t.k.commit('one');
  const r = await t.go();
  assert.equal(r.status, 0, JSON.stringify(r));
  assert.deepEqual(t.app.calls.mint, []);
  // The helper ran as its own account, for the list's spelling.
  assert.deepEqual(t.s.sudoAll(), [`-n -H -u miu-mirror ${MIRROR} Acme/licensing`, `-n -H -u ubuntu ${WORKER} .github/workflows/test.yml pull_request 1800 php`]);
  assert.equal(t.read('cloned-sha'), first, t.read('clone-err'));
  assert.equal(t.read('key-seen'), '', 'the key, or its path, is in the job\'s workspace');
  assert.equal(t.read('status'), '');
  assert.equal(t.read('committed-copy'), '0');
  assert.equal(JSON.parse(t.read('lock')).packages[0].dist, undefined);
  assert.match(t.read('env'), /^GIT_CONFIG_VALUE_0=git@github\.com:Acme\/licensing\.git$/m);
  // Miu's lines first, the base branch's after: an open quote there could only take in what follows it.
  assert.match(t.read('env'), /^GIT_CONFIG_COUNT=4\n[\s\S]*\n# Don't commit real keys here\nAPP=1$/);
  // The pull request's clone has no new branch or tag, its tree is as it was,
  // and it holds no copy: the commit with the copies lived in a throwaway store.
  assert.equal(git(t.dir, 'status', '--porcelain', '--untracked-files=no').stdout, '');
  const objectsAfter = git(t.dir, 'count-objects', '-v').stdout;
  assert.equal(objectsAfter, t.objectsBefore);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('miu-ci-mirror-')).filter((f) => !t.tmpBefore.includes(f)), []);
  // GitHub down: the run still passes on the copy, and its log says so first.
  fs.renameSync(t.k.origin, `${t.k.origin}.away`);
  const stale = await t.go();
  assert.equal(stale.status, 0, JSON.stringify(stale));
  assert.match(stale.log, /^Note: could not fetch Acme\/licensing with its deploy key; the job read the copy from/);
});

test('no mirror account, or a helper that refuses: not run, and no token is left alive', needsYaml, async () => {
  const t = keyedRun();
  t.k.commit('one');
  delete t.env.MIU_CI_MIRROR_USER;
  assert.match((await t.go()).notRun, /reads Acme\/licensing with a deploy key, but has no ci-mirror account/);
  t.env.MIU_CI_MIRROR_USER = 'miu-mirror';
  fs.chmodSync(t.k.key, 0o644);
  assert.match((await t.go()).notRun, /must be this account's own, mode 600 or 400/);
});

test('the worker refuses a link or special file in the copies, and a missing copy', needsYaml, () => {
  const sandbox = sandboxHome();
  const { env } = server({ home: sandbox.home });
  const send = (setup) => {
    const src = fs.mkdtempSync(path.join(tmp, 'mc-'));
    fs.mkdirSync(path.join(src, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(src, '.github/workflows/test.yml'), OK);
    const copy = path.join(src, '.miu-ci/mirrors/acme/licensing.git');
    fs.mkdirSync(path.join(copy, 'objects'), { recursive: true });
    fs.writeFileSync(path.join(copy, 'HEAD'), 'ref: refs/heads/main\n');
    setup(src, copy);
    const tar = spawnSync('tar', ['-c', '-C', src, '.']).stdout;
    return spawnSync(WORKER, ['.github/workflows/test.yml', 'push', '60', 'a'], { input: Buffer.concat([Buffer.from('miu-ci-secrets 0 mirrors=Acme/licensing\n'), tar]), env, encoding: 'utf8' });
  };
  assert.equal(send(() => {}).status, 0);
  // Modes a plain tar of this account's files cannot carry: made by hand.
  const crafted = (entries) => spawnSync('python3', ['-c', `
import io, json, sys, tarfile
out = io.BytesIO()
with tarfile.open(fileobj=out, mode="w") as t:
    for name, kind, mode, data in json.loads(sys.argv[1]):
        i = tarfile.TarInfo(name); i.mode = mode
        if kind == "dir": i.type = tarfile.DIRTYPE; t.addfile(i)
        elif kind == "link": i.type = tarfile.SYMTYPE; i.linkname = data; t.addfile(i)
        else: b = data.encode(); i.size = len(b); t.addfile(i, io.BytesIO(b))
sys.stdout.buffer.write(out.getvalue())`, JSON.stringify(entries)]).stdout;
  const base = [['.github', 'dir', 0o755, ''], ['.github/workflows', 'dir', 0o755, ''], ['.github/workflows/test.yml', 'file', 0o644, OK], ['.miu-ci', 'dir', 0o755, ''], ['.miu-ci/mirrors', 'dir', 0o755, '']];
  const sendTar = (entries) => spawnSync(WORKER, ['.github/workflows/test.yml', 'push', '60', 'a'], { input: Buffer.concat([Buffer.from('miu-ci-secrets 0 mirrors=Acme/licensing\n'), crafted(entries)]), env, encoding: 'utf8' });
  const copyOk = [['.miu-ci/mirrors/acme', 'dir', 0o755, ''], ['.miu-ci/mirrors/acme/licensing.git', 'dir', 0o755, ''], ['.miu-ci/mirrors/acme/licensing.git/HEAD', 'file', 0o644, 'ref: refs/heads/main\n'], ['.miu-ci/mirrors/acme/licensing.git/objects', 'dir', 0o755, '']];
  // A folder locked to this account still gets checked: a link inside it is found.
  const locked = sendTar([...base, ['.miu-ci/mirrors/acme', 'dir', 0o755, ''], ['.miu-ci/mirrors/acme/licensing.git', 'dir', 0o755, ''], ['.miu-ci/mirrors/acme/licensing.git/HEAD', 'file', 0o644, 'x'], ['.miu-ci/mirrors/acme/licensing.git/objects', 'link', 0o777, '/etc'], ['.miu-ci/mirrors/acme', 'dir', 0o100, '']]);
  assert.equal(locked.status, 2, locked.stderr);
  assert.match(locked.stderr, /refused: a link or special file under .miu-ci/);
  const unreadable = sendTar([...base, ...copyOk, ['.env', 'file', 0o200, 'A=1\n']]);
  assert.equal(unreadable.status, 2, unreadable.stderr);
  assert.match(unreadable.stderr, /refused: \.env is not readable/);
  for (const [setup, why] of [
    [(src, copy) => fs.symlinkSync('/etc', path.join(copy, 'objects/x')), /refused: a link or special file under .miu-ci/],
    [(src, copy) => spawnSync('mkfifo', [path.join(copy, 'objects/f')]), /refused: a link or special file under .miu-ci/],
    [(src, copy) => fs.rmSync(path.join(copy, 'HEAD')), /not run: Miu sent no copy of Acme\/licensing/],
    [(src) => fs.writeFileSync(path.join(src, '.env'), 'GIT_CONFIG_COUNT=1\n'), /sets GIT_CONFIG_COUNT/],
    [(src) => spawnSync('mkfifo', [path.join(src, '.env')]), /refused: \.env is not a plain file/],
  ]) {
    const r = send(setup);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, why);
  }
  // Without mirrors in the header, a .miu-ci from the tar is dropped, link or not.
  const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
  const src = fs.mkdtempSync(path.join(tmp, 'mc-'));
  fs.mkdirSync(path.join(src, '.github/workflows'), { recursive: true });
  fs.writeFileSync(path.join(src, '.github/workflows/test.yml'), OK);
  fs.symlinkSync(outside, path.join(src, '.miu-ci'));
  const r = spawnSync(WORKER, ['.github/workflows/test.yml', 'push', '60', 'a'], { input: Buffer.concat([Buffer.from('miu-ci-secrets 0\n'), spawnSync('tar', ['-c', '-C', src, '.']).stdout]), env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(sandbox.read('files'), /miu-ci/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('the worker revokes only an installation token, nothing else', () => {
  const sandbox = sandboxHome();
  const src = fs.mkdtempSync(path.join(tmp, 'hdr-'));
  fs.mkdirSync(path.join(src, '.github/workflows'), { recursive: true });
  fs.writeFileSync(path.join(src, '.github/workflows/test.yml'), OK);
  const tar = spawnSync('tar', ['-c', '-C', src, '.']).stdout;
  const s = server({ home: sandbox.home });
  const r = spawnSync(WORKER, ['.github/workflows/test.yml', 'push', '60', 'a'], { input: Buffer.concat([Buffer.from('miu-ci-secrets 1\nGITHUB_TOKEN=not_an_installation_token\n'), tar]), env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.curl('argv'), '');
});

test('the deploy-key copy is made before any token: a helper that fails leaves nothing minted', needsYaml, async () => {
  const s = headerWorker();
  const app = fakeApp();
  const { dir, base } = proRepo();
  const failing = fakeMirror();
  script(failing.MIU_CI_MIRROR_HELPER, 'echo "not run: this server has no deploy key for Acme/licensing" >&2; exit 2');
  const r = await runSandboxCi(proCheck, dir, { ...s.env, ...failing, MIU_CI_MIRRORS_CONF: keyList('Acme/licensing /k SHA256:x\n') }, { repo: 'Acme/pro', trustedRef: base, mint: app.mint, revoke: app.revoke });
  assert.deepEqual(r, { notRun: 'not run: this server has no deploy key for Acme/licensing', secrets: 'none' });
  assert.deepEqual(app.calls.mint, []);
  assert.equal(s.head(), '');
});

// xspeed-pro #246: ci.yml checks Free out at xspeed-free with the freeref
// expression; deploy.yml, a release workflow Miu never runs, at main.
test('only the jobs a run runs pick the sibling\'s ref: a release workflow\'s own checkout does not conflict', async () => {
  const free = (ref) => ({ name: 'Check out Free (xspeed) as sibling', uses: 'actions/checkout@v4', with: { repository: 'Acme/free', ref, token: '${{ secrets.FREE_REPO_TOKEN || github.token }}', path: 'xspeed-free' } });
  const job = (ref, extra = {}) => ({ 'runs-on': 'ubuntu-22.04', steps: [{ uses: 'actions/checkout@v4' }, { id: 'freeref', run: 'echo ref=main >> "$GITHUB_OUTPUT"' }, free(ref), { run: 'composer install' }], ...extra });
  const workflows = [
    { path: '.github/workflows/ci.yml', doc: { on: { workflow_dispatch: {}, workflow_call: {}, pull_request: {} }, jobs: { php: job('${{ steps.freeref.outputs.ref }}'), js: job('${{ steps.freeref.outputs.ref }}') } } },
    { path: '.github/workflows/deploy.yml', doc: { on: { push: { tags: ['*'] } }, jobs: { build: job('main') } } },
  ];
  const fetched = [];
  const git = async (args) => { if (args[0] === 'fetch') fetched.push(args.at(-1)); if (args[0] === 'ls-remote') return ''; return args[0] === 'rev-parse' ? '1234567890' : ''; };
  const ship = (running) => shipSibling({ git, siblingRepo: 'Acme/free', headRef: 'feat/guided-setup-pro-plan-items-return', docs: workflows.map((w) => w.doc), names: workflows.map((w) => w.path), keep: (i, id) => running.has(`${i}:${id}`), auth: null });
  // With the profile's pr_ci (Pro lists ci.yml's php and js), and with the default rule.
  for (const list of [[{ workflow: '.github/workflows/ci.yml', jobs: ['php', 'js'] }], undefined]) {
    const running = runningJobs(workflows, { list, base: 'dev', changed: ['a.php'] });
    assert.deepEqual([...running].sort(), ['0:js', '0:php']);
    fetched.length = 0;
    const r = await ship(running);
    assert.deepEqual(r.extra.map((x) => x.path), ['xspeed-free']);
    assert.match(fetched[0], /^\+refs\/heads\/main:refs\/miu-ci\/sibling-/);
  }
  // Two jobs that do run and truly disagree: refused, naming both.
  const clash = [{ path: '.github/workflows/ci.yml', doc: { on: { pull_request: {} }, jobs: { php: job('${{ steps.freeref.outputs.ref }}'), lint: job('release/2.1') } } }];
  const running = runningJobs(clash, {});
  await assert.rejects(shipSibling({ git, siblingRepo: 'Acme/free', headRef: 'x', docs: clash.map((w) => w.doc), names: clash.map((w) => w.path), keep: (i, id) => running.has(`${i}:${id}`), auth: null }),
    (e) => /two jobs this run runs check Acme\/free out at xspeed-free at different refs: ci\.yml job (php|lint) asks for (an expression|release\/2\.1), ci\.yml job (php|lint) for (an expression|release\/2\.1)/.test(e.message) && e.lasting === true);
  // A job a running job needs counts too.
  assert.deepEqual([...runningJobs([{ path: '.github/workflows/ci.yml', doc: { on: { pull_request: {} }, jobs: { setup: job('main'), test: { ...job('main'), needs: 'setup' } } } }], {})].sort(), ['0:setup', '0:test']);
});

test('deploy-key copies left by a run that never finished are swept; a running one is kept', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'sweep-'));
  for (const n of ['miu-ci-mirror-old', 'miu-ci-mirror-new', 'other-old']) fs.mkdirSync(path.join(dir, n, 'objects'), { recursive: true });
  const old = new Date(Date.now() - 6 * 3600 * 1000);
  for (const n of ['miu-ci-mirror-old', 'other-old']) fs.utimesSync(path.join(dir, n), old, old);
  assert.equal(sweepMirrorCopies(undefined, dir), 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['miu-ci-mirror-new', 'other-old']);
});

// ---- root's list of the server's CI secrets per repository

// Miu's account runs pull request code, so it can call the worker itself with
// any repo= and allow=. Root's list caps what those can ask for.
{
  const NAMES_WF = 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id, env: { A: "${{ secrets.ALPHA }}", B: "${{ secrets.BETA }}" } }]\n';
  const ALPHA_WF = 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id, env: { A: "${{ secrets.ALPHA }}" } }]\n';
  const direct = (wf, head, envPlus = {}) => {
    const sandbox = sandboxHome();
    const src = fs.mkdtempSync(path.join(tmp, 'names-src-'));
    fs.mkdirSync(path.join(src, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(src, '.github/workflows/test.yml'), wf);
    const tar = spawnSync('tar', ['-c', '-C', src, '.']).stdout;
    const env = { ...server({ home: sandbox.home }).env, ...envPlus };
    const r = spawnSync(WORKER, ['.github/workflows/test.yml', 'push', '60', 'a'], { input: Buffer.concat([Buffer.from(head), tar]), env, encoding: 'utf8' });
    return { r, called: fs.existsSync(path.join(sandbox.home, 'argv')) };
  };
  const list = namesList('# CI secrets per repository\nAcme/R ALPHA # the test job\nacme/other BETA\n');

  test('a name outside root\'s list for the repository is refused even when allow= has it', needsYaml, () => {
    const { r, called } = direct(NAMES_WF, 'miu-ci-secrets 0 repo=acme/r allow=ALPHA,BETA\n', { MIU_CI_SECRET_NAMES: list });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /names CI secrets the base branch's job names, but .*ci-secret-names does not list for acme\/r: BETA/);
    assert.equal(called, false, 'Sandbox was not called');
  });

  test('allow= and root\'s list intersect: a name on both runs, and the repository matches in any case', needsYaml, () => {
    const { r, called } = direct(ALPHA_WF, 'miu-ci-secrets 0 repo=acme/r allow=ALPHA,BETA\n', { MIU_CI_SECRET_NAMES: list });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(called, true);
    // On the list but not asked for by allow=: still refused.
    const notAsked = direct(ALPHA_WF, 'miu-ci-secrets 0 repo=acme/r allow=BETA\n', { MIU_CI_SECRET_NAMES: list });
    assert.notEqual(notAsked.r.status, 0);
    assert.match(notAsked.r.stderr, /base branch's job does not: ALPHA/);
    assert.equal(notAsked.called, false);
  });

  test('another repository\'s line, or no repo=, gives nothing', needsYaml, () => {
    for (const head of ['miu-ci-secrets 0 repo=acme/other allow=ALPHA\n', 'miu-ci-secrets 0 allow=ALPHA\n']) {
      const { r, called } = direct(ALPHA_WF, head, { MIU_CI_SECRET_NAMES: list });
      assert.notEqual(r.status, 0, head);
      assert.match(r.stderr, /does not list for .*: ALPHA/, head);
      assert.equal(called, false, head);
    }
  });

  test('a missing list, a link, or one that is not root\'s own or others can write allows nothing', needsYaml, () => {
    const good = namesList('acme/r ALPHA\n');
    const link = path.join(path.dirname(good), 'link');
    fs.symlinkSync(good, link);
    const [uid, gid] = SELF.split(':').map(Number);
    for (const [envPlus, why] of [
      [{ MIU_CI_SECRET_NAMES: path.join(tmp, 'no-such-names') }, /is missing or a link, so this server gives none: ALPHA/],
      [{ MIU_CI_SECRET_NAMES: link }, /is missing or a link, so this server gives none: ALPHA/],
      [{ MIU_CI_SECRET_NAMES: namesList('acme/r ALPHA\n', 0o664) }, /is not root's own file that only root can write, so this server gives none: ALPHA/],
      [{ MIU_CI_SECRET_NAMES: namesList('acme/r ALPHA\n', 0o646) }, /is not root's own file/],
      [{ MIU_CI_SECRET_NAMES: good, MIU_CI_SECRET_NAMES_OWNER: `${uid}:${gid + 1}` }, /is not root's own file/],
      [{ MIU_CI_SECRET_NAMES: good, MIU_CI_SECRET_NAMES_OWNER: `${uid + 1}:${gid}` }, /is not root's own file/],
    ]) {
      const { r, called } = direct(ALPHA_WF, 'miu-ci-secrets 0 repo=acme/r allow=ALPHA\n', envPlus);
      assert.notEqual(r.status, 0, JSON.stringify(envPlus));
      assert.match(r.stderr, why, JSON.stringify(envPlus));
      assert.equal(called, false, JSON.stringify(envPlus));
    }
    // The same file, owned as expected, runs.
    assert.equal(direct(ALPHA_WF, 'miu-ci-secrets 0 repo=acme/r allow=ALPHA\n', { MIU_CI_SECRET_NAMES: good }).r.status, 0);
  });

  test('a workflow that names no server secret runs without any list, and Miu\'s own names need none', needsYaml, () => {
    const none = { MIU_CI_SECRET_NAMES: path.join(tmp, 'no-such-names') };
    assert.equal(direct(OK, 'miu-ci-secrets 0\n', none).r.status, 0);
    const token = 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id, env: { T: "${{ secrets.GITHUB_TOKEN }}" } }]\n';
    const r = direct(token, 'miu-ci-secrets 1 repo=acme/r\nGITHUB_TOKEN=ghs_abc\n', none).r;
    assert.equal(r.status, 0, r.stderr);
  });
}

// ---- the QA run's fast checks (lib/fastchecks.mjs, which bin/qa-run runs)

test('the QA run\'s fast checks: a withheld run gives fixed words to the run log and fast-checks.md, a normal one its output, both with the dev comparison', needsYaml, async () => {
  const MARK = 'mark-in-the-job-9182';
  const raw = (cls, cells) => `miu-ci-secrets-class v3 ${cls}\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells })}\n`;
  const failed = (text) => ({ label: MARK, matrix: { php: MARK }, status: 'failed', exit_code: 1, error: MARK, output: `[t/a] ⭐ Run Main Unit\n[t/a]   | ${text}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed` });
  const passed = { label: 'a', status: 'passed', exit_code: 0, output: '[t/a]   🏁  Job succeeded' };
  async function qaRun(pr, dev) {
    const ctx = fs.mkdtempSync(path.join(tmp, 'ctx-'));
    const lines = [];
    const fast = createFastChecks({ checks: [check], write: (f, text) => fs.writeFileSync(path.join(ctx, f), text), log: (l) => lines.push(l) });
    const prDir = repo(), devDir = repo();
    const envs = new Map([[prDir, fakeWorker(pr).env], [devDir, fakeWorker(dev).env]]);
    await fast.runAll({ prDir, devDir: () => devDir, run: (c, dir) => runSandboxCi(c, dir, envs.get(dir)) });
    fast.flush(true);
    return { file: fs.readFileSync(path.join(ctx, 'fast-checks.md'), 'utf8'), log: lines.join('\n') };
  }
  // Withheld (even with the job's text in what the worker gave): failed on the PR, not run on dev.
  const w = await qaRun({ stdout: raw('sandbox', [failed(MARK)]), stderr: `sb: ${MARK}\n`, exit: 1 }, { stdout: 'miu-ci-secrets-class v3 sandbox\n', stderr: `fatal: ${MARK}\n`, exit: 1 });
  for (const [where, text] of Object.entries(w)) assert.ok(!text.includes(MARK), `${where}: ${text}`);
  assert.match(w.file, /- CI: FAILED \(exit 1\), could not be compared with dev \(the CI worker stopped before Sandbox gave a result \(details withheld\)\)/);
  assert.match(w.file, /_Not shown: this job may have received a credential/);
  assert.match(w.log, /check CI: failed in \d+s\ncheck CI: running on dev to compare\ncheck CI: no comparison with dev/);
  // Withheld and not run on the PR: fixed words.
  const n = await qaRun({ stdout: 'miu-ci-secrets-class v3 sandbox\n', stderr: `${MARK}\n`, exit: 2 }, {});
  for (const [where, text] of Object.entries(n)) assert.ok(!text.includes(MARK), `${where}: ${text}`);
  assert.match(n.file, /- CI: not run \(the CI worker stopped before Sandbox gave a result \(details withheld\)\)/);
  assert.match(n.log, /check CI: not run, the CI worker stopped/);
  // Normal ("none"): the output, and dev's answer.
  const ok = await qaRun({ stdout: raw('none', [failed('ERROR: visible-normal-output')]), exit: 1 }, { stdout: raw('none', [passed]) });
  assert.match(ok.file, /- CI: FAILED \(exit 1\), passes on dev, so this PR introduced it/);
  assert.match(ok.file, /ERROR: visible-normal-output/);
  assert.match(ok.log, /check CI: passes on dev/);
  const notRunNone = await qaRun({ stdout: 'miu-ci-secrets-class v3 none\nmiu-ci-preflight v2 worker\n', stderr: 'act not found\n', exit: 2 }, {});
  assert.match(notRunNone.file, /- CI: not run \(act not found\)/, 'a run with no secrets keeps its words');
});

test('the worker\'s output is read as UTF-8 text, so a character split across two chunks stays whole', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'split-'));
  const out = Buffer.from(`miu-ci-secrets-class v3 none\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'café', status: 'failed', exit_code: 1, output: '[t/a] ⭐ Run Main Unit\n[t/a]   | Error: café\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed', miu_closed: ['failed'], miu_no_node: false }] })}\n`);
  const at = out.indexOf(Buffer.from('é')) + 1;
  fs.writeFileSync(path.join(dir, 'o1'), out.subarray(0, at));
  fs.writeFileSync(path.join(dir, 'o2'), out.subarray(at));
  const err = Buffer.from('sb: café\n');
  fs.writeFileSync(path.join(dir, 'e1'), err.subarray(0, 7));
  fs.writeFileSync(path.join(dir, 'e2'), err.subarray(7));
  const worker = path.join(dir, 'worker');
  script(worker, `cat > /dev/null\ncat "${dir}/o1"; cat "${dir}/e1" >&2; sleep 0.3; cat "${dir}/o2"; cat "${dir}/e2" >&2`);
  const r = await runSandboxCi(check, repo(), server({ worker }).env);
  assert.equal(r.status, 1, JSON.stringify(r));
  assert.match(r.out, /## café \(exit 1\)/);
  assert.deepEqual(r.failure.lines, ['Error: café']);
  // Errors: the not-run reason keeps its é too.
  script(worker, `cat > /dev/null\necho 'miu-ci-secrets-class v3 none'; echo 'miu-ci-preflight v2 worker'; cat "${dir}/e1" >&2; sleep 0.3; cat "${dir}/e2" >&2; exit 3`);
  const n = await runSandboxCi(check, repo(), server({ worker }).env);
  assert.equal(n.notRun, 'sb: café');
});

// ---- round 12 (Sol's review of c23c07a)

test('round 12 S1: a job that uses github.token or secrets.GITHUB_TOKEN gets Miu\'s token (one that reads no code), so it is never class none', needsYaml, async () => {
  for (const step of ['      - run: gh api user\n        env: { GH_TOKEN: "${{ github.token }}" }', '      - run: echo "${{ secrets.GITHUB_TOKEN }}"', "      - if: github.token != ''\n        run: echo x"]) {
    const s = headerWorker();
    const app = fakeApp();
    await runSandboxCi(check, repo({ '.github/workflows/test.yml': `jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n${step}\n` }), s.env, { repo: 'Acme/pro', mint: app.mint, revoke: app.revoke });
    assert.deepEqual(app.calls.mint, [['Acme', ['pro'], []]], step);
    assert.deepEqual(app.calls.opts[0].permissions, { metadata: 'read' }, step);
    assert.deepEqual(s.secrets(), [`GITHUB_TOKEN=${TOKEN}`], step);
  }
  const s = headerWorker();
  const app = fakeApp();
  await runSandboxCi(check, repo({ '.github/workflows/test.yml': 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n' }), s.env, { repo: 'Acme/pro', mint: app.mint, revoke: app.revoke });
  assert.deepEqual([app.calls.mint, s.secrets()], [[], []], 'no reference: no token');
});

test('round 12 S1: reposNeeded sees github.token and secrets.GITHUB_TOKEN anywhere in the job, the jobs it needs and the workflow env', () => {
  const job = (steps, over = {}) => ({ jobs: { a: { steps, ...over } } });
  for (const doc of [
    job([{ run: 'x', env: { T: '${{ github.token }}' } }]),
    job([{ run: 'x', env: { T: "${{ github['token'] }}" } }]),
    job([{ run: 'echo ${{ secrets.github_token }}' }]),
    job([{ run: 'x', with: { t: "${{ secrets['GITHUB_TOKEN'] }}" } }]),
    job([{ if: "github.token != ''", run: 'x' }]),
    job([{ run: 'x' }], { env: { T: '${{ github.token }}' } }),
    { env: { T: '${{ github.token }}' }, jobs: { a: { steps: [{ run: 'x' }] } } },
    { jobs: { a: { needs: 'b', steps: [{ run: 'x' }] }, b: { steps: [{ run: 'echo ${{ github.token }}' }] } } },
  ]) assert.equal(reposNeeded(doc, 'a').token, true, JSON.stringify(doc));
  assert.equal(reposNeeded(job([{ run: 'echo $GITHUB_SHA ${{ github.sha }}' }]), 'a').token, false);
  // A step act leaves out counts too (round 13): ACT is not provably set from the workflow.
  assert.equal(reposNeeded(job([{ if: '${{ !env.ACT }}', run: 'echo ${{ github.token }}' }, { run: 'id' }]), 'a').token, true);
});

test('round 12 M1: no node is "not run" only when no step ran before it; a step that prints the error, or one after another step, is a failure', async () => {
  for (const n of ['later', 'printed']) {
    const r = await runSandboxCi(check, repo(), fakeWorker({ exit: 1, stdout: report([{ label: 'a', status: 'failed', exit_code: 1, output: NONODE[n] }]) }).env);
    assert.deepEqual([r.notRun, r.status], [undefined, 1], n);
    assert.equal(r.outcomes[0].status, 'failed', n);
  }
});

test('round 12 M1: a cell Sandbox stopped at its time limit failed and timed out, in both classes, beside a job that passed', () => {
  const cells = [{ label: 'a', status: 'failed', error: 'timed out after 900s', output: '[t/a] ⭐ Run Main Unit\n[t/a]   | still going' }, { label: 'b', status: 'passed', exit_code: 0, output: '[t/b] 🏁  Job succeeded' }];
  for (const cls of ['none', 'sandbox']) {
    const r = resultOf({ stdout: `miu-ci-secrets-class v3 ${cls}\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells })}\n`, stderr: '' });
    assert.deepEqual([r.notRun, r.status, r.timedOut], [undefined, 1, true], cls);
    assert.deepEqual(r.outcomes, [{ job: 1, status: 'timed_out', exit: null }, { job: 2, status: 'passed', exit: 0 }], cls);
    assert.match(fastCheckOutput(r), /- job 1 \(timed out\)\n- job 2 \(passed, exit 0\)/, cls);
  }
  // Only Sandbox's own words for its time limit count.
  const other = resultOf({ stdout: `miu-ci-secrets-class v3 none\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', error: 'timed out after 900s, said the job' }] })}\n`, stderr: '' });
  assert.equal(other.timedOut, undefined);
});

// ---- round 13 (Sol's review of 5984dc6)

test('round 13 item 3: Miu reads no node the same way from a report without the worker\'s flags', async () => {
  const cut = `${NONODE.first}\n${'[nonode.yml/first]   ☁  git clone https://example.invalid/x\n'.repeat(120)}`;
  for (const [output, notRun] of [[NONODE.first, true], [cut, false], [NONODE.first.replace('Failure - Main Cache Composer', 'Failure - Main Other'), false]]) {
    const r = await runSandboxCi(check, repo(), fakeWorker({ exit: 1, stdout: report([{ label: 'a', status: 'failed', exit_code: 1, output }]) }).env);
    assert.equal(r.notRun !== undefined, notRun, output.slice(-80));
  }
});

test('round 13 item 4: a token is made only for a workflow that names one, a step act leaves out included', () => {
  const job = (steps, over = {}) => ({ jobs: { a: { steps, ...over } } });
  for (const doc of [
    job([{ run: 'echo ${{ github.token }}' }]),
    job([{ run: "echo ${{ github['token'] }}" }]),
    job([{ run: 'echo ${{ github["token"] }}' }]),
    job([{ uses: 'actions/checkout@v4', with: { token: '${{ secrets.GITHUB_TOKEN }}' } }]),
    job([{ if: '${{ !env.ACT }}', run: 'echo ${{ github.token }}' }]),
    job([{ run: 'x' }], { env: { GH_TOKEN: '${{ secrets.github_token }}' } }),
    { env: { T: '${{ github.token }}' }, jobs: { a: { steps: [{ run: 'x' }] } } },
  ]) assert.equal(reposNeeded(doc, 'a').token, true, JSON.stringify(doc));
  // Not by itself: the context as a whole, or an action that may default to the token.
  for (const doc of [
    job([{ run: "echo ${{ github.sha }} ${{ github['ref'] }} ${{ secrets.FOO }}" }]),
    job([{ run: 'curl https://github.com/x; echo github' }]),
    job([{ run: 'echo ${{ toJSON(github) }}' }]),
    job([{ uses: 'actions/checkout@v4' }]),
    job([{ uses: 'shivammathur/setup-php@v2', with: { 'php-version': '8.3' } }]),
  ]) assert.equal(reposNeeded(doc, 'a').token, false, JSON.stringify(doc));
});

test('round 14 low: a checkout of a ref of this repository needs access to it, as act fetches it', () => {
  const job = (w) => ({ jobs: { a: { steps: [{ uses: 'actions/checkout@v4', ...(w ? { with: w } : {}) }] } } });
  assert.deepEqual(reposNeeded(job(), 'a', 'Acme/free').checkouts, []);
  assert.deepEqual(reposNeeded(job({ path: 'x', 'fetch-depth': 0 }), 'a', 'Acme/free').checkouts, []);
  for (const ref of ['main', '${{ github.head_ref }}', '']) assert.deepEqual(reposNeeded(job({ ref }), 'a', 'Acme/free').checkouts, ['Acme/free'], ref);
  assert.match(reposNeeded(job({ ref: 'main' }), 'a', '').problem, /does not know its name/);
});

// ---- round 15: the run's token revoked, and confirmed, before any text is shown

test('round 15: a token run\'s text is shown only when GitHub confirmed its token revoked; a failed or unconfirmed revocation withholds it', needsYaml, async () => {
  const stdout = `{"ok":false,"cells":[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] ⭐ Run Main Unit\\n[t/a]   | Error: boom-r15 ${TOKEN}\\n[t/a]   ❌  Failure - Main Unit [1s]\\n[t/a] 🏁  Job failed"}]}`;
  const plan = '{"jobs":[{"id":"php","cells":[{"matrix":{}}]}]}';
  const { dir, base } = proRepo();
  const at = Date.now();
  for (const [name, answer, shown] of [
    ['GitHub confirmed', true, true],
    ['GitHub said 500', false, false],
    ['the call threw', new Error('ECONNRESET'), false],
    ['an answer that is not true', undefined, false],
  ]) {
    const tried = [];
    const revoke = async (t) => { tried.push(t); if (answer instanceof Error) throw answer; return answer; };
    const sandbox = sandboxHome({ stdout, plan });
    const r = await runSandboxCi(proCheck, dir, server({ home: sandbox.home }).env, { repo: 'Acme/pro', trustedRef: base, mint: fakeApp().mint, revoke });
    assert.equal(sandbox.read('stdin').includes(`GITHUB_TOKEN=${TOKEN}`), true, `${name}: the job had the token`);
    assert.deepEqual([r.secrets, r.status], ['token', 1], name);
    assert.ok(!JSON.stringify(r).includes(TOKEN), `${name}: the token is masked either way`);
    if (shown) {
      assert.deepEqual([r.revoked, r.withheld, r.revokedAt >= at, tried], [true, undefined, true, [TOKEN]], name);
      assert.match(r.log, /boom-r15/);
    } else {
      assert.deepEqual([r.revoked, r.withheld, r.revokedAt], [false, true, undefined], name);
      assert.deepEqual(tried, [TOKEN, TOKEN, TOKEN], `${name}: three tries`);
      assert.ok(!JSON.stringify(r).includes('boom-r15'), name);
      assert.match(fastCheckOutput(r), /has not confirmed revoked/);
    }
  }
});

test('round 15: "sandbox" stays withheld whatever the revocation, and a v2 marker is unknown', () => {
  const cells = [{ label: 'a', status: 'failed', exit_code: 1, output: '[t/a]   | boom-r15\n[t/a] 🏁  Job failed' }];
  for (const [cls, want] of [['v3 sandbox', 'sandbox'], ['v2 none', 'unknown'], ['v2 token', 'unknown']]) {
    const r = resultOf({ stdout: `miu-ci-secrets-class ${cls}\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells, miu_kept: 6000 })}\n`, stderr: '' }, TOKEN, { sent: true, revokedAt: Date.now() });
    assert.deepEqual([r.secrets, r.withheld], [want, true], cls);
    assert.ok(!JSON.stringify(r).includes('boom-r15'), cls);
  }
});

test('round 15: revokeConfirmed is true for a 204, or for a 401 on a call with the token after it; never throws', async () => {
  const { revokeConfirmed } = await import('../lib/ghapp.mjs');
  const real = globalThis.fetch;
  const calls = [];
  try {
    for (const [answers, want] of [[[204], true], [[401, 401], true], [[200, 401], true], [[500, 200], false], [[500, 500], false], [[500, 403], false], [['throw', 'throw'], false], [['throw', 401], true]]) {
      calls.length = 0;
      let i = 0;
      globalThis.fetch = async (url, o) => { calls.push([o.method, url, o.headers.Authorization]); const a = answers[i++]; if (a === 'throw') throw new Error('ECONNRESET'); return { status: a }; };
      assert.equal(await revokeConfirmed(TOKEN), want, JSON.stringify(answers));
      assert.deepEqual(calls[0], ['DELETE', 'https://api.github.com/installation/token', `token ${TOKEN}`]);
      assert.deepEqual(calls.slice(1), answers[0] === 204 ? [] : [['GET', 'https://api.github.com/installation/repositories?per_page=1', `token ${TOKEN}`]], JSON.stringify(answers));
    }
  } finally { globalThis.fetch = real; }
});

// ---- rounds 16-17: one token at a time, held by the worker; live marks; the drain; LFS

// A stand-in Sandbox that stamps when sb ci run starts and ends (it takes 0.4 s).
function stamped(sandbox, stamps, label) {
  const sb = path.join(sandbox.home, 'sandbox/sb-src/sb');
  fs.renameSync(sb, `${sb}.real`);
  script(sb, `if [ "$2" = run ] && [ "$3" != --help ]; then echo "${label} start $(date +%s%3N)" >> "${stamps}"; "$0.real" "$@"; rc=$?; sleep 0.4; echo "${label} end $(date +%s%3N)" >> "${stamps}"; exit $rc; fi\nexec "$0.real" "$@"`);
  return sandbox;
}
const stampsOf = (file) => Object.fromEntries(fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => { const [who, what, t] = l.split(' '); return [`${who} ${what}`, Number(t)]; }));
const waitFor = async (ok, n = 300) => { for (let i = 0; i < n && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(ok(), 'waited too long'); };
const PHP_PLAN = '{"jobs":[{"id":"php","cells":[{"matrix":{}}]}]}';
const plainCheck = { label: 'CI', sandbox_ci: { workflow: '.github/workflows/test.yml', job: 'a' } };
const plainRepo = () => repo({ '.github/workflows/test.yml': 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n' });
const failedOut = (word) => `{"ok":false,"cells":[{"label":"a","status":"failed","exit_code":1,"output":"[t/a]   | ${word}\\n[t/a] 🏁  Job failed"}]}`;
const marksOf = (dir) => fs.readdirSync(dir).filter((n) => /^live-[0-9a-f]+\.json$/.test(n)).map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
// Whether the CI lock is free now (another descriptor could take it whole).
const lockFree = (dir) => spawnSync('python3', ['-I', '-c', 'import fcntl,sys\ntry:\n    fcntl.flock(open(sys.argv[1]), fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept OSError:\n    sys.exit(1)', path.join(dir, 'ci.lock')]).status === 0;

test('a token run and any other run never overlap, whichever starts first: the worker holds the CI lock, and revokes the token before it lets go', needsYaml, async () => {
  const { dir, base } = proRepo();
  for (const tokenFirst of [true, false]) {
    const lockDir = lockFolder();
    const stamps = path.join(fs.mkdtempSync(path.join(tmp, 'stamps-')), 'log');
    fs.writeFileSync(stamps, '');
    let minted = false;
    const app = fakeApp();
    const ts = server({ home: stamped(sandboxHome({ plan: PHP_PLAN }), stamps, 'token').home, lockDir });
    // GitHub, as the worker's curl sees it: 204 for the revocation, and whether the CI lock was still held then.
    script(path.join(ts.env.PATH.split(':')[0], 'curl'), `cat > /dev/null\nif python3 -I -c 'import fcntl,sys\ntry:\n    fcntl.flock(open(sys.argv[1]), fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept OSError:\n    sys.exit(1)' "${path.join(lockDir, 'ci.lock')}"; then echo "token revoked-unlocked $(date +%s%3N)" >> "${stamps}"; else echo "token revoked-locked $(date +%s%3N)" >> "${stamps}"; fi\nprintf 204`);
    const token = () => runSandboxCi(proCheck, dir, ts.env, { repo: 'Acme/pro', trustedRef: base, mint: async (...a) => { minted = true; return app.mint(...a); }, revoke: async () => true });
    const plain = () => runSandboxCi(plainCheck, plainRepo(), server({ home: stamped(sandboxHome(), stamps, 'plain').home, lockDir }).env, { repo: 'Acme/pro' });
    let runs;
    if (tokenFirst) { const t = token(); await waitFor(() => fs.readFileSync(stamps, 'utf8').includes('token start')); runs = [t, plain()]; }
    else { const p = plain(); await waitFor(() => fs.readFileSync(stamps, 'utf8').includes('plain start')); runs = [p, token()]; }
    const [a, b] = await Promise.all(runs);
    assert.ok(minted);
    assert.deepEqual([a.status, b.status], [0, 0], JSON.stringify([a, b]));
    const t = stampsOf(stamps);
    assert.ok(t['token revoked-locked'] && !t['token revoked-unlocked'], `the worker revokes while it holds the lock: ${JSON.stringify(t)}`);
    if (tokenFirst) assert.ok(t['plain start'] > t['token revoked-locked'], `the other run waits for the revocation: ${JSON.stringify(t)}`);
    else assert.ok(t['token start'] > t['plain end'], `the token run waits for the other to end: ${JSON.stringify(t)}`);
    assert.ok(lockFree(lockDir));
  }
});

test('a wait for the CI lock is bounded: not run, "try again later", and the lock is free for the next run', needsYaml, async () => {
  const lockDir = lockFolder();
  const holder = spawn('python3', ['-I', '-c', 'import fcntl,sys,time\nf=open(sys.argv[1])\nfcntl.flock(f, fcntl.LOCK_EX)\nprint("held", flush=True)\nsys.stdin.read()', path.join(lockDir, 'ci.lock')], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise((r) => holder.stdout.once('data', r));
  const r = await runSandboxCi(plainCheck, plainRepo(), { ...server({ home: sandboxHome().home, lockDir }).env, MIU_CI_LOCK_WAIT: '1' }, { repo: 'Acme/pro' });
  assert.match(r.notRun ?? '', /another Sandbox CI run held the CI lock for 0 minutes; try again later/, JSON.stringify(r));
  holder.stdin.end();
  await new Promise((res) => holder.on('close', res));
  const ok = await runSandboxCi(plainCheck, plainRepo(), server({ home: sandboxHome().home, lockDir }).env, { repo: 'Acme/pro' });
  assert.equal(ok.status, 0, JSON.stringify(ok));
  // No lock file (miu-release has not made it): not run.
  const none = fs.mkdtempSync(path.join(tmp, 'lock-'));
  enableCiText(none, undefined, 0);
  const missing = await runSandboxCi(plainCheck, plainRepo(), server({ home: sandboxHome().home, lockDir: none }).env, { repo: 'Acme/pro' });
  assert.match(missing.notRun ?? '', /no CI lock at .*ci\.lock; root runs miu-release worker/);
});

test('the worker holds the CI lock itself: a dashboard that dies leaves it held until the worker ends', needsYaml, { timeout: 60000 }, async () => {
  const lockDir = lockFolder();
  const sandbox = sandboxHome();
  const sb = path.join(sandbox.home, 'sandbox/sb-src/sb');
  fs.renameSync(sb, `${sb}.real`);
  script(sb, `if [ "$2" = run ] && [ "$3" != --help ]; then sleep 2; fi\nexec "$0.real" "$@"`);
  const env = server({ home: sandbox.home, lockDir }).env;
  const spool = path.join(fs.mkdtempSync(path.join(tmp, 'ci-')), '0.spool');
  const code = `const { runSandboxCi } = await import(${JSON.stringify(new URL('../lib/sandboxci.mjs', import.meta.url).href)});
    runSandboxCi(${JSON.stringify(plainCheck)}, ${JSON.stringify(plainRepo())}, process.env, { repo: 'Acme/pro', spool: ${JSON.stringify(spool)}, onStart: (pid) => console.log('pid', pid) });`;
  const dash = spawn(process.execPath, ['--input-type=module', '-e', code], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const pid = await new Promise((resolve) => dash.stdout.on('data', (d) => { const m = /pid (\d+)/.exec(String(d)); if (m) resolve(Number(m[1])); }));
  await waitFor(() => !lockFree(lockDir));
  dash.kill('SIGKILL');
  await new Promise((r) => dash.on('exit', r));
  assert.equal(lockFree(lockDir), false, 'the worker still holds it');
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 400);
  assert.ok(lockFree(lockDir), 'gone with the worker');
});

test('live marks: written before the token, until GitHub\'s expires_at once known, then the revocation plus the hold; later runs show text only from then', needsYaml, async () => {
  const { dir, base } = proRepo();
  const lockDir = lockFolder();
  const t0 = Date.now();
  const expiresAt = t0 + 30 * 60 * 1000;
  let atMint = null, atRevoke = null;
  const r = await runSandboxCi(proCheck, dir, server({ home: sandboxHome({ plan: PHP_PLAN, stdout: failedOut('boom-token') }).home, lockDir }).env, { repo: 'Acme/pro', trustedRef: base,
    mint: async (...a) => { atMint = marksOf(lockDir); return { ...(await fakeApp().mint(...a)), expiresAt }; },
    revoke: async () => { atRevoke = marksOf(lockDir); return true; } });
  assert.equal(atMint.length, 1, 'marked before the token exists');
  assert.ok(atMint[0].until >= t0 + TOKEN_LIFE_MS, JSON.stringify(atMint));
  assert.deepEqual(atRevoke.map((m) => m.until), [expiresAt + 2 * 60 * 1000], 'GitHub\'s expiry plus two minutes, before it is handed off');
  const [after] = marksOf(lockDir);
  assert.deepEqual([r.revoked, after.until - r.revokedAt, r.holdMs], [true, 5 * 60 * 1000, 5 * 60 * 1000], JSON.stringify([r, after]));
  // A run after it: its text from the mark's end, not before.
  const next = await runSandboxCi(plainCheck, plainRepo(), server({ home: sandboxHome({ stdout: failedOut('boom-later') }).home, lockDir }).env, { repo: 'Acme/pro' });
  assert.deepEqual([next.secrets, next.withheld, next.liveTokenUntil], ['none', undefined, after.until]);
  assert.match(fastCheckOutput(next, after.until - 1), /^_Not shown/);
  assert.match(fastCheckOutput(next, after.until), /boom-later/);
  // Not confirmed: the mark stays at GitHub's expiry, and the run itself never shows.
  const failed = await runSandboxCi(proCheck, dir, server({ home: sandboxHome({ plan: PHP_PLAN }).home, lockDir: lockFolder() }).env, { repo: 'Acme/pro', trustedRef: base, mint: async (...a) => ({ ...(await fakeApp().mint(...a)), expiresAt }), revoke: async () => false });
  assert.deepEqual([failed.secrets, failed.revoked, failed.withheld], ['token', false, true]);
});

test('live marks fail closed: a mark too far ahead of its writing, a clock behind it, a mark or folder that cannot be read', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'marks-'));
  const now = Date.now();
  const put = (m) => fs.writeFileSync(path.join(dir, `live-${Math.random().toString(16).slice(2)}.json`), typeof m === 'string' ? m : JSON.stringify(m));
  assert.equal(liveTokenUntil(dir, now), null);
  put({ written: now - 10, until: now - 5 });
  assert.equal(liveTokenUntil(dir, now), null, 'ended before the run began');
  const far = fs.mkdtempSync(path.join(tmp, 'marks-'));
  fs.writeFileSync(path.join(far, 'live-aa.json'), JSON.stringify({ written: now - 4 * 3600e3, until: now - 3600e3 }));
  assert.equal(liveTokenUntil(far, now), Number.MAX_SAFE_INTEGER, 'more than two hours past its writing: never taken as ended');
  const behind = fs.mkdtempSync(path.join(tmp, 'marks-'));
  fs.writeFileSync(path.join(behind, 'live-bb.json'), JSON.stringify({ written: now + 3600e3, until: now + 3700e3 }));
  assert.equal(liveTokenUntil(behind, now + 7200e3, null, now), Number.MAX_SAFE_INTEGER, 'the clock reads earlier than its writing');
  put('not json');
  // Held for good, the file named for whoever removes it, and the marks past it still pruned.
  fs.writeFileSync(path.join(dir, 'live-ee.json'), JSON.stringify({ written: now - 50 * 3600e3, until: now - 49 * 3600e3 }));
  const said = [];
  const err = console.error;
  console.error = (m) => said.push(String(m));
  try { assert.equal(liveTokenUntil(dir, now), Number.MAX_SAFE_INTEGER); } finally { console.error = err; }
  assert.ok(!fs.existsSync(path.join(dir, 'live-ee.json')), 'a mark a day past its end goes, after an unreadable one too');
  assert.ok(said.some((m) => m.includes(dir) && /live-[0-9a-f]+\.json cannot be read/.test(m)), said.join('\n'));
  assert.equal(liveTokenUntil(path.join(dir, 'no-such-folder'), now), Number.MAX_SAFE_INTEGER);
});

test('a token that reads a repository with Git LFS holds its text, and later runs, an hour and two minutes after the revocation', needsYaml, async () => {
  const lockDir = lockFolder();
  // The pull request's own repository, read with the token (its lint job checks it out), has LFS files.
  const { dir, base } = proRepo();
  fs.writeFileSync(path.join(dir, '.gitattributes'), 'assets/*.bin filter=lfs diff=lfs merge=lfs -text\n');
  git(dir, 'add', '.gitattributes'); git(dir, 'commit', '-qm', 'lfs');
  const r = await runSandboxCi(proCheck, dir, server({ home: sandboxHome({ plan: PHP_PLAN }).home, lockDir }).env, { repo: 'Acme/pro', trustedRef: base, mint: fakeApp().mint, revoke: async () => true });
  assert.deepEqual([r.revoked, r.holdMs], [true, 62 * 60 * 1000]);
  assert.equal(marksOf(lockDir)[0].until - r.revokedAt, 62 * 60 * 1000);
  assert.match(fastCheckOutput(r, r.revokedAt + 61 * 60 * 1000), /^_Not shown/);
  // Another repository it reads (the mint says, from its .gitattributes): the same.
  const p2 = proRepo();
  const other = await runSandboxCi(proCheck, p2.dir, server({ home: sandboxHome({ plan: PHP_PLAN }).home, lockDir: lockFolder() }).env, { repo: 'Acme/pro', trustedRef: p2.base, mint: async (...a) => ({ ...(await fakeApp().mint(...a)), lfs: true }), revoke: async () => true });
  assert.equal(other.holdMs, 62 * 60 * 1000);
  // Neither: five minutes.
  const p3 = proRepo();
  const plain = await runSandboxCi(proCheck, p3.dir, server({ home: sandboxHome({ plan: PHP_PLAN }).home, lockDir: lockFolder() }).env, { repo: 'Acme/pro', trustedRef: p3.base, mint: fakeApp().mint, revoke: async () => true });
  assert.equal(plain.holdMs, 5 * 60 * 1000);
});

test('a mint that fails or gives no token leaves no live mark; one that hangs is cut off', needsYaml, async () => {
  const { dir, base } = proRepo();
  for (const mint of [async () => { throw new Error('GitHub: HTTP 500'); }, async () => ({ missing: ['Acme/pro'] })]) {
    const lockDir = lockFolder();
    const r = await runSandboxCi(proCheck, dir, server({ home: sandboxHome({ plan: PHP_PLAN }).home, lockDir }).env, { repo: 'Acme/pro', trustedRef: base, mint, revoke: async () => true });
    assert.ok(r.notRun, JSON.stringify(r));
    assert.deepEqual(marksOf(lockDir), []);
  }
});

test('after a restart or a deploy: no CI run starts until the runs from before it ended, then text is on; a run from before stays withheld', needsYaml, async () => {
  const { drainCi, ciTextEnabledAt } = await import('../lib/sandboxci.mjs');
  const lockDir = lockFolder();
  fs.rmSync(path.join(lockDir, 'text-enabled.json'));
  // A QA run of the previous dashboard, as /proc shows it.
  const proc = fs.mkdtempSync(path.join(tmp, 'proc-'));
  const pid = path.join(proc, '999999');
  fs.mkdirSync(pid);
  fs.writeFileSync(path.join(pid, 'cmdline'), ['node', '/srv/miu-releases/old/bin/qa-run', '--repo', 'o/r', ''].join('\0'));
  fs.writeFileSync(path.join(pid, 'stat'), `999999 (node) S ${Array.from({ length: 18 }, (_, i) => i + 1).join(' ')} 4242 0 0`);
  let drained = false;
  const drain = drainCi({ dir: lockDir, proc, pollMs: 50 }).then(() => { drained = true; });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(drained, false);
  assert.equal(ciTextEnabledAt(lockDir), null);
  const refused = await runSandboxCi(plainCheck, plainRepo(), server({ home: sandboxHome().home, lockDir }).env, { repo: 'Acme/pro' });
  assert.match(refused.notRun, /CI runs from before Miu last started are still going/);
  // A run taken up from before the stamp: withheld, whatever its class.
  const spool = path.join(fs.mkdtempSync(path.join(tmp, 'spool-')), '0.spool');
  fs.writeFileSync(`${spool}.out`, `miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-result v2 ${failedOut('boom-old')}\n`);
  fs.writeFileSync(`${spool}.err`, '');
  // Started before the drain ended: a millisecond before it, at the latest.
  const startedAt = Date.now() - 1;
  fs.rmSync(pid, { recursive: true });
  await drain;
  const at = ciTextEnabledAt(lockDir);
  assert.ok(at >= startedAt);
  const old = await adoptSandboxCi(plainCheck, { pid: 0, live: false, spool, sent: false, startedAt, lockDir });
  assert.deepEqual([old.secrets, old.withheld], ['unknown', true]);
  assert.ok(!JSON.stringify(old).includes('boom-old'));
  const ok = await runSandboxCi(plainCheck, plainRepo(), server({ home: sandboxHome({ stdout: failedOut('boom-new') }).home, lockDir }).env, { repo: 'Acme/pro' });
  assert.deepEqual([ok.secrets, ok.withheld], ['none', undefined]);
  assert.match(ok.log, /boom-new/);
  // Another release's stamp does not count.
  const { enableCiText: enable } = await import('../lib/sandboxci.mjs');
  enable(lockDir, 'f'.repeat(40));
  assert.match((await runSandboxCi(plainCheck, plainRepo(), server({ home: sandboxHome().home, lockDir }).env, { repo: 'Acme/pro' })).notRun, /still going/);
});
