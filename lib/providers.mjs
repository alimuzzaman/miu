// Product parts that are not Miu's: per-PR test stacks on a server, and a QA
// licence for the add-on. A product brings them as a provider, and the
// profile's project.json picks it by name:
//
//   "providers": { "stack": "<name>", "license": "<name>" }
//
// A provider is the folder PROVIDERS_DIR/<name> (a symlink to it is fine),
// with index.mjs exporting `stack`, `license` or both (STACK and LICENSE below
// list what each must have). Only root may write it: project.json belongs to
// Miu's account, so a name there can choose among installed providers but
// never bring code of its own. A provider Miu cannot load counts as none.
//
// With no provider, Miu is generic: no test stacks, no licence, and a run's
// end still removes its private/ folder and half-captured evidence.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { project } from './project.mjs';
import { rmAny } from './agentuser.mjs';

export const PROVIDERS_DIR = '/usr/local/lib/miu/providers';
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

// What each kind must export. The meaning of each is in docs/providers.md.
export const STACK = ['available', 'createStacks', 'prepareRun', 'grantSessions', 'endSessions', 'keepSessions', 'rendererStub'];
export const LICENSE = ['admits', 'mayNeedCleanup', 'withLock', 'grant', 'clear', 'resetLicensed', 'checkMailbox'];
const KINDS = { stack: STACK, license: LICENSE };

// A file or folder only root can change: it and every folder above it are
// root's and writable by no group or other. A folder's own entries are
// checked too, at every depth, and none may be a symlink. Tests name another
// owner (`root`) and where the walk up stops (`top`).
export function trustedPath(file, { root = 0, top = '/' } = {}) {
  try {
    for (let p = file; ; p = path.dirname(p)) {
      const st = fs.lstatSync(p);
      if (st.uid !== root || (st.mode & 0o022) || st.isSymbolicLink()) return false;
      if (p === top || p === '/') return true;
    }
  } catch { return false; }
}
export function trustedTree(dir, opts = {}) {
  const { root = 0 } = opts;
  if (!trustedPath(dir, opts) || !fs.lstatSync(dir).isDirectory()) return false;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).every((e) => {
    const p = path.join(d, e.name);
    const st = fs.lstatSync(p);
    if (st.uid !== root || (st.mode & 0o022)) return false;
    if (st.isDirectory()) return walk(p);
    return st.isFile();
  });
  try { return walk(dir); } catch { return false; }
}

// The `kind` provider project.json names, or null. Each process loads it once.
// opts (tests): { selection, root, trusted, log }.
const cache = new Map();
export async function loadProvider(kind, opts = {}) {
  if (!KINDS[kind]) throw new Error(`no provider kind ${kind}`);
  const { selection = project().providers, root = PROVIDERS_DIR, trusted = trustedTree, log = (m) => console.error(m) } = opts;
  const name = selection?.[kind] ?? null;
  if (name === null) return null;
  const key = `${kind}:${root}:${name}`;
  if (!opts.fresh && cache.has(key)) return cache.get(key);
  const loaded = (async () => {
    if (typeof name !== 'string' || !NAME.test(name)) { log(`provider: ${kind} provider name ${JSON.stringify(name)} is not one Miu loads`); return null; }
    let dir;
    try { dir = fs.realpathSync(path.join(root, name)); } catch { log(`provider: no ${kind} provider ${name} in ${root}`); return null; }
    if (!trusted(dir)) { log(`provider: ${dir} is not only root's to change; ${kind} provider ${name} not loaded`); return null; }
    let mod;
    try { mod = await import(pathToFileURL(path.join(dir, 'index.mjs')).href); } catch (e) { log(`provider: ${kind} provider ${name} did not load: ${e.message}`); return null; }
    const p = mod[kind];
    const missing = KINDS[kind].filter((k) => typeof p?.[k] !== 'function');
    if (missing.length) { log(`provider: ${kind} provider ${name} lacks ${missing.join(', ')}`); return null; }
    return Object.freeze({ ...p, name });
  })();
  cache.set(key, loaded);
  return loaded;
}

// The end of a run, synchronous so it also runs on exit: the stack provider
// ends the sessions it made for the run (it needs their files in private/),
// then private/ goes, and with it every sign-in state and the redaction
// list. What the provider could not end, it lists again in a new private/,
// so the next call (the exit handler's, the dashboard's clean-up) tries again.
// Last, evidence left half captured. Returns what is still not ended.
export function dropSessions(runDir, stack, { endWp } = {}) {
  let left = [];
  try { left = stack?.endSessions(runDir, endWp) ?? []; } catch { /* the states still go */ }
  if (!stack) noteOpenSessions(runDir);
  fs.rmSync(path.join(runDir, 'private'), { recursive: true, force: true });
  if (left.length) {
    try { stack.keepSessions(runDir, left); } catch { /* they expire on their own */ }
  }
  const stage = path.join(runDir, 'evidence', '.staging');
  try {
    rmAny(stage);
    if (fs.existsSync(stage)) console.error('Could not remove unfinished evidence files.');
  } catch {
    console.error('Could not remove unfinished evidence files.');
  }
  return left;
}

// With no stack provider loaded (it failed to load, or the selection changed
// while a run was going), sessions a provider listed in private/ cannot be
// ended here. Say which, so it shows; they expire on their own.
function noteOpenSessions(runDir) {
  const names = [];
  try {
    const priv = path.join(runDir, 'private');
    for (const f of fs.readdirSync(priv)) {
      if (!/sessions[\w.-]*\.json$/.test(f)) continue;
      const list = JSON.parse(fs.readFileSync(path.join(priv, f), 'utf8'));
      if (Array.isArray(list)) names.push(...list.filter((n) => typeof n === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(n)));
    }
  } catch { /* nothing listed */ }
  if (names.length) console.error(`run clean-up: no stack provider is loaded, so the sessions it opened on ${names.join(', ')} were not ended (they expire on their own)`);
}

// No stack provider: no PR wants a stack, and none is listed.
export const NO_STACKS = Object.freeze({
  want: () => null, wantBase: () => null, observe: () => {}, scan: async () => {}, view: () => null, list: () => [], reload: () => {},
});

// No licence provider: nothing is granted, nothing needs cleaning, a licensed
// reset is a plain one.
export const NO_LICENSE = Object.freeze({
  name: null,
  admits: () => false,
  mayNeedCleanup: () => false,
  withLock: (_cache, use) => use(),
  grant: () => false,
  clear: async () => {},
  resetLicensed: async (_cache, which, reset) => ({ ...(await reset(which)), license: 'unconfigured' }),
  checkMailbox: async () => ({ ok: false }),
});
