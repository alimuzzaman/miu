// bin/miu-release on a stand-in server: the first deploy turns a /srv/miu
// folder into a release and keeps its data; later deploys switch the symlink,
// never touch a running process's release, and roll back; three releases stay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELEASE = fileURLToPath(new URL('../bin/miu-release', import.meta.url));
const linux = { skip: process.platform === 'linux' ? false : 'needs /proc, GNU coreutils and flock' };
const script = (file, body) => fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
const git = (dir, ...a) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

function server() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-release-'));
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(src, 'lib'), { recursive: true });
  const commit = (version, { broken = false } = {}) => {
    fs.writeFileSync(path.join(src, 'lib/v.mjs'), `export const version = ${JSON.stringify(version)};\n`);
    fs.writeFileSync(path.join(src, 'bin/qa-dashboard'), `#!/usr/bin/env node\nimport { version${broken ? ', gone' : ''} } from '../lib/v.mjs';\nimport fs from 'node:fs';\nconsole.log(version, fs.existsSync('.'));\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(src, 'bin/miu-sandbox-ci'), `#!/usr/bin/env bash\necho worker ${version}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(src, 'package.json'), '{ "type": "module" }\n');
    git(src, 'add', '-A'); git(src, 'commit', '-qm', version);
    return git(src, 'rev-parse', 'HEAD');
  };
  if (!fs.existsSync(path.join(src, '.git'))) git(src, 'init', '-q');
  const bin = path.join(root, 'stub');
  fs.mkdirSync(bin);
  script(path.join(bin, 'systemctl'), `echo "$*" >> "${root}/systemctl.log"\n[ "$1" = show ] && echo 0\nexit 0`);
  script(path.join(bin, 'curl'), 'echo 200');
  script(path.join(bin, 'npm'), 'mkdir -p node_modules');
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const lib = path.join(root, 'lib');
  fs.mkdirSync(lib);
  fs.writeFileSync(path.join(lib, 'sandbox-user'), 'ubuntu\n');
  const sudoers = path.join(root, 'sudoers-ci');
  fs.writeFileSync(sudoers, `miu ALL=(ubuntu) NOPASSWD: ${lib}/sandbox-ci, ${lib}/versions/*/sandbox-ci\n`);
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, MIU_RELEASE_TEST: '1', MIU_APP: path.join(root, 'miu'), MIU_RELEASES: path.join(root, 'releases'),
    MIU_DATA: path.join(root, 'data'), MIU_LIB: lib, MIU_UNIT_DIR: path.join(root, 'units'), MIU_USER: 'nobody-here', MIU_REPO_URL: src, MIU_NODE_BIN: bin, MIU_SUDOERS_CI: sudoers,
  };
  const run = (...args) => spawnSync('bash', [RELEASE, ...args], { env, encoding: 'utf8' });
  return { root, src, commit, run, env, app: env.MIU_APP, lib, bin, sudoers };
}

test('first deploy: the old folder becomes a release, its data moves out, and every release sees it', linux, () => {
  const s = server();
  const old = s.commit('one');
  // Today's layout: a git checkout with the data inside it.
  git(s.root, 'clone', '-q', s.src, s.app);
  fs.mkdirSync(path.join(s.app, 'runs/run-1'), { recursive: true });
  fs.writeFileSync(path.join(s.app, 'runs/run-1/verdict.json'), '{}');
  fs.mkdirSync(path.join(s.app, '.cache/wt'), { recursive: true });
  const two = s.commit('two');
  const r = s.run('deploy', two);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.lstatSync(s.app).isSymbolicLink());
  assert.equal(path.basename(fs.readlinkSync(s.app)), two);
  assert.ok(fs.existsSync(path.join(s.root, 'releases', old, '.git')), 'the old folder is kept as a release');
  for (const name of [old, two]) assert.ok(fs.existsSync(path.join(s.root, 'releases', name, 'runs/run-1/verdict.json')), `${name} sees the runs`);
  assert.ok(fs.existsSync(path.join(s.app, 'runs/run-1/verdict.json')), '/srv/miu/runs is the same folder');
  assert.ok(fs.statSync(path.join(s.root, 'data/runs')).isDirectory() && !fs.lstatSync(path.join(s.root, 'data/runs')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(s.app, 'REVISION'), 'utf8').trim(), two);
  assert.match(fs.readFileSync(path.join(s.root, 'units/miu.service.d/20-miu-release.conf'), 'utf8'), /MIU_RUNS=.*\/data\/runs\n/);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'sandbox-ci')), `versions/${two}/sandbox-ci`);
  assert.match(spawnSync(path.join(s.lib, 'sandbox-ci'), { encoding: 'utf8' }).stdout, /worker two/);
  assert.ok(fs.existsSync(path.join(s.lib, 'versions/.per-release')), 'the sudo rule allows each release its own copy');
  assert.match(fs.readFileSync(path.join(s.root, 'systemctl.log'), 'utf8'), /stop miu\.service[\s\S]*restart miu\.service/);
  // The CI lock the worker holds: made once, readable by all, kept as it is on the next deploy.
  for (const f of ['ci.lock', 'ci.lock.gate']) assert.equal(fs.statSync(path.join(s.lib, f)).mode & 0o777, 0o644, f);
  // Back to the old folder, and forward again.
  assert.equal(s.run('rollback').status, 0);
  assert.equal(path.basename(fs.readlinkSync(s.app)), old);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'sandbox-ci')), `versions/${old}/sandbox-ci`);
  assert.equal(s.run('rollback').status, 0);
  assert.equal(path.basename(fs.readlinkSync(s.app)), two);
});

test('the first deploy leaves a modified checkout in place', linux, () => {
  const s = server();
  s.commit('one');
  git(s.root, 'clone', '-q', s.src, s.app);
  fs.writeFileSync(path.join(s.app, 'lib/v.mjs'), 'export const version = "local";\n');
  const r = s.run('deploy', s.commit('two'));
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Changed file: "lib\/v\.mjs"/);
  assert.ok(!fs.lstatSync(s.app).isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(s.root, 'systemctl.log')));
});

test('a commit that does not link never becomes current', linux, () => {
  const s = server();
  const good = s.commit('good');
  assert.equal(s.run('deploy', good).status, 0);
  const bad = s.commit('bad', { broken: true });
  const r = s.run('deploy', bad);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /missing|gone|export/i);
  assert.equal(path.basename(fs.readlinkSync(s.app)), good);
  assert.ok(!fs.existsSync(path.join(s.root, 'releases', bad)));
});

test('deploy preserves local changes in the current release and rollback can leave it', linux, () => {
  const s = server();
  const one = s.commit('one'), two = s.commit('two');
  assert.equal(s.run('deploy', one).status, 0);
  assert.equal(s.run('deploy', two).status, 0);
  const version = path.join(s.app, 'lib/v.mjs');
  const extra = path.join(s.app, 'lib/local.mjs');
  fs.writeFileSync(version, 'export const version = "local";\n');
  fs.writeFileSync(extra, 'export {};\n');
  const three = s.commit('three');
  const r = s.run('deploy', three);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Changed file: "lib\/v\.mjs"/);
  assert.match(r.stderr, /Unexpected path: "lib\/local\.mjs"/);
  assert.equal(path.basename(fs.readlinkSync(s.app)), two);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'sandbox-ci')), `versions/${two}/sandbox-ci`);
  assert.equal(fs.readFileSync(version, 'utf8'), 'export const version = "local";\n');

  const oldWorker = path.join(s.root, 'releases', one, 'bin/miu-sandbox-ci');
  fs.chmodSync(oldWorker, 0o644);
  const refused = s.run('rollback');
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /Changed executable permission: "bin\/miu-sandbox-ci"/);
  assert.equal(path.basename(fs.readlinkSync(s.app)), two);
  fs.chmodSync(oldWorker, 0o755);
  const rollback = s.run('rollback');
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(path.basename(fs.readlinkSync(s.app)), one);
});

test('deploy refuses older and divergent commits while explicit rollback still works', linux, () => {
  const s = server();
  const one = s.commit('one'), two = s.commit('two');
  assert.equal(s.run('deploy', one).status, 0);
  assert.equal(s.run('deploy', two).status, 0);
  const fork = git(s.src, 'commit-tree', `${one}^{tree}`, '-p', one, '-m', 'fork');
  git(s.src, 'update-ref', 'refs/heads/divergent', fork);
  for (const ref of [one, 'divergent']) {
    const r = s.run('deploy', ref);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /does not descend from the current release/);
    assert.equal(path.basename(fs.readlinkSync(s.app)), two);
  }
  assert.equal(s.run('rollback').status, 0);
  assert.equal(path.basename(fs.readlinkSync(s.app)), one);
});

test('a cached candidate with a replaced file is refused before handoff', linux, () => {
  const s = server();
  const one = s.commit('one');
  assert.equal(s.run('deploy', one).status, 0);
  fs.copyFileSync(RELEASE, path.join(s.src, 'bin/miu-release'));
  fs.copyFileSync(RELEASE, path.join(s.lib, 'miu-release'));
  fs.writeFileSync(path.join(s.src, 'lib/qacert.mjs'), 'export {};\n');
  const two = s.commit('two');
  s.env.MIU_CERTUTIL = path.join(s.bin, 'certutil');
  const first = s.run('deploy', two);
  assert.equal(first.status, 1, first.stderr);
  assert.match(first.stderr, /apt-get install libnss3-tools/);
  const changed = path.join(s.root, 'releases', two, 'bin/miu-release');
  fs.rmSync(changed);
  fs.symlinkSync('../../missing', changed);
  script(s.env.MIU_CERTUTIL, 'exit 0');
  const r = s.run('deploy', two);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Changed file type: "bin\/miu-release"/);
  assert.doesNotMatch(r.stderr, /goes on with the deploy/);
  assert.equal(path.basename(fs.readlinkSync(s.app)), one);
});

test('a release whose capture browser needs certutil does not go live without it', linux, () => {
  const s = server();
  const one = s.commit('one');
  assert.equal(s.run('deploy', one).status, 0);
  fs.writeFileSync(path.join(s.src, 'lib/qacert.mjs'), 'export {};\n');
  const two = s.commit('two');
  s.env.MIU_CERTUTIL = path.join(s.bin, 'certutil');
  const r = s.run('deploy', two);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /apt-get install libnss3-tools/);
  assert.equal(path.basename(fs.readlinkSync(s.app)), one, 'nothing was switched');
  script(s.env.MIU_CERTUTIL, 'exit 0');
  assert.equal(s.run('deploy', two).status, 0);
  assert.equal(path.basename(fs.readlinkSync(s.app)), two);
});

test('a release that runs checks as miu-checks does not go live before that works', linux, () => {
  const s = server();
  const one = s.commit('one');
  assert.equal(s.run('deploy', one).status, 0);
  script(path.join(s.src, 'bin/miu-check-exec'), '[ "$1" = self-test ] && [ ! -e "$(dirname "$0")/broken" ] || { echo "no sandbox" >&2; exit 1; }');
  script(path.join(s.bin, 'sudo'), '[ "$1 $2 $3" = "-n -u miu-checks" ] && shift 3 && exec "$@"');
  const two = s.commit('two');
  const refused = (why) => {
    const r = s.run('deploy', two);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, why);
    assert.match(r.stderr, new RegExp(`nothing was switched\\..*releases/${two}/bin/miu-checks-setup`));
    assert.equal(path.basename(fs.readlinkSync(s.app)), one);
  };
  refused(/check-exec is missing or not this release's/);
  const exec = path.join(s.lib, 'check-exec');
  fs.copyFileSync(path.join(s.src, 'bin/miu-check-exec'), exec);
  fs.writeFileSync(path.join(s.lib, 'broken'), '');
  refused(/no sandbox/);
  fs.rmSync(path.join(s.lib, 'broken'));
  assert.equal(s.run('deploy', two).status, 0);
  assert.equal(path.basename(fs.readlinkSync(s.app)), two);
});

test('three releases stay, and so does one a process still runs from', linux, async () => {
  const s = server();
  const shas = [];
  for (const v of ['a', 'b']) { shas.push(s.commit(v)); assert.equal(s.run('deploy', shas.at(-1)).status, 0); }
  // A run started on b keeps going from b's folder.
  const p = spawn('sleep', ['60'], { cwd: path.join(s.root, 'releases', shas[1]), stdio: 'ignore' });
  for (const v of ['c', 'd', 'e']) { shas.push(s.commit(v)); assert.equal(s.run('deploy', shas.at(-1)).status, 0); }
  const left = fs.readdirSync(path.join(s.root, 'releases')).filter((n) => /^[0-9a-f]{40}$/.test(n));
  assert.deepEqual(left.sort(), [shas[1], shas[2], shas[3], shas[4]].sort(), 'c, d, e and the one in use');
  p.kill();
  await new Promise((r) => p.on('exit', r));
  shas.push(s.commit('f'));
  assert.equal(s.run('deploy', shas.at(-1)).status, 0);
  const now = fs.readdirSync(path.join(s.root, 'releases')).filter((n) => /^[0-9a-f]{40}$/.test(n));
  assert.deepEqual(now.sort(), shas.slice(3).sort());
  assert.deepEqual(fs.readdirSync(path.join(s.lib, 'versions')).filter((n) => !n.startsWith('.')).sort(), shas.slice(3).sort(), 'worker versions follow the releases');
});

test('a sudo rule that names only the shared worker: no per-release copies are used', linux, () => {
  const s = server();
  fs.writeFileSync(s.sudoers, `miu ALL=(ubuntu) NOPASSWD: ${s.lib}/sandbox-ci\n`);
  const r = s.run('deploy', s.commit('one'));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(s.lib, 'versions/.per-release')));
  assert.match(r.stderr, /names only/);
});

test('the first move failing half way: /srv/miu points at the old folder again and the service starts', linux, () => {
  const s = server();
  s.commit('one');
  git(s.root, 'clone', '-q', s.src, s.app);
  fs.mkdirSync(path.join(s.app, 'runs'));
  const two = s.commit('two');
  // The switch of /srv/miu itself fails.
  script(path.join(s.bin, 'mv'), `case "$*" in *"/.miu.new."*) exit 1 ;; esac\nexec /bin/mv "$@"`);
  const r = s.run('deploy', two);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /half way/);
  assert.ok(fs.lstatSync(s.app).isSymbolicLink(), 'not left missing');
  assert.ok(fs.existsSync(path.join(s.app, '.git')), 'the old folder, as a release');
  assert.ok(fs.existsSync(path.join(s.app, 'runs')));
  assert.match(fs.readFileSync(path.join(s.root, 'systemctl.log'), 'utf8'), /stop miu\.service[\s\S]*start miu\.service/);
});

test('a release that changes miu-release installs its copy, which does the rest of the deploy under the same lock', linux, () => {
  const s = server();
  // Not the script that started the deploy: it says it ran, and whether the lock is still held.
  fs.writeFileSync(path.join(s.src, 'bin/miu-release'), `#!/usr/bin/env bash\necho "handed: $* $MIU_RELEASE_HANDOFF $(flock -n "$MIU_RELEASES/.lock" true && echo free || echo held)" > "${s.root}/handed"\n`, { mode: 0o755 });
  const one = s.commit('one');
  const r = s.run('deploy', one, '--no-restart');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(s.lib, 'miu-release'), 'utf8'), fs.readFileSync(path.join(s.src, 'bin/miu-release'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(s.root, 'handed'), 'utf8'), `handed: deploy ${one} --no-restart 1 held\n`);
  assert.ok(!fs.existsSync(s.app), 'the copy it handed on to does the switch, not this script');
});

test('a deploy handed on to a changed real copy finishes the deploy', linux, () => {
  const s = server();
  fs.copyFileSync(RELEASE, path.join(s.lib, 'miu-release'));
  fs.writeFileSync(path.join(s.src, 'bin/miu-release'), `${fs.readFileSync(RELEASE, 'utf8')}# changed\n`, { mode: 0o755 });
  const one = s.commit('one');
  const r = s.run('deploy', one);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /goes on with the deploy/);
  assert.match(fs.readFileSync(path.join(s.lib, 'miu-release'), 'utf8'), /# changed\n$/);
  assert.equal(path.basename(fs.readlinkSync(s.app)), one);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'sandbox-ci')), `versions/${one}/sandbox-ci`);
});

test('MIU_RELEASE_HANDOFF without the lock it came with still waits for the lock', linux, async () => {
  const s = server();
  const one = s.commit('one');
  fs.mkdirSync(path.join(s.root, 'releases'), { recursive: true });
  const lockFile = path.join(s.root, 'releases/.lock');
  fs.writeFileSync(lockFile, '');
  const holder = spawn('flock', [lockFile, 'sleep', '3'], { stdio: 'ignore' });
  await new Promise((res) => setTimeout(res, 300));
  const t0 = Date.now();
  const r = await new Promise((res) => {
    const c = spawn('bash', [RELEASE, 'deploy', one], { env: { ...s.env, MIU_RELEASE_HANDOFF: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; c.stderr.on('data', (d) => { err += d; });
    c.on('close', (status) => res({ status, err }));
  });
  holder.kill();
  assert.equal(r.status, 0, r.err);
  assert.ok(Date.now() - t0 >= 2000, 'it waited for the deploy that held the lock');
});

test('a release with the same miu-release deploys without handing on', linux, () => {
  const s = server();
  fs.copyFileSync(RELEASE, path.join(s.src, 'bin/miu-release'));
  fs.copyFileSync(RELEASE, path.join(s.lib, 'miu-release'));
  const one = s.commit('one');
  const r = s.run('deploy', one);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /goes on with the deploy/);
  assert.equal(path.basename(fs.readlinkSync(s.app)), one);
});

test('the CI network helper goes in with the worker, behind a unit that holds it after a reboot', linux, () => {
  const s = server();
  fs.writeFileSync(path.join(s.src, 'bin/miu-ci-net'), '#!/usr/bin/env bash\necho net "$@"\n', { mode: 0o755 });
  const one = s.commit('one');
  const r = s.run('deploy', one);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'ci-net')), `versions/${one}/ci-net`);
  assert.match(spawnSync(path.join(s.lib, 'ci-net'), ['up'], { encoding: 'utf8' }).stdout, /^net up/);
  const unit = fs.readFileSync(path.join(s.root, 'units/miu-ci-net.service'), 'utf8');
  assert.match(unit, new RegExp(`^ExecStart=${s.lib}/ci-net up$`, 'm'));
  assert.match(unit, new RegExp(`^ExecReload=${s.lib}/ci-net up$`, 'm'), 'a deploy reloads it, so the rules are never taken down');
  assert.match(unit, /^PartOf=docker\.service$/m);
  assert.match(unit, new RegExp(`^ExecStop=${s.lib}/ci-net unstamp$`, 'm'), 'Docker stopping takes the stamp, never the rules a running job is held by');
  assert.match(unit, /^WantedBy=multi-user\.target docker\.service$/m);
  const log = fs.readFileSync(path.join(s.root, 'systemctl.log'), 'utf8');
  assert.match(log, /enable -q miu-ci-net\.service/);
  assert.match(log, /reload-or-restart miu-ci-net\.service/);
  assert.doesNotMatch(log, /(?:^|\n)(?:stop|restart) miu-ci-net\.service/);
  assert.match(r.stderr, /CI network: up/);
});

test('the run reader goes in with the worker, behind $LIB/run-read', linux, () => {
  const s = server();
  fs.writeFileSync(path.join(s.src, 'bin/miu-run-read'), '#!/usr/bin/env bash\necho reader "$@"\n', { mode: 0o755 });
  const one = s.commit('one');
  const r = s.run('deploy', one);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'run-read')), `versions/${one}/run-read`);
  assert.match(spawnSync(path.join(s.lib, 'run-read'), ['ls', 'x'], { encoding: 'utf8' }).stdout, /^reader ls x/);
});

test('the PR-stack helper: a release that has none of its own uses the stack provider\'s, and a rollback the old release\'s', linux, () => {
  const s = server();
  fs.writeFileSync(path.join(s.src, 'bin/miu-pr-stack'), '#!/usr/bin/env bash\necho old-helper\n', { mode: 0o755 });
  const one = s.commit('one');
  assert.equal(s.run('deploy', one).status, 0);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'pr-stack')), `versions/${one}/pr-stack`);
  // The provider's installer puts its worker in and names it.
  fs.mkdirSync(path.join(s.lib, 'providers/acme'), { recursive: true });
  script(path.join(s.lib, 'providers/acme/pr-stack'), 'echo provider-helper');
  fs.symlinkSync('providers/acme/pr-stack', path.join(s.lib, 'pr-stack.provider'));
  // A release with providers uses the provider's, even if it still carries a helper of its own.
  fs.writeFileSync(path.join(s.src, 'lib/providers.mjs'), 'export const providers = true;\n');
  const two = s.commit('two');
  let r = s.run('deploy', two);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'pr-stack')), 'providers/acme/pr-stack');
  assert.match(spawnSync(path.join(s.lib, 'pr-stack'), { encoding: 'utf8' }).stdout, /provider-helper/);
  r = s.run('rollback');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'pr-stack')), `versions/${one}/pr-stack`, 'the old release runs its own helper again');
  r = s.run('deploy', two);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readlinkSync(path.join(s.lib, 'pr-stack')), 'providers/acme/pr-stack', 'and forward again, the provider\'s');
});

test('a server error rolls back to a protected dashboard', linux, (t) => {
  const s = server();
  t.after(() => fs.rmSync(s.root, { recursive: true, force: true }));
  script(path.join(s.bin, 'sleep'), 'exit 0');
  const first = s.commit('healthy');
  script(path.join(s.bin, 'curl'), 'echo 401');
  const good = s.run('deploy', first);
  assert.equal(good.status, 0, good.stderr);
  const bad = s.commit('bad dashboard');
  script(path.join(s.bin, 'curl'), `if [[ $(basename "$(readlink "${s.app}")") == ${bad} ]]; then echo 500; else echo 401; fi`);
  const failed = s.run('deploy', bad);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /switching back/);
  assert.equal(path.basename(fs.readlinkSync(s.app)), first);
});
