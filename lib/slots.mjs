// Parallel tests. Each run takes a slot, and a slot owns everything a run
// changes: its two QA sites, its worktrees, its ports and its Redis database.
// Slot 1 keeps the names Miu had before slots (qa-pr.rex, <repo>-pr, run.lock),
// so existing sites, snapshots and worktrees carry on unchanged.
//
//   slot 1   qa-pr.rex    qa-dev.rex    <repo>-pr    <repo>-dev    Redis db 0
//   slot 2   qa-pr-2.rex  qa-dev-2.rex  <repo>-pr-2  <repo>-dev-2  Redis db 1
//
// Settings → Model → "Tests at once" picks how many slots the queue fills.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_SLOTS = 3;
export const slotOk = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_SLOTS;

// which: pr | dev. The fix site (qa-fix.rex) has no slots: one fix at a time.
export const siteDomain = (which, slot = 1) => (slot === 1 || which === 'fix' ? `qa-${which}.rex` : `qa-${which}-${slot}.rex`);
export const worktreeSlot = (name, slot = 1) => (slot === 1 ? name : `${name}-${slot}`);
// Ports start 20 apart per slot, so two runs never race for the same free port.
export const portOffset = (slot = 1) => (slot - 1) * 20;
// The Redis database a slot's sites use (WP_REDIS_DATABASE); slot 1 keeps the default.
export const redisDb = (slot = 1) => slot - 1;
// The agent's instructions name the slot-1 sites; another slot reads its own.
export const renameSites = (text, slot = 1) => (slot === 1 ? text : String(text).replace(/qa-(pr|dev)\.rex/g, (_, w) => siteDomain(w, slot)));

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const lockFile = (cache, slot) => path.join(cache, slot === 1 ? 'run.lock' : `run-${slot}.lock`);
const holder = (cache, slot) => { try { return Number(fs.readFileSync(lockFile(cache, slot), 'utf8')) || 0; } catch { return 0; } };

// Slots whose run is still going.
export function busySlots(cache) {
  const out = new Set();
  for (let s = 1; s <= MAX_SLOTS; s++) { const pid = holder(cache, s); if (pid && alive(pid)) out.add(s); }
  return out;
}

// Take a slot for this process: the one asked for, or the first free one.
// The lock is written with O_EXCL after removing a dead holder's file, so two
// runs starting together cannot both get it. null: none free.
export function claimSlot(cache, want = null, pid = process.pid) {
  fs.mkdirSync(cache, { recursive: true });
  for (const s of want ? [want] : Array.from({ length: MAX_SLOTS }, (_, i) => i + 1)) {
    const f = lockFile(cache, s);
    const h = holder(cache, s);
    if (h === pid) return s;
    if (h && alive(h)) continue;
    if (h) fs.rmSync(f, { force: true });
    try { fs.writeFileSync(f, String(pid), { flag: 'wx' }); return s; } catch { /* another run took it first */ }
  }
  return null;
}
export function releaseSlot(cache, slot, pid = process.pid) {
  try { if (holder(cache, slot) === pid) fs.rmSync(lockFile(cache, slot)); } catch { /* gone */ }
}

// Memory a new run needs before it may start beside others: two WordPress
// sites, Chromium and the agent CLI came to about 1.5 GB on the server.
export const MIN_FREE_MB = 1500;
// null where the number is not trustworthy: macOS reports almost no free
// memory while plenty can be reclaimed, so there the check is skipped.
export function freeMemMB() {
  try {
    const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+) kB/m);
    if (m) return Math.round(Number(m[1]) / 1024);
  } catch { /* not Linux */ }
  return null;
}
