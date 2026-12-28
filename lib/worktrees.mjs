// Code for a run comes from git, not from a fresh clone and build.
//
// Layout, all inside .cache in Miu's folder and never in the user's own checkouts:
//   .cache/repos/<name>.git     one bare clone per repo, fetched before each run
//   .cache/wt/<name>-pr         worktree with the pull request's head
//   .cache/wt/<name>-dev        worktree with the base branch
//
// The worktrees are fixed slots and are reused: a run moves them to a commit
// with checkout + reset --hard + clean, so they never pile up. vendor/ and
// node_modules/ survive the clean and are reinstalled only when composer.lock
// or package-lock.json changes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LANE, laneCache } from './lane.mjs';
import { boxed, boxFor } from './checkbox.mjs';
import { deployKeyRepos, lockKeyedRepos, lockWithoutDists, MIRRORS_FILE, MAX_BUNDLE } from './sandboxci.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// By its real folder: a release links .cache, and a path through the link
// would differ from the working folder a process sees.
const realOr = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
export const CACHE = laneCache(process.env.QA_CACHE_DIR ?? realOr(path.join(ROOT, '.cache')));
const git = (args, opts = {}) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts }).trim();

const remoteUrl = (repo) => `https://github.com/${repo}.git`;
// authEnv comes from github.mjs gitAuthEnv(): the token travels in GIT_CONFIG_*
// environment variables, never in a URL or argument a process list shows.
const withAuth = (authEnv) => (authEnv ? { env: { ...process.env, ...authEnv } } : {});

// Parallel runs share one bare clone per repo. git locks a ref or the
// worktree list for a moment and fails the other run instead of waiting, so
// fetches and worktree changes take turns. A lock older than ten minutes is
// from a run that died, and is broken.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function withRepoLock(bare, fn) {
  const lock = `${bare}.miu-lock`;
  const t0 = Date.now();
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10 * 60 * 1000) { fs.rmSync(lock, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() - t0 > 15 * 60 * 1000) throw new Error(`waited 15 minutes for another run's git work in ${path.basename(bare)}`);
      pause(250);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

// One bare clone per repo; created once, fetched every run.
export function ensureRepo(repo, authEnv, fallbackEnv) {
  const name = repo.split('/')[1];
  const bare = path.join(CACHE, 'repos', `${name}.git`);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  return withRepoLock(bare, () => {
    if (!fs.existsSync(path.join(bare, 'HEAD'))) {
      // The App may not be installed on this repo: then the person's token.
      try { git(['clone', '--bare', '--quiet', remoteUrl(repo), bare], withAuth(authEnv)); }
      catch (e) { if (!fallbackEnv) throw e; fs.rmSync(bare, { recursive: true, force: true }); git(['clone', '--bare', '--quiet', remoteUrl(repo), bare], withAuth(fallbackEnv)); }
    }
    git(['-C', bare, 'worktree', 'prune']);
    return bare;
  });
}

// Fetch a ref (a branch name, or refs/pull/N/head) and return its commit.
export function fetchRef(repo, ref, authEnv, fallbackEnv) {
  const bare = ensureRepo(repo, authEnv, fallbackEnv);
  const local = ref.startsWith('refs/pull/') ? `refs/qa/pr-${ref.split('/')[2]}` : `refs/qa/${ref}`;
  const args = ['-C', bare, 'fetch', '--quiet', '--force', remoteUrl(repo), `+${ref}:${local}`];
  return withRepoLock(bare, () => {
    try { git(args, withAuth(authEnv)); } catch (e) { if (!fallbackEnv) throw e; git(args, withAuth(fallbackEnv)); }
    return git(['-C', bare, 'rev-parse', local]);
  });
}

export const redact = (t) => String(t).replace(/\b(?![0-9a-f]{40}\b)[A-Za-z0-9_-]{30,}/g, '[secret removed]');

const hashFile = (f) => (fs.existsSync(f) ? crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex') : 'none');

// Move a worktree slot to a commit, creating the slot on first use.
export function checkoutSlot(repo, slot, sha) {
  const name = repo.split('/')[1];
  return checkoutAt(repo, path.join(CACHE, 'wt', `${name}-${slot}`), sha);
}

// A fast check's checkout: a folder per repo and side
// (wt/check-pr-<repo>, wt/check-dev-<repo>) holding the checkout and a link
// per sibling repo (siblings: { name: dir }, from checkSiblings), so a build
// that reads a sibling at ../<name> (Pro's tsconfig: ../xspeed/src) reads that
// side's tree. No two repos or sides share a folder, so a checkout and a link
// never share a path; runs take turns (lib/claims.mjs).
export function checkoutRuntimeSlot(repo, side, sha, siblings = {}) {
  return checkoutSideSlot('runtime', repo, side, sha, siblings);
}

export function checkoutCheckSlot(repo, side, sha, siblings = {}) {
  return checkoutSideSlot('check', repo, side, sha, siblings);
}

function checkoutSideSlot(kind, repo, side, sha, siblings) {
  if (side !== 'pr' && side !== 'dev') throw new Error(`a check side is pr or dev, not ${side}`);
  const name = repo.split('/')[1];
  const parent = path.join(CACHE, 'wt', `${kind}-${side}-${name}`);
  const own = path.join(parent, name);
  // Never a link: git would reset and clean whatever tree it points at.
  try { if (fs.lstatSync(own).isSymbolicLink()) throw new Error(`${own} is a link, not a checkout`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const dir = checkoutAt(repo, own, sha);
  const want = new Map(Object.entries(siblings).filter(([n]) => n !== name && /^[A-Za-z0-9_.-]+$/.test(n) && n !== '.' && n !== '..'));
  for (const f of fs.readdirSync(parent)) {
    if (!want.has(f) && fs.lstatSync(path.join(parent, f)).isSymbolicLink()) fs.rmSync(path.join(parent, f));
  }
  for (const [n, to] of want) {
    const link = path.join(parent, n), target = path.resolve(to);
    let now = null;
    try {
      if (!fs.lstatSync(link).isSymbolicLink()) throw new Error(`${link} is not a link; it would not be replaced`);
      now = fs.readlinkSync(link);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (now === target) continue;
    const tmp = `${link}.tmp-${process.pid}`;
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(target, tmp);
    fs.renameSync(tmp, link);
  }
  return dir;
}

// XSPEED_DIR for a fast check in dir: the side's ../xspeed link when the
// check folder has one, else Free's checkout of the same side (srcs as for
// checkSiblings), never the other side's.
export function freeDirFor(dir, srcs) {
  const link = path.join(path.dirname(dir), 'xspeed');
  if (fs.existsSync(link)) return link;
  const dev = /^(check|runtime)-dev-/.test(path.basename(path.dirname(dir)));
  return (dev ? srcs['free-dev'] : srcs['free-pr'] ?? srcs['free-dev']) ?? '';
}

// The trees a side's check sees as siblings, by repository name: on the PR
// side each other repo's PR checkout when the run pairs one, else its dev; on
// the dev side its dev. srcs: qa-run's checkouts by label (free-pr, pro-dev,
// ...); repos: { role: 'owner/name' }.
export function checkSiblings(srcs, side, repos, self) {
  const out = {};
  for (const [role, repo] of Object.entries(repos)) {
    if (!repo || repo === self) continue;
    const dir = side === 'pr' ? (srcs[`${role}-pr`] ?? srcs[`${role}-dev`]) : srcs[`${role}-dev`];
    if (dir) out[repo.split('/')[1]] = dir;
  }
  return out;
}

function checkoutAt(repo, dir, sha) {
  const name = repo.split('/')[1];
  const bare = path.join(CACHE, 'repos', `${name}.git`);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    withRepoLock(bare, () => git(['-C', bare, 'worktree', 'add', '--detach', '--force', dir, sha]));
  } else {
    git(['-C', dir, 'checkout', '--detach', '--force', '--quiet', sha]);
  }
  git(['-C', dir, 'reset', '--hard', '--quiet', sha]);
  // Untracked leftovers go; installed dependencies stay.
  git(['-C', dir, 'clean', '-ffdxq', '-e', 'vendor', '-e', 'node_modules']);
  return dir;
}

// A private Composer package that the App cannot read, but this server reads
// with its deploy key (/etc/miu/ci-mirrors), as CI does: bin/miu-ci-mirror's
// bundle (it runs as its own account; Miu never sees the key) becomes a bare
// copy in a temp folder, git reads it for the package's GitHub URLs (config in
// the environment), and Composer reads a copy of composer.json and of
// composer.lock without the package's dist (Composer does not try the source
// after a 404 dist). The worktree's own files are not changed, and no key or
// token goes into the build. Composer's git cache for the run lives in the
// temp folder too, so no copy outlives it. A listed package the helper cannot
// get fails the build: no token reads it either. null when the lock needs no
// deploy key, else { env, config, repos, notes, dir, done }; throws with the reason
// it cannot. The folder's prefix is one the dashboard sweeps at start
// (sweepMirrorCopies), for a run stopped before its finally.
const DEPS_TMP = 'miu-ci-mirror-deps-';
// Git config pairs added after those the environment carries already.
const withGitConfig = (base, pairs) => {
  const n0 = /^\d+$/.test(String(base.GIT_CONFIG_COUNT ?? '')) ? Number(base.GIT_CONFIG_COUNT) : 0;
  const out = { GIT_CONFIG_COUNT: String(n0 + pairs.length) };
  pairs.forEach(([k, v], i) => { out[`GIT_CONFIG_KEY_${n0 + i}`] = k; out[`GIT_CONFIG_VALUE_${n0 + i}`] = v; });
  return out;
};
const deployKeyCopies = (dir, env) => {
  const lockFile = path.join(dir, 'composer.lock');
  if (!fs.existsSync(lockFile)) return null;
  const text = fs.readFileSync(lockFile, 'utf8');
  const keyed = lockKeyedRepos(text, deployKeyRepos(env.MIU_CI_MIRRORS_CONF ?? MIRRORS_FILE));
  if (!keyed.length) return null;
  const repos = keyed.map((k) => k.repo);
  const user = env.MIU_CI_MIRROR_USER, helper = env.MIU_CI_MIRROR_HELPER;
  if (!user || !helper) throw new Error(`this server reads ${repos.join(', ')} with a deploy key, but has no ci-mirror account; run install.sh again`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), DEPS_TMP));
  const done = () => fs.rmSync(tmp, { recursive: true, force: true });
  try {
    const config = [], notes = [];
    for (const [i, { repo, names, urls }] of keyed.entries()) {
      const got = spawnSync('sudo', ['-n', '-H', '-u', user, helper, repo], { env, maxBuffer: MAX_BUNDLE, timeout: 10 * 60 * 1000 });
      const err = String(got.stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
      notes.push(...err.filter((l) => l.startsWith('ci-mirror: note: ')).map((l) => redact(l.slice(17))));
      if (got.status !== 0) throw new Error(err.at(-1) || `could not get ${repo} with the server's deploy key`);
      const bundle = path.join(tmp, 'r.bundle'), copy = path.join(tmp, `${i}.git`);
      fs.writeFileSync(bundle, got.stdout);
      try {
        git(['-c', 'core.hooksPath=/dev/null', 'clone', '--quiet', '--bare', bundle, copy], { stdio: 'pipe' });
        git(['-C', copy, 'remote', 'remove', 'origin'], { stdio: 'pipe' });
      } catch { throw new Error(`the server's copy of ${repo} is not a git bundle`); }
      fs.rmSync(bundle);
      const forms = [...new Set([repo, ...names])].flatMap((n) => [`git@github.com:${n}.git`, `ssh://git@github.com/${n}.git`, `https://github.com/${n}.git`]);
      for (const u of new Set([...urls, ...forms])) config.push([`url.${copy}.insteadOf`, u]);
    }
    fs.copyFileSync(path.join(dir, 'composer.json'), path.join(tmp, 'composer.json'));
    fs.writeFileSync(path.join(tmp, 'composer.lock'), lockWithoutDists(text, repos) ?? text);
    return { env: { COMPOSER: path.join(tmp, 'composer.json'), COMPOSER_CACHE_VCS_DIR: path.join(tmp, 'vcs') }, config, repos, notes, dir: tmp, done };
  } catch (e) { done(); throw e; }
};

// A fast check's environment: its own empty temp folder, mode 700 and outside
// the run folder (which the agent account may write), removed by done() when
// the check ends. Test bootstraps build fixed paths under the system temp dir
// (Pro's sys_get_temp_dir()/xspeed-pro-tests), which another account's
// leftover folder there would break, and which runs would share.
// Composer stops a script after 300 s by default, less than a full test suite
// takes (xspeed's PHPUnit); the check's own 20-minute limit (bin/qa-run) holds.
export function checkEnv(base) {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-check-'));
  return { env: { ...base, TMPDIR: t, TMP: t, TEMP: t, COMPOSER_PROCESS_TIMEOUT: '0' }, done: () => fs.rmSync(t, { recursive: true, force: true }) };
}

// A checkout's name for its stamp and its box. A check side's is named by its
// folder too (check-pr-xspeed-pro--xspeed-pro).
const slotKey = (dir) => {
  const wt = path.relative(path.join(CACHE, 'wt'), dir);
  return !wt.startsWith('..') && !path.isAbsolute(wt) ? wt.split(path.sep).join('--') : path.basename(dir);
};
// The box a checkout's code runs in (lib/checkbox.mjs), one per lane; null
// where checks run as Miu's account.
const boxName = (dir) => `${LANE ? `lane${LANE}.` : ''}${slotKey(dir)}`;
export const checkBox = (dir) => (boxed() ? boxFor(dir, boxName) : null);

// The line that names the cause (Composer ends with its usage text).
// Composer can echo COMPOSER_AUTH back in an error: no token-like string
// leaves here (this message reaches logs and reports). Commit shas stay.
const failed = (cmd, r, dir) => {
  const lines = `${r.stdout || ''}\n${r.stderr || ''}`.split('\n').map((l) => l.trim()).filter(Boolean);
  const cause = lines.filter((l) => /could not|failed to|error|not found|denied|\b40[134]\b|unable to|requires/i.test(l) && !/^install \[|^\[--/.test(l)).slice(0, 2).join(' ') || lines.slice(-3).join(' ');
  const err = new Error(`${cmd.split(' ').slice(0, 2).join(' ')} failed in ${path.basename(dir)}: ${redact(cause).slice(0, 300)}`);
  // The whole output, for the run's own folder: the one line above can be
  // Composer's usage text with the real message hidden above it.
  err.output = redact(`${r.stdout || ''}\n${r.stderr || ''}`).slice(-20000);
  return err;
};

const COMPOSER = 'composer install --no-interaction --no-progress --prefer-dist';
const NPM = 'npm ci --no-audit --no-fund --loglevel=error';
const keyedNotes = (keyed) => [keyed ? `composer install (${keyed.repos.join(', ')} by the server's deploy key)` : 'composer install', ...(keyed?.notes ?? []).map((n) => `note: ${n}`)];
const keyedCopies = (dir, env) => {
  try { return deployKeyCopies(dir, env); } catch (e) { throw new Error(`composer install failed in ${path.basename(dir)}: ${redact(e.message).slice(0, 300)}`); }
};

// ensureDeps where a pull request's code has an account of its own. The
// install runs in the checkout's box, and Miu's checkout gets vendor/ and
// node_modules/ from there (keep: false leaves them in the box).
//
// A box is one pull request's (who), or base code's ('base'); it is emptied
// for another. Its dependencies and download cache then start as those of a
// box of the same pull request or of base code, never of another pull request.
// from: whose install made them. Base's, as long as only its copy was made: then
// Miu's checkout, which nobody else writes, has the right ones for the next
// pull request with the same lock files too.
function boxedDeps(dir, box, stamp, before, now, { env, fallbackEnv, who, keep }) {
  if (!who || /\s/.test(who)) throw new Error('whose code this is must be known before its dependencies are installed');
  const did = [], parse = (text) => { const [by, composer, npm, from] = text.split(' '); return { by, composer, npm, from }; };
  let has = parse(box.state()), fresh = has.by !== who;
  const mark = (now) => { has = { by: who, ...now }; box.mark([has.by, has.composer, has.npm, has.from].join(' ')); };
  if (fresh) {
    const repo = path.relative(path.join(CACHE, 'wt'), path.dirname(dir)) === '' ? path.basename(dir).replace(/-(pr|dev|fix|fixbase)$/, '') : path.basename(dir);
    const seeds = [`runtime-pr-${repo}/${repo}`, `${repo}-pr`, `runtime-dev-${repo}/${repo}`, `${repo}-dev`, `${repo}-fixbase`]
      .map((w) => path.join(CACHE, 'wt', w)).filter((d) => d !== dir && fs.existsSync(d))
      .map((d) => ({ name: boxName(d), ...parse(boxFor(d, boxName).state()) })).filter((s) => s.by === who || s.by === 'base');
    const same = (s) => (s.composer === now.composer) + (s.npm === now.npm);
    const seed = seeds.sort((a, b) => same(b) - same(a))[0];
    box.reset(seed?.name);
    mark({ composer: seed?.composer ?? '-', npm: seed?.npm ?? '-', from: seed?.by === 'base' ? 'base' : who });
  }
  box.send();
  const run = (cmd, o, name = cmd) => { const r = box.run(cmd, o); if (r.status !== 0) throw failed(name, r, dir); };
  const needs = { composer: fs.existsSync(path.join(dir, 'composer.json')) && has.composer !== now.composer, npm: fs.existsSync(path.join(dir, 'package.json')) && has.npm !== now.npm };
  if (needs.composer || needs.npm) { fresh = true; mark({ composer: '-', npm: '-', from: who }); }
  if (needs.composer) {
    const keyed = keyedCopies(dir, env);
    try {
      const o = keyed ? { env: { ...keyed.env, ...withGitConfig({}, keyed.config) }, links: [['/cache/keyed', keyed.dir]] } : {};
      if (keyed) box.put(keyed.dir, 'keyed');
      // The token only downloads, into the box's cache: nothing of the pull
      // request's runs beside it, nor a git repository it could have left
      // there with a command in its config. The install itself has no token.
      const vcs = keyed ? '' : ' COMPOSER_CACHE_VCS_DIR=/tmp/vcs', kept = keyed ? '' : ' && rm -rf /cache/composer/vcs && if [ -d /tmp/vcs ]; then cp -a /tmp/vcs /cache/composer/vcs; fi';
      const fetch = (token) => run(`read -r COMPOSER_AUTH; export COMPOSER_AUTH COMPOSER_VENDOR_DIR=/tmp/vendor${vcs}; ${COMPOSER} --download-only --no-plugins --no-scripts${kept}`, { ...o, line: token }, COMPOSER);
      const tokens = [env.COMPOSER_AUTH, fallbackEnv?.COMPOSER_AUTH].filter(Boolean);
      for (const [i, token] of tokens.entries()) {
        try { fetch(token); break; }
        catch (e) { if (i === tokens.length - 1 || !/github|40[34]|could not be downloaded/i.test(e.message)) throw e; }
      }
      run(keyed ? `${COMPOSER}; s=$?; rm -rf /cache/keyed; exit $s` : COMPOSER, o);
    } finally { keyed?.done(); }
    did.push(...keyedNotes(keyed));
  }
  if (needs.npm) { run(NPM); did.push('npm ci'); }
  if (needs.composer || needs.npm) {
    box.send(); // the committed files an install rewrote, as the commit has them
    mark({ ...now, from: who });
  }
  const kept = ['vendor', 'node_modules'].filter((d) => fs.existsSync(path.join(dir, d)));
  if (!keep) for (const d of kept) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
  else if (did.length || before.from !== has.from || before.composer !== now.composer || before.npm !== now.npm || !kept.length) {
    if (!fresh) mark({ ...now, from: who }); // its own code ran beside them since
    fs.rmSync(stamp, { force: true }); // a take cut short is done again
    const out = box.take(['vendor', 'node_modules']);
    if (out) did.push(`note: ${out} link${out === 1 ? '' : 's'} out of the checkout left behind`);
  }
  fs.writeFileSync(stamp, JSON.stringify({ ...now, from: has.from }));
  return did;
}

// Install dependencies only when their lock files changed since last time.
// Returns what it did, for the run log. who: whose code it is, 'base' for a
// base branch, else the pull request (boxedDeps).
export function ensureDeps(dir, { build = false, env = process.env, fallbackEnv = null, who = null, keep = true } = {}) {
  // The stamp lives outside the worktree, so git status there stays clean.
  const stamp = path.join(CACHE, 'deps', `${slotKey(dir)}.json`);
  fs.mkdirSync(path.dirname(stamp), { recursive: true });
  const before = fs.existsSync(stamp) ? JSON.parse(fs.readFileSync(stamp, 'utf8')) : {};
  const now = { composer: hashFile(path.join(dir, 'composer.lock')), npm: hashFile(path.join(dir, 'package-lock.json')) };
  const box = checkBox(dir);
  if (box) return boxedDeps(dir, box, stamp, before, now, { env, fallbackEnv, who, keep });
  const did = [];
  // The node that runs the harness goes first on PATH: a login shell can pick
  // a different node whose npm fails without a word.
  const runEnv = { ...env, PATH: `${path.dirname(process.execPath)}:${env.PATH ?? ''}` };
  const runWith = (cmd, extra) => {
    const r = spawnSync('bash', ['-c', cmd], { cwd: dir, encoding: 'utf8', env: { ...runEnv, ...extra }, timeout: 15 * 60 * 1000 });
    if (r.status !== 0) throw failed(cmd, r, dir);
  };
  const run = (cmd) => runWith(cmd, {});
  // Tracked files an install rewrites (Pro's post-install mozart run
  // regenerates its committed copy of a dependency) go back to the commit, so
  // the sites run what the PR ships and the diff shows only the PR's changes.
  const tracked = () => { try { return new Set(git(['-C', dir, 'diff', '--name-only', '-z']).split('\0').filter(Boolean)); } catch { return null; } };
  const clean = tracked();
  if (fs.existsSync(path.join(dir, 'composer.json')) && (now.composer !== before.composer || !fs.existsSync(path.join(dir, 'vendor')))) {
    const keyed = keyedCopies(dir, runEnv);
    try {
      // A private package in a repo the App cannot see: once more with the person's token.
      const plus = (extra) => (keyed ? { ...extra, ...keyed.env, ...withGitConfig({ ...runEnv, ...extra }, keyed.config) } : extra);
      try { runWith(COMPOSER, plus({})); }
      catch (e) {
        if (!fallbackEnv || !/github|40[34]|could not be downloaded/i.test(e.message)) throw e;
        runWith(COMPOSER, plus(fallbackEnv));
      }
    } finally { keyed?.done(); }
    did.push(...keyedNotes(keyed));
  }
  if (fs.existsSync(path.join(dir, 'package.json')) && (now.npm !== before.npm || !fs.existsSync(path.join(dir, 'node_modules')))) {
    run(NPM); did.push('npm ci');
  }
  const touched = clean && [...(tracked() ?? [])].filter((f) => !clean.has(f));
  if (touched?.length) {
    git(['--literal-pathspecs', '-C', dir, 'checkout', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: touched.join('\0') });
    did.push(`restored ${touched.length} committed file${touched.length === 1 ? '' : 's'} the install rewrote: ${touched.slice(0, 5).join(', ')}${touched.length > 5 ? ', …' : ''}`);
  }
  if (build) { run('npm run build --loglevel=error'); did.push('npm run build'); }
  fs.writeFileSync(stamp, JSON.stringify(now));
  return did;
}
