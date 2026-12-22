// What each running test holds, so two never use the same thing: its lane, the
// pull requests of its pair, and the Hub base stack. The dashboard picks tests
// that fit together (lib/queuectl.mjs besideReason), but from a list that can be
// a minute old and is lost when it restarts; the run itself decides here, after
// it has read its pair and before it changes anything.
//
// A run writes its claim first and reads the others after, so of two that start
// together at least one sees the other. Any overlap with a live run loses, also
// when both see each other: then both go back in the line.
//
// A run gives its claim back as it ends. One that crashed or was killed cannot,
// and what it started (the agent, a command on the site) may still work: its
// claim stands until that has ended and the dashboard has cleaned up after it
// (bin/qa-dashboard settleClaims), HOLD_MS at most, counted from when somebody
// first saw the run was gone. Past that only its lane stays taken, and only
// while processes that are surely its own still work.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BOOT, upNow, startOf, identify, processes } from './procs.mjs';

export const EVERYTHING = '*'; // its pair could not be read: it fits beside nothing
export const HOLD_MS = 15 * 60 * 1000;

// The process that claimed, and not another one under a reused pid.
const cmdOf = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { return spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout || ''; } };
const runs = ({ pid, cmd, boot, procs }) => {
  if (boot && (boot !== BOOT || startOf(pid) !== procs[0].started)) return false;
  try { process.kill(pid, 0); } catch { return false; }
  return cmdOf(pid) === cmd;
};
const list = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; } };
const read = (dir, f) => { try { return { ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), file: path.join(dir, f) }; } catch { return null; } }; // null: released meanwhile
const save = (file, c) => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(c)); fs.renameSync(`${file}.tmp`, file); };
export const drop = (c) => { for (const f of [c.file, `${c.file}.ended`]) fs.rmSync(f, { force: true }); };

export const allClaims = (dir) => list(dir).map((f) => read(dir, f)).filter(Boolean);
export const claimOf = (dir, run) => allClaims(dir).find((c) => c.run === run) ?? null;
// What a run holds, or null when it has not claimed (yet).
export const heldBy = (dir, run) => claimOf(dir, run)?.names ?? null;

// What a run that is gone left going: the process group and session of the run
// and of each command it started in one of its own (procs), and everything
// those started. own: surely the run's. A group or session keeps its number
// while anything is in it, so it is still the run's when one process in it
// started before its leader was last seen alive. unsure: the number is right
// but that cannot be told (a reused pid, or a claim without these facts).
export function leftovers(c) {
  const own = [], unsure = [];
  if (c.boot && c.boot !== BOOT) return { own, unsure }; // nothing outlives a reboot
  const rows = processes(), at = upNow();
  if (!rows.length) return { own, unsure: [{ pid: 0, name: 'the processes could not be listed' }] };
  for (const root of c.procs ?? [{ pid: c.pid }]) {
    const leads = rows.some((r) => r.pid === root.pid);
    // Another process now, so the group is gone; or the run itself, still ending.
    if (leads && (root.pid === c.pid || startOf(root.pid) !== root.started)) continue;
    const group = rows.filter((r) => r.pid === root.pid || r.group === root.pid || r.session === root.pid);
    (c.boot && (leads || group.some((r) => (startOf(r.pid) ?? Infinity) <= root.seen)) ? own : unsure).push(...group);
  }
  for (const l of own) own.push(...rows.filter((r) => r.ppid === l.pid && !own.includes(r)));
  // Ended since the list was made: gone, or its pid is another's by now.
  const once = (list) => [...new Set(list)].map((r) => ({ ...identify(r.pid), name: r.name })).filter((p) => p.started != null && p.started <= at);
  return { own: once(own), unsure: once(unsure.filter((r) => !own.includes(r))) };
}
export const named = (list) => `${list.slice(0, 5).map((p) => `${p.name} ${p.pid}`).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`;

// When a claim's run was first seen gone. A file beside it, made once: a claim
// released meanwhile is not written back.
function endedAt(c) {
  const f = `${c.file}.ended`;
  try { fs.writeFileSync(f, '', { flag: 'wx' }); } catch { /* seen before */ }
  const at = fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
  if (!fs.existsSync(c.file)) fs.rmSync(f, { force: true });
  return at;
}

// Whether a claim still counts: { live: true } while its run goes on, { why,
// until } while it waits for what a dead run left, null when nothing holds it.
// names: all it still holds, once that is less than it claimed.
export function standing(c, { alive = runs, now = Date.now() } = {}) {
  if (alive(c)) return { live: true };
  const until = endedAt(c) + HOLD_MS, late = now >= until;
  const { own, unsure } = leftovers(c);
  if (own.length) return { why: `what it started still works (${named(own)})`, ...(late ? { until: null, names: c.names.filter((n) => n.startsWith('lane:')) } : { until }) };
  if (late) return null;
  if (unsure.length) return { until, why: `what may be its own still works (${named(unsure)})` };
  return c.cleanup ? { until, why: 'the dashboard has not finished cleaning up after it' } : null;
}
export const untilText = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// -> { release, made, started } when the run holds all of names, else { taken,
// by } and, when that run is gone, why its claim stands and until when. cleanup:
// a dashboard cleans up after this run. made(site): keeps a scratch site's id
// with the claim, so the clean-up deletes this run's sites and no other.
// started(pid): the same for a command in a process group of its own; it
// returns what to call when the command has ended.
export function claim(dir, run, names, { pid = process.pid, alive = runs, cleanup = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const mine = `${run}.${pid}.json`, file = path.join(dir, mine);
  const want = names.map((n) => n.toLowerCase());
  const proc = (p) => { const seen = upNow(); return { pid: p, started: startOf(p), seen }; };
  const c = { run, pid, cmd: cmdOf(pid), names: want, cleanup, sites: [], boot: BOOT, procs: [proc(pid)] };
  let beat, over = false;
  const release = () => { over = true; clearInterval(beat); drop({ file }); };
  save(file, c);
  for (const f of list(dir).filter((x) => x !== mine)) {
    const other = read(dir, f);
    if (!other) continue;
    const s = standing(other, { alive });
    if (!s) { drop(other); continue; }
    const holds = s.names ?? other.names;
    const taken = !s.names && (want.includes(EVERYTHING) || holds.includes(EVERYTHING)) ? EVERYTHING : want.find((n) => holds.includes(n));
    if (taken) { release(); return { taken, by: other.run, ...(s.live ? {} : s) }; }
  }
  const keep = () => { if (!over) try { save(file, c); } catch { /* disk full: the next beat */ } };
  beat = setInterval(() => {
    for (const p of c.procs) { const now = proc(p.pid); if (now.started === p.started) p.seen = now.seen; }
    keep();
  }, 5000).unref();
  return { release,
    made: ({ id, domain }) => { c.sites.push({ id, domain }); save(file, c); },
    started: (p) => { const it = proc(p); c.procs.push(it); keep(); return () => { c.procs = c.procs.filter((x) => x !== it); keep(); }; } };
}
