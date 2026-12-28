// Parallel tests: what a run beside another one needs besides its lane
// (lib/lane.mjs, which owns the worktrees and QA sites). Slot 1 is the first
// lane, without a name; slots 2 and 3 are the lanes "2" and "3".
//
//   slot 1   qa-pr.rex    qa-dev.rex    Redis db 0   ports as before
//   slot 2   qa-pr-2.rex  qa-dev-2.rex  Redis db 1   ports 20 higher
//
// Settings → Model → "Tests at once" picks how many the queue fills.
import fs from 'node:fs';
import { siteDomain } from './lane.mjs';

export const MAX_SLOTS = 3;
// A lane's slot. Redis has 16 databases; a lane named otherwise uses the first.
export const slotOf = (lane) => (/^([1-9]|1[0-6])$/.test(lane ?? '') ? Number(lane) : 1);
export const laneOf = (slot) => (slot === 1 ? '' : String(slot));
// Ports start 20 apart per slot, so two runs never race for the same free port.
export const portOffset = (slot = 1) => (slot - 1) * 20;
// The Redis database a slot's sites use (WP_REDIS_DATABASE); slot 1 keeps the default.
export const redisDb = (slot = 1) => slot - 1;
// The agent's instructions name the first lane's sites; another lane reads its own.
export const renameSites = (text, lane = '') => (lane ? String(text).replace(/qa-(pr|dev)\.rex/g, (_, w) => siteDomain(w, lane)) : text);

// Memory a new run needs before it may start beside others: two WordPress
// sites, Chromium and the agent CLI came to about 1.5 GB on the server.
// MIU_MIN_FREE_MB sets another number for a server with bigger runs.
export const MIN_FREE_MB = Number(process.env.MIU_MIN_FREE_MB) || 1500;
// null where the number is not trustworthy: macOS reports almost no free
// memory while plenty can be reclaimed, so there the check is skipped.
export function freeMemMB() {
  try {
    const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+) kB/m);
    if (m) return Math.round(Number(m[1]) / 1024);
  } catch { /* not Linux */ }
  return null;
}
