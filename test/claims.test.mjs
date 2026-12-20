import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claim, EVERYTHING } from '../lib/claims.mjs';

test('a run gets what no live run holds, and leaves nothing behind when it loses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-claims-'));
  const live = new Set([1, 2, 3, 4]);
  const take = (run, pid, names) => claim(dir, run, names, { pid, alive: (p) => live.has(p) });
  try {
    const a = take('a', 1, ['lane:', 'pr:o/free#1', 'hub']);
    assert.ok(a.release);
    assert.deepEqual(take('b', 2, ['lane:2', 'pr:o/hub#2', 'hub']), { taken: 'hub', by: 'a' });
    assert.deepEqual(take('b', 2, ['lane:2', 'pr:O/Free#1']), { taken: 'pr:o/free#1', by: 'a' });
    assert.deepEqual(take('b', 2, ['lane:']), { taken: 'lane:', by: 'a' });
    assert.equal(take('b', 2, ['lane:2', EVERYTHING]).by, 'a', 'an unread pair fits beside nothing');
    assert.deepEqual(fs.readdirSync(dir), ['a.json'], 'a loser holds nothing');
    const b = take('b', 2, ['lane:2', 'pr:o/free#9']);
    assert.ok(b.release);
    b.release();
    live.delete(1); // a was killed
    assert.ok(take('c', 3, ['lane:', 'hub']).release);
    assert.deepEqual(fs.readdirSync(dir), ['c.json']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
