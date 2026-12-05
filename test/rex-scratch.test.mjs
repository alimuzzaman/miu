import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { releaseScratchWorktrees, scratchReceipt } from '../lib/rex-scratch.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();

test('scratch cleanup moves only registered worktrees under the verified site', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'miu-scratch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init');
  fs.writeFileSync(path.join(dir, 'asset'), 'original');
  git(dir, 'add', 'asset');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
  const domain = 'fixture.scratch.rex';
  const root = path.join(dir, domain);
  const retained = path.join(dir, 'retained');
  const worktree = path.join(root, 'plugins', 'fixture');
  const other = path.join(dir, 'another.scratch.rex', 'plugins', 'fixture');
  git(dir, 'worktree', 'add', '--detach', worktree);
  git(dir, 'worktree', 'add', '--detach', other);
  fs.writeFileSync(path.join(worktree, 'asset'), 'changed');
  fs.writeFileSync(path.join(worktree, 'untracked'), 'keep this');
  assert.throws(() => releaseScratchWorktrees({ path: root, domain, origin: 'user' }, [dir], retained), /could not be verified/);
  assert.ok(fs.existsSync(worktree));
  releaseScratchWorktrees({ path: root, domain, origin: 'agent' }, [dir], retained);
  assert.equal(fs.existsSync(worktree), false);
  assert.ok(fs.existsSync(other));
  const saved = path.join(retained, fs.readdirSync(retained)[0], 'fixture');
  assert.equal(fs.readFileSync(path.join(saved, 'asset'), 'utf8'), 'changed');
  assert.equal(fs.readFileSync(path.join(saved, 'untracked'), 'utf8'), 'keep this');
  assert.equal(git(saved, 'rev-parse', 'HEAD'), git(other, 'rev-parse', 'HEAD'));
  assert.match(git(dir, 'worktree', 'list', '--porcelain'), /worktree .*retained/);
});

test('scratch receipts require the created site ID and domain', () => {
  const site = { id: 'a31ece79-eb97-4ee1-aa12-39e71185fd1d', domain: 'fixture.scratch.rex' };
  assert.deepEqual(scratchReceipt([{ type: 'text', text: JSON.stringify(site) }, { type: 'text', text: 'evidence' }]), site);
  assert.equal(scratchReceipt({ ...site, domain: 'qa-pr-2.rex' }), null);
  assert.equal(scratchReceipt('create was refused'), null);
});

test('a copied plugin keeps its local changes without moving the registered checkout', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'miu-scratch-copy-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init');
  fs.writeFileSync(path.join(dir, 'asset'), 'original');
  git(dir, 'add', 'asset');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
  const slug = 'fixture';
  const repo = path.join(dir, slug + '.git');
  git(dir, 'clone', '--bare', '.', repo);
  const source = path.join(dir, 'runtime', slug);
  git(repo, 'worktree', 'add', '--detach', source);
  const domain = 'fixture.scratch.rex';
  const root = path.join(dir, domain);
  const copy = path.join(root, 'wp-content', 'plugins', slug);
  fs.cpSync(source, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, 'asset'), 'generated');
  const retained = path.join(dir, 'retained');
  releaseScratchWorktrees({ path: root, domain, origin: 'agent' }, [repo], retained);
  const saved = path.join(retained, fs.readdirSync(retained)[0]);
  assert.equal(fs.existsSync(copy), false);
  assert.equal(fs.readFileSync(path.join(saved, slug, 'asset'), 'utf8'), 'generated');
  assert.equal(fs.readFileSync(path.join(source, 'asset'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(saved, 'copied-git-marker'), 'utf8'), fs.readFileSync(path.join(source, '.git'), 'utf8'));
  assert.ok(git(repo, 'worktree', 'list', '--porcelain').includes('worktree ' + source));
});
