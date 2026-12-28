import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { slotOf, laneOf, renameSites, portOffset, redisDb } from '../lib/slots.mjs';
import { siteDomain } from '../lib/lane.mjs';

const LANE_MJS = path.resolve(import.meta.dirname, '../lib/lane.mjs');
const laneFor = (args, lane = '') => {
  const { QA_LANE, ...env } = process.env;
  return execFileSync(process.execPath, ['--input-type=module', '-e', `const { LANE } = await import(${JSON.stringify(LANE_MJS)}); console.log(JSON.stringify([LANE, process.env.QA_LANE ?? null]));`, '--', ...args], { encoding: 'utf8', env: lane ? { ...env, QA_LANE: lane } : env }).trim();
};

test('slot 1 keeps the names, ports and database Miu had before lanes', () => {
  assert.equal(slotOf(''), 1);
  assert.equal(slotOf('1'), 1);
  assert.equal(laneOf(1), '');
  assert.equal(siteDomain('pr', laneOf(1)), 'qa-pr.rex');
  assert.equal(portOffset(1), 0);
  assert.equal(redisDb(1), 0);
});

test('other slots get their own sites, ports and Redis database', () => {
  assert.equal(slotOf('2'), 2);
  assert.equal(slotOf('3'), 3);
  assert.equal(siteDomain('pr', laneOf(2)), 'qa-pr-2.rex');
  assert.equal(siteDomain('dev', laneOf(3)), 'qa-dev-3.rex');
  assert.equal(portOffset(2), 20);
  assert.equal(redisDb(3), 2);
});

test('a lane with a name of its own, or past Redis\'s 16 databases, uses the first', () => {
  for (const lane of ['blue', '0', '17', '2b']) assert.equal(slotOf(lane), 1, lane);
});

test('instructions name the run\'s own sites', () => {
  const t = 'Use `qa-dev.rex` first, then qa-pr.rex; qa-fix.rex stays.';
  assert.equal(renameSites(t, ''), t);
  assert.equal(renameSites(t, '2'), 'Use `qa-dev-2.rex` first, then qa-pr-2.rex; qa-fix.rex stays.');
});

test('qa-run --slot picks the lane, for the run and what it starts', () => {
  assert.equal(laneFor(['--slot', '2']), '["2","2"]');
  assert.equal(laneFor(['--slot', '1'], '2'), '["",null]');
  assert.equal(laneFor([], '3'), '["3","3"]');
  const bad = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(LANE_MJS)})`, '--', '--slot', '4'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--slot must be 1, 2 or 3/);
});
