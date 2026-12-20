import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claim, heldBy, EVERYTHING } from '../lib/claims.mjs';

test('a run gets what no live run holds, and leaves nothing behind when it loses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-claims-'));
  const live = new Set([1, 2, 3, 4]);
  const take = (run, pid, names) => claim(dir, run, names, { pid, alive: (c) => live.has(c.pid) });
  try {
    const a = take('a', 1, ['lane:', 'pr:o/free#1', 'hub']);
    assert.ok(a.release);
    assert.deepEqual(take('b', 2, ['lane:2', 'pr:o/hub#2', 'hub']), { taken: 'hub', by: 'a' });
    assert.deepEqual(take('b', 2, ['lane:2', 'pr:O/Free#1']), { taken: 'pr:o/free#1', by: 'a' });
    assert.deepEqual(take('b', 2, ['lane:']), { taken: 'lane:', by: 'a' });
    assert.equal(take('b', 2, ['lane:2', EVERYTHING]).by, 'a', 'an unread pair fits beside nothing');
    assert.deepEqual(fs.readdirSync(dir), ['a.1.json'], 'a loser holds nothing');
    assert.deepEqual(heldBy(dir, 'a'), ['lane:', 'pr:o/free#1', 'hub']);
    assert.equal(heldBy(dir, 'b'), null);
    assert.equal(take('a', 2, ['hub']).by, 'a', 'another run folder of the same name is another run');
    const b = take('b', 2, ['lane:2', 'pr:o/free#9']);
    assert.ok(b.release);
    b.release();
    live.delete(1); // a was killed
    assert.ok(take('c', 3, ['lane:', 'hub']).release);
    assert.deepEqual(fs.readdirSync(dir), ['c.3.json']);
    // For real: this process holds it, and a reused pid (another command) does not.
    fs.rmSync(dir, { recursive: true, force: true });
    assert.ok(claim(dir, 'real', ['hub']).release);
    assert.equal(claim(dir, 'next', ['hub'], { pid: process.ppid }).by, 'real');
    const f = path.join(dir, fs.readdirSync(dir)[0]);
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), cmd: 'node bin/qa-run --pr 9' }));
    assert.ok(claim(dir, 'next', ['hub'], { pid: process.ppid }).release);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
