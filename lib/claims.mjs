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
// (bin/qa-dashboard settleClaims). HOLD_MS is the most, counted from when
// somebody first saw the run was gone, so a claim never blocks for good.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const EVERYTHING = '*'; // its pair could not be read: it fits beside nothing
export const HOLD_MS = 15 * 60 * 1000;

// The process that claimed, and not another one under a reused pid.
const cmdOf = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { return spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout || ''; } };
const runs = ({ pid, cmd }) => { try { process.kill(pid, 0); } catch { return false; } return cmdOf(pid) === cmd; };
const list = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; } };
const read = (dir, f) => { try { return { ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), file: path.join(dir, f) }; } catch { return null; } }; // null: released meanwhile
const save = (file, c) => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(c)); fs.renameSync(`${file}.tmp`, file); };
export const drop = (c) => { for (const f of [c.file, `${c.file}.ended`]) fs.rmSync(f, { force: true }); };

export const allClaims = (dir) => list(dir).map((f) => read(dir, f)).filter(Boolean);
export const claimOf = (dir, run) => allClaims(dir).find((c) => c.run === run) ?? null;
// What a run holds, or null when it has not claimed (yet).
export const heldBy = (dir, run) => claimOf(dir, run)?.names ?? null;

// What a run that is gone left going: its process group and session (the
// dashboard starts each run in its own), and everything those started.
export function leftovers(pid) {
  const rows = (spawnSync('ps', ['-eo', 'pid=,ppid=,pgid=,sess=,stat=,comm='], { encoding: 'utf8' }).stdout || '').split('\n')
    .map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/)).filter((m) => m && !m[5].startsWith('Z'))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), group: Number(m[3]), session: Number(m[4]), name: path.basename(m[6]) }));
  // A pid is given out again only once its group and session are gone.
  if (rows.some((r) => r.pid === pid)) return [];
  const left = rows.filter((r) => r.group === pid || r.session === pid);
  for (const l of left) left.push(...rows.filter((r) => r.ppid === l.pid && !left.includes(r)));
  return left;
}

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
export function standing(c, { alive = runs, now = Date.now() } = {}) {
  if (alive(c)) return { live: true };
  const until = endedAt(c) + HOLD_MS;
  if (now >= until) return null;
  const left = leftovers(c.pid);
  if (left.length) return { until, why: `what it started still works (${left.slice(0, 5).map((p) => `${p.name} ${p.pid}`).join(', ')}${left.length > 5 ? ` and ${left.length - 5} more` : ''})` };
  return c.cleanup ? { until, why: 'the dashboard has not finished cleaning up after it' } : null;
}
export const untilText = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// -> { release, made } when the run holds all of names, else { taken, by } and,
// when that run is gone, why its claim stands and until when. cleanup: a
// dashboard cleans up after this run. made(site): keeps a scratch site's id
// with the claim, so the clean-up deletes this run's sites and no other.
export function claim(dir, run, names, { pid = process.pid, alive = runs, cleanup = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const mine = `${run}.${pid}.json`, file = path.join(dir, mine);
  const want = names.map((n) => n.toLowerCase());
  const c = { run, pid, cmd: cmdOf(pid), names: want, cleanup, sites: [] };
  const release = () => drop({ file });
  save(file, c);
  for (const f of list(dir).filter((x) => x !== mine)) {
    const other = read(dir, f);
    if (!other) continue;
    const s = standing(other, { alive });
    if (!s) { drop(other); continue; }
    const taken = want.includes(EVERYTHING) || other.names.includes(EVERYTHING) ? EVERYTHING : want.find((n) => other.names.includes(n));
    if (taken) { release(); return { taken, by: other.run, ...(s.live ? {} : s) }; }
  }
  return { release, made: ({ id, domain }) => { c.sites.push({ id, domain }); save(file, c); } };
}
