// Where a pull request's code runs on a server: as an account of its own
// (miu-checks), in a sandbox, through bin/miu-check-exec, the only thing sudo
// lets Miu's account run as it. Miu's own checkout is never that code's to
// write: its tracked files go into a box of the other account (send), and what
// an install or a build made comes back from there (take).
//
// A server that keeps the agent in its own account needs this too: without the
// launcher nothing falls back to Miu's account, the command fails. A Mac or a
// laptop, with neither, runs a check as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SECRET_NAME, secrets } from './connections.mjs';

const EXEC = path.join(process.env.MIU_AGENT_LIB || '/usr/local/lib/miu', 'check-exec');
const USER = process.env.MIU_CHECKS_USER || 'miu-checks';
export const boxed = () => !!process.env.MIU_AGENT_USER || fs.existsSync(EXEC);

const NODE = path.dirname(path.dirname(process.execPath));
const launcher = (...args) => ['sudo', ['-n', '-u', USER, EXEC, ...args]];
// The launcher's first line, once sudo and it have let a command in (--announce).
export const STARTED = 'miu-check-exec: started\n';
const said = (r) => `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
const call = (...args) => {
  const r = spawnSync(...launcher(...args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) throw new Error(`the checks' account (${USER}) cannot run a command: ${said(r).split('\n')[0] || r.error?.message || `exit ${r.status}`}`);
  return r.stdout;
};

// What the launcher reads as "the caller is still there": a pipe whose other
// end only this process has, so it closes when this process ends, however it does.
function withLifeline(line, run) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-line-')), f = path.join(d, 'f');
  let w, r;
  try {
    const made = spawnSync('mkfifo', ['-m', '600', f]);
    if (made.status !== 0) throw new Error('mkfifo failed');
    w = fs.openSync(f, 'r+'); r = fs.openSync(f, 'r');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
  try { if (line) fs.writeSync(w, `${line}\n`); return run(r); } finally { fs.closeSync(r); fs.closeSync(w); }
}

// A command's environment: these names, and those a profile lists in
// check_env. Never one that is named like a secret or holds one Miu knows.
export function envProblem(names) {
  if (names === undefined) return null;
  if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) return '"check_env" must be a list of environment variable names.';
  const secret = names.find((n) => SECRET_NAME.test(n));
  return secret ? `"check_env" cannot name ${secret}: a check never gets a secret.` : null;
}
function boxEnv(names = [], extra = {}) {
  const known = secrets();
  const out = { LANG: process.env.LANG, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, COMPOSER_PROCESS_TIMEOUT: '0' };
  if (envProblem(names)) throw new Error(envProblem(names));
  for (const n of names) if (!known.some((s) => process.env[n]?.includes(s))) out[n] = process.env[n];
  return { ...out, ...extra, PATH: `${NODE}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` };
}

// The box for the checkout at dir. nameOf(dir): a checkout's box name; a
// command sees the checkouts linked beside dir, and those in `reads`, as their
// boxes hold them, read-only.
export function boxFor(dir, nameOf) {
  const name = nameOf(dir);
  const options = ({ seconds = 900, env, names, links = [], reads = [] } = {}) => {
    const parent = path.dirname(dir), at = new Set([dir]), out = ['--seconds', String(seconds), '--ro', NODE];
    const see = (d) => { if (!at.has(d)) { at.add(d); out.push('--ro-box', nameOf(d), d); } };
    for (const f of fs.readdirSync(parent)) {
      const link = path.join(parent, f);
      if (link === dir || !fs.lstatSync(link).isSymbolicLink()) continue;
      const to = fs.readlinkSync(link);
      see(to); at.add(link); out.push('--link', to, link);
    }
    for (const d of reads) if (d) see(d);
    for (const [to, link] of links) out.push('--link', to, link);
    const all = boxEnv(names, env);
    if (all.PLAYWRIGHT_BROWSERS_PATH) out.push('--ro', all.PLAYWRIGHT_BROWSERS_PATH);
    for (const [k, v] of Object.entries(all)) if (v !== undefined) out.push('--env', `${k}=${v}`);
    return out;
  };
  const command = (cmd, o) => launcher('run', name, dir, ...options(o), ...(o?.flags ?? []), '--', cmd);
  // "$@" in script is the launcher with cmd to run; $1 there is `here`.
  const piped = (script, here, cmd, flags, stdio, input) => {
    const [bin, args] = command(cmd, { flags });
    const r = spawnSync('bash', ['-c', `set -o pipefail; here=$1; shift; ${script}`, 'miu-box', here, bin, ...args], { encoding: 'utf8', stdio, input });
    if (r.status !== 0) throw new Error(`could not copy ${path.basename(dir)} ${flags.length ? 'to' : 'from'} the checks' account: ${said(r).split('\n')[0] || `exit ${r.status}`}`);
  };
  return {
    name,
    state: () => call('state', name),
    mark: (text) => call('mark', name, text),
    reset: (seed) => call('reset', name, ...(seed ? [seed] : [])),
    // A command for runFastCommand, which holds the launcher's stdin open.
    command: (cmd, o) => command(cmd, { ...o, flags: ['--announce'] }),
    // One that this process waits for. line: its stdin, for a token.
    run(cmd, { line, ...o } = {}) {
      return withLifeline(line, (r) => spawnSync(...command(cmd, { ...o, flags: line ? ['--first-line'] : [] }), { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: [r, 'pipe', 'pipe'] }));
    },
    // The checkout's tracked files as they are now, and nothing else but the
    // installed dependencies. A repository around them, for a check that asks git.
    send() {
      const git = (...a) => {
        const r = spawnSync('git', ['-C', dir, 'ls-files', '-z', ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        if (r.status !== 0) throw new Error(`git ls-files failed in ${path.basename(dir)}`);
        return r.stdout.split('\0').filter(Boolean);
      };
      const gone = new Set(git('--deleted'));
      const files = git('--cached').filter((f) => !gone.has(f));
      piped('tar -C "$here" -c --no-recursion --null -T - | "$@"', dir, `set -e
        old() { find . -mindepth 1 -maxdepth 1 ! -name vendor ! -name node_modules -exec "$@" {} +; }
        old rm -rf 2>/dev/null || { old chmod -R u+rwX; old rm -rf; }
        rm -rf /cache/keyed
        tar -x
        git init -q .; git add -Af . ':!vendor' ':!node_modules'
        git -c user.name=miu -c user.email=miu@localhost commit -q --allow-empty -m checkout`, ['--stdin'], ['pipe', 'pipe', 'pipe'], files.map((f) => `${f}\0`).join(''));
    },
    // A folder of Miu's, as /cache/<to>.
    put: (from, to) => piped('tar -C "$here" -c . | "$@"', from, `rm -rf /cache/${to} && mkdir /cache/${to} && tar -xC /cache/${to}`, ['--stdin'], ['ignore', 'pipe', 'pipe']),
    // These folders from the box, in place of Miu's own. They are what the pull
    // request's code left: no device, socket or setuid file comes along, and
    // no link that leads out of the checkout. No .git either, a folder or a file:
    // where the pull request committed a submodule, Miu's own git would go into it
    // and run what its config names. Composer's copies keep theirs in the box.
    take(items) {
      const t = fs.mkdtempSync(path.join(dir, '.miu-take-'));
      try {
        withLifeline(null, (r) => piped('"$@" | tar -C "$here" -x --no-same-owner --no-same-permissions', t,
          `l=(); for i in ${items.join(' ')}; do [ ! -d "$i" ] || [ -L "$i" ] || l+=("$i"); done
          [ \${#l[@]} = 0 ] && exec tar -cT /dev/null; exec tar -c --exclude=.git --mode=ug-s,u+rwX -- "\${l[@]}"`, [], [r, 'pipe', 'pipe']));
        const find = (...a) => spawnSync('find', [t, '(', ...a, ')', '-print0'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout.split('\0').filter(Boolean).map((f) => path.relative(t, f));
        const odd = find('(', '!', '-type', 'f', '!', '-type', 'd', '!', '-type', 'l', ')', '-o', '-type', 'f', '-perm', '/6000', '-o', '-name', '.git');
        if (odd.length) throw new Error(`the command left a file Miu does not take: ${odd[0].slice(0, 200)}`);
        const links = find('-type', 'l');
        for (const i of items) {
          if (fs.lstatSync(path.join(dir, i), { throwIfNoEntry: false })) fs.renameSync(path.join(dir, i), path.join(t, `.old-${i}`));
          if (fs.existsSync(path.join(t, i))) fs.renameSync(path.join(t, i), path.join(dir, i));
        }
        const real = fs.realpathSync(dir) + path.sep;
        const out = links.map((f) => path.join(dir, f)).filter((f) => { try { return !fs.realpathSync(f).startsWith(real); } catch { return true; } });
        for (const f of out) fs.unlinkSync(f);
        return out.length;
      } finally { fs.rmSync(t, { recursive: true, force: true }); }
    },
  };
}
