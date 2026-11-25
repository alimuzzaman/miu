import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { siteDomain, worktreeSlot, renameSites, claimSlot, releaseSlot, busySlots, lockFile, portOffset, redisDb, slotOk } from '../lib/slots.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'miu-slots-'));
// A pid that is certainly not running: a child that already exited.
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

test('slot 1 keeps the names Miu had before slots', () => {
  assert.equal(siteDomain('pr', 1), 'qa-pr.rex');
  assert.equal(siteDomain('dev', 1), 'qa-dev.rex');
  assert.equal(worktreeSlot('pr', 1), 'pr');
  assert.equal(portOffset(1), 0);
  assert.equal(redisDb(1), 0);
});

test('other slots get their own sites, worktrees, ports and Redis database', () => {
  assert.equal(siteDomain('pr', 2), 'qa-pr-2.rex');
  assert.equal(siteDomain('dev', 3), 'qa-dev-3.rex');
  assert.equal(siteDomain('fix', 2), 'qa-fix.rex');
  assert.equal(worktreeSlot('check', 2), 'check-2');
  assert.equal(portOffset(2), 20);
  assert.equal(redisDb(3), 2);
  assert.ok(slotOk(3) && !slotOk(0) && !slotOk(4) && !slotOk(1.5));
});

test('instructions name the run\'s own sites', () => {
  const t = 'Use `qa-dev.rex` first, then qa-pr.rex; qa-fix.rex stays.';
  assert.equal(renameSites(t, 1), t);
  assert.equal(renameSites(t, 2), 'Use `qa-dev-2.rex` first, then qa-pr-2.rex; qa-fix.rex stays.');
});

test('two runs never hold the same slot', () => {
  const cache = tmp();
  assert.equal(claimSlot(cache, null, process.pid), 1);
  // Another live process asking for any slot gets the next one.
  assert.equal(claimSlot(cache, null, process.ppid), 2);
  // Asking for a held slot gets nothing.
  assert.equal(claimSlot(cache, 1, process.ppid), null);
  assert.deepEqual([...busySlots(cache)].sort(), [1, 2]);
  releaseSlot(cache, 1, process.pid);
  assert.ok(!fs.existsSync(lockFile(cache, 1)));
  assert.deepEqual([...busySlots(cache)], [2]);
});

test('a dead run\'s slot is taken over', () => {
  const cache = tmp();
  fs.writeFileSync(lockFile(cache, 1), String(deadPid()));
  assert.equal(busySlots(cache).size, 0);
  assert.equal(claimSlot(cache, 1, process.pid), 1);
  assert.equal(fs.readFileSync(lockFile(cache, 1), 'utf8'), String(process.pid));
});

test('release leaves another run\'s lock alone', () => {
  const cache = tmp();
  claimSlot(cache, 2, process.ppid);
  releaseSlot(cache, 2, process.pid);
  assert.ok(fs.existsSync(lockFile(cache, 2)));
});
