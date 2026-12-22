// A file only this account may write, whatever waits in its place (lib/savefile.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { saveOwn, readOwn } from '../lib/savefile.mjs';

test('saveOwn replaces a pipe or a link and never opens it; a folder there is an error; readOwn takes only a plain file', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'miu-own-')), 'x/run'), at = (n) => path.join(dir, n);
  saveOwn(at('a'), 'one');
  saveOwn(at('a'), 'two');
  assert.deepEqual([readOwn(at('a')), fs.statSync(dir).mode & 0o777, fs.statSync(at('a')).mode & 0o777], ['two', 0o700, 0o600]);
  execFileSync('mkfifo', [at('pipe')]);
  fs.symlinkSync(at('a'), at('link'));
  fs.mkdirSync(at('folder'));
  for (const n of ['pipe', 'link', 'folder']) assert.throws(() => readOwn(at(n)), n);
  for (const n of ['pipe', 'link']) { saveOwn(at(n), n); assert.equal(readOwn(at(n)), n); }
  assert.equal(readOwn(at('a')), 'two');
  assert.throws(() => saveOwn(at('folder'), 'x'));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'folder', 'link', 'pipe']);
  fs.chmodSync(at('a'), 0o620);
  assert.throws(() => readOwn(at('a')), /not a plain file/);
});
