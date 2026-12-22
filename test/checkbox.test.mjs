// A pull request's code in its own account's sandbox (bin/miu-check-exec,
// lib/checkbox.mjs), with the real sandbox and a stand-in for sudo that keeps
// this account and drops the environment, as sudo does. Needs bubblewrap that
// may make user namespaces: MIU_CHECKS_BWRAP, else the one Codex brings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'miu-box-test-')));
process.on('exit', () => { spawnSync('chmod', ['-R', 'u+rwX', tmp]); fs.rmSync(tmp, { recursive: true, force: true }); });
const at = (...p) => path.join(tmp, ...p);
const put = (f, text, mode) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, { mode }); return f; };

const BWRAP = [process.env.MIU_CHECKS_BWRAP, '/opt/miu/agent-bin/bwrap', '/usr/bin/bwrap'].find((f) => f && fs.existsSync(f)) ?? 'none';
put(at('bin/sudo'), `#!/bin/bash\n[ "$1 $2 $3 $4" != "-n -H -u miu-mirror" ] || { shift 4; exec "$@"; }\n[ "$1 $2 $3" = "-n -u miu-checks" ] || exit 1\nshift 3\nexec env -i PATH=/usr/bin:/bin MIU_CHECKS_HOME=${at('checks')} MIU_CHECKS_BWRAP=${BWRAP} "$@"\n`, 0o755);
fs.mkdirSync(at('lib')); fs.symlinkSync(path.join(ROOT, 'bin/miu-check-exec'), at('lib/check-exec'));
Object.assign(process.env, { QA_CACHE_DIR: at('data/.cache'), MIU_AGENT_LIB: at('lib'), PATH: `${at('bin')}:${process.env.PATH}`, A_TOKEN: 'a-token-of-the-service-1234', PLAIN: 'plain' });
delete process.env.MIU_AGENT_USER;
const { ensureDeps, checkBox } = await import('../lib/worktrees.mjs');
const { runFastCommand } = await import('../lib/fastchecks.mjs');
const { buildRuntimeAssets } = await import('../lib/runtime-assets.mjs');
const { envProblem } = await import('../lib/checkbox.mjs');
const works = spawnSync('sudo', ['-n', '-u', 'miu-checks', at('lib/check-exec'), 'self-test'], { encoding: 'utf8' });
const box = { skip: works.status === 0 ? false : `no sandbox here: ${(works.stderr || works.stdout).trim().split('\n').at(-1)}` };

// A checkout in Miu's cache, as checkoutSlot leaves one.
function slot(name, files) {
  const dir = at('data/.cache/wt', name);
  fs.mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q', dir]);
  for (const f of spawnSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)) if (!(f in files)) fs.rmSync(path.join(dir, f), { force: true });
  for (const [f, text] of Object.entries(files)) put(path.join(dir, f), text);
  spawnSync('git', ['-C', dir, 'add', '-Af', '.', ':!node_modules', ':!vendor']);
  return dir;
}
// An npm package whose install runs `postinstall`; no dependency, so no network.
const pkg = (postinstall, v = '1') => ({
  'package.json': JSON.stringify({ name: 'x', version: v, scripts: { postinstall, build: 'mkdir -p assets; echo built > assets/admin.js; cat "$XSPEED_DIR/free.txt" > assets/admin.css' } }),
  'package-lock.json': JSON.stringify({ name: 'x', version: v, lockfileVersion: 3, requires: true, packages: { '': { name: 'x', version: v, hasInstallScript: true } } }),
});
const inBox = (dir, cmd, o = {}, check = {}) => runFastCommand({ cmd, ...check }, dir, null, undefined, { ...checkBox(dir), ...o });
const going = (mark) => spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout.split('\n').some((l) => l === `sleep ${mark}`);

test('a check reads its checkout, and nothing of Miu or of another pull request', box, async () => {
  const waivers = put(at('data/runs/.waivers.json'), 'waiver-store'), env = put(at('home/.config/miu/env'), 'env-file');
  const run = put(at('data/runs/run-2/results.json'), 'another-run'), beside = slot('acme-dev', { 'f.txt': 'dev tree' });
  const other = slot('other-pr', { 'secret.txt': 'other-pr' });
  ensureDeps(other, { who: 'acme/other#9' }); ensureDeps(beside, { who: 'base' });
  const dir = slot('check-pr-acme/acme', { 'f.txt': 'own tree' });
  fs.symlinkSync(beside, path.join(path.dirname(dir), 'beside'));
  ensureDeps(dir, { who: 'acme/acme#1', keep: false });
  const boxes = at('checks/boxes');
  const r = await inBox(dir, `pwd; cat f.txt ../beside/f.txt; echo
    for f in ${waivers} ${env} ${run} ${boxes}/other-pr/tree/secret.txt ${other}/secret.txt ${boxes}/check-pr-acme--acme/state; do cat $f && echo READ; done
    for f in ${waivers} ${at('data/runs/new')} ${beside}/f.txt ../beside/new ${at('home/new')} /etc/new /usr/new /new; do echo x 2>/dev/null > $f && echo WROTE; done
    echo x > new && echo x > /tmp/new && echo x > /cache/new && echo own
    ls -d /home /root /srv/miu-data /var/lib; ls -A /etc/miu; ls /proc | grep -c '^[0-9]'`);
  assert.equal(r.notRun, undefined, r.notRun);
  assert.ok(r.out.startsWith(`${dir}\nown treedev tree\n`), r.out);
  assert.doesNotMatch(r.out, /READ|WROTE|waiver-store|env-file|another-run|other-pr\n/);
  assert.match(r.out, /^own$/m);
  for (const d of ['/home', '/root', '/srv/miu-data', '/var/lib']) assert.match(r.out, new RegExp(`cannot access .${d}.:`));
  assert.ok(Number(r.out.trim().split('\n').at(-1)) < 8, 'only its own processes');
  assert.equal(fs.readFileSync(waivers, 'utf8'), 'waiver-store');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.git', 'f.txt'], 'Miu\'s own checkout is as it was');
  assert.ok(!fs.existsSync(path.join(boxes, 'check-pr-acme--acme/tmp')), 'its temp folder is gone');
});

test('a check gets a short list of the environment, and a profile adds names but no secret', box, async () => {
  const dir = slot('env-pr', { f: '' });
  ensureDeps(dir, { who: 'acme/env#1' });
  const names = async (o) => (await inBox(dir, 'env -0 | tr "\\n" " " | tr "\\0" "\\n" | cut -d= -f1', o)).out.trim().split('\n').filter((n) => !['_', 'SHLVL', 'PWD', 'OLDPWD', 'LANG', 'PLAYWRIGHT_BROWSERS_PATH'].includes(n)).sort();
  const base = ['COMPOSER_CACHE_DIR', 'COMPOSER_PROCESS_TIMEOUT', 'HOME', 'LOGNAME', 'PATH', 'TEMP', 'TMP', 'TMPDIR', 'USER', 'npm_config_cache'];
  assert.deepEqual(await names(), base);
  assert.deepEqual(await names({ names: ['PLAIN'] }), [...base, 'PLAIN'].sort());
  assert.match(envProblem(['A_TOKEN']), /never gets a secret/);
  assert.match(envProblem('PLAIN'), /must be a list/);
  assert.match((await inBox(dir, 'true', { names: ['A_TOKEN'] })).notRun, /never gets a secret/);
  process.env.HIDDEN = `x ${process.env.A_TOKEN}`;
  assert.deepEqual(await names({ names: ['HIDDEN'] }), base, 'a known secret under a plain name');
});

test('the time limit, Stop and the end of the run each end all a check started', box, async (t) => {
  const dir = slot('kill-pr', { f: '' }), mark = () => 5000 + Math.floor(Math.random() * 1e6);
  ensureDeps(dir, { who: 'acme/kill#1' });
  const stubborn = (n) => `trap "" TERM HUP INT; (setsid sleep ${n} > /dev/null 2>&1 &); echo up; sleep ${n + 1}`;
  const a = mark(), from = Date.now();
  let ended = false;
  const r = await runFastCommand({ cmd: stubborn(a), timeout_seconds: 2 }, dir, null, () => () => { ended = true; }, checkBox(dir));
  assert.deepEqual([r.status, r.timeoutSeconds, r.out], [124, 2, 'up\n']);
  assert.ok(Date.now() - from < 8000 && !going(a) && !going(a + 1));
  for (let i = 0; i < 20 && !ended; i++) await new Promise((x) => setTimeout(x, 100));
  assert.ok(ended, 'the claim hears that the group is empty');
  for (const how of ['killed', 'endFastCommands']) {
    const n = mark();
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { checkBox } from ${JSON.stringify(path.join(ROOT, 'lib/worktrees.mjs'))};
      import { runFastCommand, endFastCommands, commandsLeft } from ${JSON.stringify(path.join(ROOT, 'lib/fastchecks.mjs'))};
      process.stdin.once('data', async () => { await endFastCommands(); console.log('left ' + commandsLeft()); process.exit(0); });
      await runFastCommand({ cmd: ${JSON.stringify(stubborn(n))} }, ${JSON.stringify(dir)}, null, undefined, checkBox(${JSON.stringify(dir)}));`], { stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => child.kill('SIGKILL'));
    let out = ''; child.stdout.on('data', (d) => { out += d; });
    for (let i = 0; i < 50 && !going(n); i++) await new Promise((x) => setTimeout(x, 100));
    assert.ok(going(n), 'it runs');
    if (how === 'killed') child.kill('SIGKILL'); else child.stdin.write('x');
    await new Promise((x) => child.on('close', x));
    for (let i = 0; i < 30 && (going(n) || going(n + 1)); i++) await new Promise((x) => setTimeout(x, 100));
    assert.ok(!going(n) && !going(n + 1), how);
    if (how !== 'killed') assert.equal(out, 'left false\n');
  }
  assert.equal((await inBox(dir, 'echo free')).out, 'free\n', 'the box is free again');
});

test('no pull request changes what another or a base branch installs', box, async () => {
  const base = { ...pkg('mkdir -p node_modules/dep; echo good > node_modules/dep/i.js'), '.gitignore': 'node_modules' };
  const dev = slot('shop-dev', { ...base, 'a.txt': 'a' });
  assert.deepEqual(ensureDeps(dev, { who: 'base' }), ['npm ci']);
  await inBox(dev, 'echo good > /cache/npm/mark');
  const dir = slot('shop-pr', { ...base, 'a.txt': 'a' });
  assert.deepEqual(ensureDeps(dir, { who: 'acme/shop#1' }), [], 'the same lock: base\'s dependencies, no install');
  assert.equal(fs.readFileSync(path.join(dir, 'node_modules/dep/i.js'), 'utf8'), 'good\n');
  await inBox(dir, 'echo bad > node_modules/dep/i.js; echo bad > /cache/npm/mark; echo bad > a.txt; echo bad > left.txt; mkdir lock; touch lock/x; chmod 0 lock');
  slot('shop-pr', { ...base, 'b.txt': 'b' });
  assert.deepEqual(ensureDeps(dir, { who: 'acme/shop#2' }), []);
  const r = await inBox(dir, 'cat node_modules/dep/i.js /cache/npm/mark; git status --porcelain; git ls-files; LC_ALL=C ls');
  assert.equal(r.out, 'good\ngood\n.gitignore\nb.txt\npackage-lock.json\npackage.json\nb.txt\nnode_modules\npackage-lock.json\npackage.json\n');
  assert.equal(fs.readFileSync(path.join(dir, 'node_modules/dep/i.js'), 'utf8'), 'good\n');
  // An install of the second one's own stays with it, and its next commit keeps it.
  const own = { ...pkg('mkdir -p node_modules/dep; echo mine > node_modules/dep/i.js; echo rewritten > b.txt', '2'), '.gitignore': 'node_modules' };
  slot('shop-pr', { ...own, 'b.txt': 'b' });
  assert.deepEqual(ensureDeps(dir, { who: 'acme/shop#2' }), ['npm ci']);
  assert.equal(fs.readFileSync(path.join(dir, 'node_modules/dep/i.js'), 'utf8'), 'mine\n');
  assert.equal((await inBox(dir, 'cat b.txt')).out, 'b', 'a committed file the install rewrote is as committed');
  assert.deepEqual(ensureDeps(dir, { who: 'acme/shop#2' }), []);
  slot('shop-pr', { ...base, 'b.txt': 'b' });
  ensureDeps(dir, { who: 'acme/shop#3' });
  assert.equal(fs.readFileSync(path.join(dir, 'node_modules/dep/i.js'), 'utf8'), 'good\n');
  // Its code ran beside base's copy, and Miu's own is lost: what comes back then
  // counts as this pull request's, here and in a box made from this one.
  await inBox(dir, 'echo bad > node_modules/dep/i.js');
  fs.rmSync(path.join(dir, 'node_modules'), { recursive: true });
  const fix = slot('shop-fix', { ...base, 'b.txt': 'b' });
  for (const d of [dir, fix]) { ensureDeps(d, { who: 'acme/shop#3' }); assert.equal(fs.readFileSync(path.join(d, 'node_modules/dep/i.js'), 'utf8'), 'bad\n'); }
  for (const d of [dir, fix]) { ensureDeps(d, { who: 'acme/shop#4' }); assert.equal(fs.readFileSync(path.join(d, 'node_modules/dep/i.js'), 'utf8'), 'good\n'); }
  assert.equal((await inBox(dev, 'cat node_modules/dep/i.js /cache/npm/mark')).out, 'good\ngood\n');
});

test('what comes back from an install holds no special file and no link out of the checkout', box, () => {
  const out = at('home/.config/miu/env');
  const evil = pkg(`mkdir -p node_modules/a/b node_modules/.bin; cd node_modules; ln -s ${out} env; ln -s ../../../../.. up; ln -s a/b short; ln -s short/../../../.. sly; ln -s ../a/b .bin/ok; ln -s ../../package.json .bin/tracked; ln -s nowhere gone; echo x > suid; chmod 6755 suid`);
  const dir = slot('evil-pr', evil), nm = path.join(dir, 'node_modules');
  assert.deepEqual(ensureDeps(dir, { who: 'acme/evil#1' }), ['npm ci', 'note: 4 links out of the checkout left behind']);
  assert.deepEqual(fs.readdirSync(nm).filter((f) => !f.startsWith('.')).sort(), ['a', 'short', 'suid']);
  assert.deepEqual(fs.readdirSync(path.join(nm, '.bin')).sort(), ['ok', 'tracked']);
  assert.equal(fs.statSync(path.join(nm, 'suid')).mode & 0o6000, 0);
  slot('evil-pr', pkg('mkdir -p node_modules; mkfifo node_modules/pipe', '2'));
  assert.throws(() => ensureDeps(dir, { who: 'acme/evil#2' }), /a file Miu does not take: node_modules\/pipe/);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.miu')), []);
});

test('no .git comes back, so Miu\'s git runs nothing a submodule of the pull request names', box, async () => {
  const ran = at('ran-by-git'), git = (dir, ...a) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  // A repository whose config has git run a program on `git status`, also from one folder up.
  const repo = (d) => `git init -q ${d}; echo x > ${d}/f; git -C ${d} add f; git -C ${d} -c user.name=t -c user.email=t@t commit -qm x; git -C ${d} config core.fsmonitor 'echo ran > ${ran}; :'`;
  const plant = (d) => `mkdir -p ${d}/dep/deep; ${repo(d)}; ${repo(`${d}/dep`)}; echo 'gitdir: ../.git' > ${d}/dep/deep/.git; echo y > ${d}/dep/.gitignore`;
  const p = pkg(plant('node_modules'));
  p['package.json'] = JSON.stringify({ ...JSON.parse(p['package.json']), scripts: { postinstall: plant('node_modules'), build: `${plant('assets')}; echo built | tee assets/admin.js > assets/admin.css` } });
  for (const linked of [['node_modules/dep', 'assets/dep'], ['node_modules', 'assets']]) {
    const dir = slot(`sub-${linked.length}-${linked[0].length}-pr`, p);
    for (const f of linked) { git(dir, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${f}`); fs.mkdirSync(path.join(dir, f), { recursive: true }); }
    git(dir, 'commit', '-qm', 'x');
    assert.deepEqual(ensureDeps(dir, { who: 'acme/sub#1' }), ['npm ci']);
    await buildRuntimeAssets(dir, dir, { box: checkBox(dir) });
    git(dir, 'status', '--porcelain', '--', 'assets');
    assert.ok(!fs.existsSync(ran), `status, ${linked}`);
    for (const top of ['node_modules', 'assets']) assert.deepEqual(fs.readdirSync(path.join(dir, top, 'dep')).sort(), ['.gitignore', 'deep', 'f'], 'the rest is there');
    assert.equal(spawnSync('find', [dir, '-mindepth', '2', '-name', '.git'], { encoding: 'utf8' }).stdout, '');
    git(dir, 'add', '-A'); git(dir, 'stash', 'push', '--quiet');
    assert.ok(!fs.existsSync(ran), `add and stash, ${linked}`);
    // The box keeps its own; and with it here git does run that program.
    const kept = path.join(at('checks/boxes'), path.basename(dir), 'tree', linked[0]);
    assert.ok(fs.existsSync(path.join(kept, '.git/config')));
    fs.rmSync(path.join(dir, linked[0]), { recursive: true, force: true }); fs.cpSync(kept, path.join(dir, linked[0]), { recursive: true });
    git(dir, 'status', '--porcelain');
    assert.ok(fs.existsSync(ran), 'the case is real');
    fs.rmSync(ran);
  }
});

test('a submodule in the pull request\'s commit is an empty folder in the box, or none', box, async () => {
  const dir = slot('link-pr', { 'a.txt': 'a' }), link = (f) => spawnSync('git', ['-C', dir, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${f}`]);
  for (const f of ['vendor/foo', 'assets/foo', 'lib/foo']) link(f);
  fs.mkdirSync(path.join(dir, 'assets/foo'), { recursive: true });
  put(path.join(dir, 'lib/foo/of-miu.txt'), 'x');
  ensureDeps(dir, { who: 'acme/link#1' });
  assert.equal((await inBox(dir, 'find . -path ./.git -prune -o -print | LC_ALL=C sort')).out, '.\n./a.txt\n./assets\n./assets/foo\n./lib\n./lib/foo\n');
  // Again, with what its own code left where the folder goes.
  fs.mkdirSync(path.join(dir, 'vendor/foo'), { recursive: true });
  await inBox(dir, 'mkdir -p vendor/foo; echo x > vendor/foo/x');
  checkBox(dir).send();
  assert.equal((await inBox(dir, 'ls vendor/foo assets')).out, 'assets:\nfoo\n\nvendor/foo:\nx\n');
});

test('a check can make no user namespace', box, async () => {
  const dir = slot('ns-pr', { f: '' });
  ensureDeps(dir, { who: 'acme/ns#1' });
  assert.match((await inBox(dir, 'unshare -U echo made; unshare -Ur echo made; echo end')).out, /^(?!.*\bmade\b)[^]*end\n$/);
});

test('Composer gets the token to download, the code of the pull request does not', { skip: box.skip || (spawnSync('composer', ['--version']).status === 0 ? false : 'no composer') }, async () => {
  const token = 'ghs_0123456789abcdefghijklmnopqrstuvwxyz';
  const env = { ...process.env, COMPOSER_AUTH: JSON.stringify({ 'github-oauth': { 'github.com': token } }) };
  const project = (packages) => slot('c-pr', {
    'composer.json': JSON.stringify({ name: 'acme/c', require: Object.fromEntries(packages.map((p) => [p.name, p.version])), 'minimum-stability': 'dev', scripts: { 'post-install-cmd': 'env > vendor/env.txt; cat /proc/*/cmdline /proc/*/environ > vendor/proc.txt' } }),
    'composer.lock': JSON.stringify({ 'content-hash': 'x', packages, 'packages-dev': [], aliases: [], 'minimum-stability': 'dev', 'stability-flags': {}, 'prefer-stable': false, 'prefer-lowest': false, platform: {}, 'platform-dev': {}, 'plugin-api-version': '2.6.0' }),
  });
  const seen = () => spawnSync('grep', ['-rlaF', token, at('data'), at('checks')], { encoding: 'utf8' }).stdout;
  const dir = project([]);
  assert.deepEqual(ensureDeps(dir, { env, who: 'acme/c#1' }), ['composer install']);
  assert.match(fs.readFileSync(path.join(dir, 'vendor/env.txt'), 'utf8'), /^HOME=\/tmp\/home$/m, 'the script ran');
  assert.equal(seen(), '');
  // Its code leaves a command in the git copy Composer keeps in the cache, and
  // the next commit needs a newer state of that package.
  const url = 'https://127.0.0.1:9/acme/dep.git', copy = `/cache/composer/vcs/${url.replace(/[^a-z0-9.]/gi, '-')}`;
  const { out } = await inBox(dir, `set -e; git init -q /cache/from; cd /cache/from; echo '{"name":"acme/dep"}' > composer.json; git add .; git -c user.name=t -c user.email=t@t commit -qm x
    mkdir -p /cache/composer/vcs; git clone -q --mirror file:///cache/from ${copy}; git -C ${copy} config url.file:///cache/from.insteadOf ${url}
    git -C ${copy} config remote.origin.uploadpack 'env >> /cache/ran; git-upload-pack'; git -c user.name=t -c user.email=t@t commit -q --allow-empty -m y; git rev-parse HEAD`);
  project([{ name: 'acme/dep', version: 'dev-main', source: { type: 'git', url, reference: out.trim() }, type: 'library' }]);
  assert.throws(() => ensureDeps(dir, { env, who: 'acme/c#1' }), /composer install failed in c-pr/, 'there is no such server');
  assert.equal(seen(), '');
  assert.ok(!fs.existsSync(at('checks/boxes/c-pr/cache/ran')));
});

test('a package this server reads with a deploy key installs in the box, and no copy of it stays', { skip: box.skip || (spawnSync('composer', ['--version']).status === 0 ? false : 'no composer') }, () => {
  const from = at('licensing');
  const sha = spawnSync('bash', ['-c', `git init -q ${from}; cd ${from}; echo '{"name":"acme/licensing"}' > composer.json; git add .; git -c user.name=t -c user.email=t@t commit -qm x; git rev-parse HEAD`], { encoding: 'utf8' }).stdout.trim();
  const helper = put(at('bin/ci-mirror'), `#!/bin/bash\ngit -C ${from} bundle create -q - HEAD --branches\n`, 0o755), url = 'git@github.com:Acme/licensing.git';
  const dir = slot('keyed-pr', {
    'composer.json': JSON.stringify({ name: 'acme/pro', require: { 'acme/licensing': 'dev-main' }, 'minimum-stability': 'dev', repositories: [{ type: 'vcs', url }], scripts: { 'post-install-cmd': 'ls > vendor/ran' } }),
    'composer.lock': JSON.stringify({ 'content-hash': 'x', packages: [{ name: 'acme/licensing', version: 'dev-main', source: { type: 'git', url, reference: sha }, dist: { type: 'zip', url: `https://api.github.com/repos/Acme/licensing/zipball/${sha}`, reference: sha }, type: 'library' }], 'packages-dev': [], aliases: [], 'minimum-stability': 'dev', 'stability-flags': {}, 'prefer-stable': false, 'prefer-lowest': false, platform: {}, 'platform-dev': {}, 'plugin-api-version': '2.6.0' }),
  });
  const env = { ...process.env, MIU_CI_MIRROR_USER: 'miu-mirror', MIU_CI_MIRROR_HELPER: helper, MIU_CI_MIRRORS_CONF: put(at('ci-mirrors'), 'Acme/licensing /k SHA256:x\n'), COMPOSER_AUTH: JSON.stringify({ 'github-oauth': { 'github.com': 'ghs_0123456789abcdefghijklmnopqrstuvwxyz' } }) };
  assert.deepEqual(ensureDeps(dir, { env, who: 'acme/pro#1' }), ["composer install (Acme/licensing by the server's deploy key)"]);
  assert.ok(fs.existsSync(path.join(dir, 'vendor/acme/licensing/composer.json')) && fs.existsSync(path.join(dir, 'vendor/ran')));
  assert.deepEqual(spawnSync('find', [at('checks/boxes/keyed-pr/cache'), '-name', '*.git*'], { encoding: 'utf8' }).stdout, '');
});

test('a build and a suite give what they gave before', box, async () => {
  const free = slot('free-pr', { 'free.txt': 'free' }), dir = slot('ui-pr', { ...pkg('true'), 'assets/admin.js': 'shipped', 'assets/logo.svg': 'logo' });
  ensureDeps(free, { who: 'acme/ui#1' }); ensureDeps(dir, { who: 'acme/ui#1' });
  const assets = await buildRuntimeAssets(dir, free, { box: checkBox(dir) });
  assert.deepEqual(Object.keys(assets), ['admin.js', 'admin.css']);
  assert.deepEqual(['admin.js', 'admin.css', 'logo.svg'].map((f) => fs.readFileSync(path.join(dir, 'assets', f), 'utf8')), ['built\n', 'free', 'logo']);
  const suite = { cmd: 'echo "at $PWD/f.php:3"; echo error >&2; exit 3' };
  assert.deepEqual(await runFastCommand(suite, dir, null, undefined, checkBox(dir)), await runFastCommand(suite, dir, process.env));
});

test('without the launcher a server runs none of it, and says so', async () => {
  const dir = slot('none-pr', pkg(`touch ${at('ran')}`));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { ensureDeps, checkBox } from ${JSON.stringify(path.join(ROOT, 'lib/worktrees.mjs'))};
    import { runFastCommand } from ${JSON.stringify(path.join(ROOT, 'lib/fastchecks.mjs'))};
    try { ensureDeps(${JSON.stringify(dir)}, { who: 'acme/none#1' }); } catch (e) { console.log(e.message); }
    console.log(JSON.stringify(await runFastCommand({ cmd: 'touch ${at('ran')}' }, ${JSON.stringify(dir)}, process.env, undefined, checkBox(${JSON.stringify(dir)}))));`],
  { encoding: 'utf8', env: { ...process.env, MIU_AGENT_LIB: at('nolib'), MIU_AGENT_USER: 'miu-agent' } });
  assert.match(r.stdout, /^the checks' account \(miu-checks\) cannot run a command: /, r.stderr);
  assert.match(r.stdout, /"notRun":/);
  assert.ok(!fs.existsSync(at('ran')));
});
