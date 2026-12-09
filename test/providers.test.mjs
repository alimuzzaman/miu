// lib/providers.mjs: a provider loads only from a folder root alone can
// change, only with every hook its kind needs, and a run's end cleans up the
// same with or without one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProvider, trustedPath, trustedTree, dropSessions, NO_LICENSE, NO_STACKS, STACK, LICENSE } from '../lib/providers.mjs';

function providers() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-providers-'));
  const put = (name, body) => { fs.mkdirSync(path.join(root, name), { recursive: true }); fs.writeFileSync(path.join(root, name, 'index.mjs'), body); };
  put('full', `export const stack = { ${STACK.map((n) => `${n}: () => '${n}'`).join(', ')} };\nexport const license = { ${LICENSE.map((n) => `${n}: () => '${n}'`).join(', ')} };\n`);
  put('half', `export const stack = { available: () => true };\n`);
  put('broken', 'export const stack = {;\n');
  fs.symlinkSync(path.join(root, 'full'), path.join(root, 'linked'));
  return root;
}
const quiet = () => {};
const yes = () => true;

test('no name, no provider: Miu is generic', async () => {
  assert.equal(await loadProvider('stack', { selection: {}, fresh: true }), null);
  assert.equal(await loadProvider('license', { selection: { license: null }, fresh: true }), null);
});

test('a provider with every hook loads, by name or through a symlink to its folder', async () => {
  const root = providers();
  const s = await loadProvider('stack', { selection: { stack: 'full' }, root, trusted: yes, log: quiet, fresh: true });
  assert.equal(s.name, 'full');
  assert.equal(s.prepareRun(), 'prepareRun');
  assert.ok(Object.isFrozen(s));
  const l = await loadProvider('license', { selection: { license: 'linked' }, root, trusted: yes, log: quiet, fresh: true });
  assert.equal(l.grant(), 'grant');
});

test('a bad name, a missing folder, a missing hook or a module that does not load: no provider, and why', async () => {
  const root = providers();
  for (const [name, why] of [['../full', /not one Miu loads/], ['Full', /not one Miu loads/], ['nope', /no stack provider nope/], ['half', /lacks createStacks/], ['broken', /did not load/]]) {
    const said = [];
    assert.equal(await loadProvider('stack', { selection: { stack: name }, root, trusted: yes, log: (m) => said.push(m), fresh: true }), null, name);
    assert.match(said.join('\n'), why, name);
  }
});

test('a folder Miu\'s own account could change is never loaded', async () => {
  const root = providers();
  const seen = [];
  const said = [];
  const p = await loadProvider('stack', { selection: { stack: 'linked' }, root, trusted: (dir) => { seen.push(dir); return false; }, log: (m) => said.push(m), fresh: true });
  assert.equal(p, null);
  assert.deepEqual(seen, [fs.realpathSync(path.join(root, 'full'))], 'the real folder is what is checked');
  assert.match(said[0], /not only root's to change/);
  // The real check: a temporary folder is not root's (tests do not run as root).
  if (process.getuid() !== 0) {
    assert.equal(trustedTree(path.join(root, 'full')), false);
    assert.equal(trustedPath(path.join(root, 'full', 'index.mjs')), false);
  }
  assert.equal(trustedPath('/'), fs.statSync('/').uid === 0 && !(fs.statSync('/').mode & 0o022));
});

test('the end of a run with a stack provider: its sessions end while private/ is there, what is left is listed again', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-drop-'));
  fs.mkdirSync(path.join(runDir, 'private'));
  fs.writeFileSync(path.join(runDir, 'private', 'state.json'), '{}');
  fs.mkdirSync(path.join(runDir, 'evidence', '.staging'), { recursive: true });
  const calls = [];
  const stack = {
    endSessions: (dir, endWp) => { calls.push(['end', fs.existsSync(path.join(dir, 'private', 'state.json')), endWp?.()]); return ['pr-hub-7']; },
    keepSessions: (dir, left) => { calls.push(['keep', fs.existsSync(path.join(dir, 'private', 'state.json')), left]); fs.mkdirSync(path.join(dir, 'private')); fs.writeFileSync(path.join(dir, 'private', 'left.json'), JSON.stringify(left)); },
  };
  assert.deepEqual(dropSessions(runDir, stack, { endWp: () => 'given' }), ['pr-hub-7']);
  assert.deepEqual(calls, [['end', true, 'given'], ['keep', false, ['pr-hub-7']]], 'ended before the states go, listed after');
  assert.deepEqual(fs.readdirSync(path.join(runDir, 'private')), ['left.json']);
  assert.equal(fs.existsSync(path.join(runDir, 'evidence', '.staging')), false, 'half-captured evidence goes too');
});

test('the end of a run: a provider that throws still loses its states; nothing left lists nothing', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-drop-'));
  fs.mkdirSync(path.join(runDir, 'private'));
  let kept = false;
  assert.deepEqual(dropSessions(runDir, { endSessions: () => { throw new Error('x'); }, keepSessions: () => { kept = true; } }), []);
  assert.equal(fs.existsSync(path.join(runDir, 'private')), false);
  assert.equal(kept, false);
});

test('the end of a run with no stack provider: private/ and the staging folder go', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-drop-'));
  fs.mkdirSync(path.join(runDir, 'private'));
  fs.writeFileSync(path.join(runDir, 'private', 'redact.list'), 'x\n');
  fs.mkdirSync(path.join(runDir, 'evidence', '.staging'), { recursive: true });
  assert.deepEqual(dropSessions(runDir, null), []);
  assert.equal(fs.existsSync(path.join(runDir, 'private')), false);
  assert.equal(fs.existsSync(path.join(runDir, 'evidence', '.staging')), false);
});

test('an unreadable evidence staging folder still keeps the retry list', (t) => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-drop-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const priv = path.join(runDir, 'private');
  const stage = path.join(runDir, 'evidence', '.staging');
  fs.mkdirSync(priv);
  fs.mkdirSync(stage, { recursive: true });
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (p, opts) => {
    if (p === stage) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return remove(p, opts);
  });
  const stack = { endSessions: () => ['pr-hub-7'], keepSessions: (dir, left) => { fs.mkdirSync(path.join(dir, 'private')); fs.writeFileSync(path.join(dir, 'private', 'left.json'), JSON.stringify(left)); } };
  assert.deepEqual(dropSessions(runDir, stack), ['pr-hub-7']);
  assert.deepEqual(fs.readdirSync(priv), ['left.json']);
});

test('without a licence provider nothing is granted and a licensed reset is a plain one', async () => {
  assert.equal(NO_LICENSE.admits('o/r', {}, []), false);
  assert.equal(NO_LICENSE.grant('cache', {}), false);
  assert.equal(NO_LICENSE.mayNeedCleanup('cache'), false);
  assert.equal(await NO_LICENSE.withLock('cache', async () => 7), 7);
  await NO_LICENSE.clear('cache', () => { throw new Error('no reset without a grant'); });
  assert.deepEqual(await NO_LICENSE.resetLicensed('cache', 'pr', async (w) => ({ id: w })), { id: 'pr', license: 'unconfigured' });
  assert.deepEqual(await NO_LICENSE.checkMailbox(), { ok: false });
  for (const k of LICENSE) assert.equal(typeof NO_LICENSE[k], 'function', k);
});

test('without a stack provider no stack is wanted or listed', async () => {
  assert.deepEqual(NO_STACKS.list(), []);
  assert.equal(NO_STACKS.view('o/r#1'), null);
  await NO_STACKS.scan({ open: null });
});

test('the real trust check accepts a tree only its owner can change, and refuses one write bit or symlink', () => {
  // As root's stand-in, the test's own account; the walk up stops at the temporary folder.
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-trust-'));
  fs.chmodSync(top, 0o755);
  const dir = path.join(top, 'acme');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.chmodSync(dir, 0o755); fs.chmodSync(path.join(dir, 'sub'), 0o755);
  for (const f of ['index.mjs', 'sub/x.mjs']) { fs.writeFileSync(path.join(dir, f), ''); fs.chmodSync(path.join(dir, f), 0o644); }
  const as = { root: process.getuid(), top };
  assert.equal(trustedTree(dir, as), true);
  assert.equal(trustedTree(dir), process.getuid() === 0 && trustedPath(top), 'as root by default');
  fs.chmodSync(path.join(dir, 'sub/x.mjs'), 0o664);
  assert.equal(trustedTree(dir, as), false, 'a group-writable file deep inside');
  fs.chmodSync(path.join(dir, 'sub/x.mjs'), 0o644);
  fs.chmodSync(top, 0o775);
  assert.equal(trustedTree(dir, as), false, 'a group-writable folder above it');
  fs.chmodSync(top, 0o755);
  fs.symlinkSync('/etc/hostname', path.join(dir, 'sub/link'));
  assert.equal(trustedTree(dir, as), false, 'a symlink inside');
});

test('with no stack provider, sessions a provider listed are named, not silently dropped', (t) => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-drop-'));
  fs.mkdirSync(path.join(runDir, 'private'));
  fs.writeFileSync(path.join(runDir, 'private', 'wp-sessions.json'), JSON.stringify(['pr-hub-7', 'bad name!']));
  const said = [];
  t.mock.method(console, 'error', (m) => said.push(m));
  assert.deepEqual(dropSessions(runDir, null), []);
  assert.match(said.join('\n'), /no stack provider is loaded, so the sessions it opened on pr-hub-7 were not ended/);
  assert.doesNotMatch(said.join('\n'), /bad name/);
  assert.equal(fs.existsSync(path.join(runDir, 'private')), false);
});
