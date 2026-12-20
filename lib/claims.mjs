// What each running test holds, so two never use the same thing: its lane, the
// pull requests of its pair, and the Hub base stack. The dashboard picks tests
// that fit together (lib/queuectl.mjs besideReason), but from a list that can be
// a minute old and is lost when it restarts; the run itself decides here, after
// it has read its pair and before it changes anything.
//
// A run writes its claim first and reads the others after, so of two that start
// together at least one sees the other. Any overlap with a live run loses, also
// when both see each other: then both go back in the line.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const EVERYTHING = '*'; // its pair could not be read: it fits beside nothing

// The process that claimed, and not another one under a reused pid.
const cmdOf = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { return spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout || ''; } };
const runs = ({ pid, cmd }) => { try { process.kill(pid, 0); } catch { return false; } return cmdOf(pid) === cmd; };
const list = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; } };
const read = (dir, f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } }; // null: released meanwhile

// What a run holds, or null when it has not claimed (yet).
export const heldBy = (dir, run) => list(dir).map((f) => read(dir, f)).find((c) => c?.run === run)?.names ?? null;

// -> { release } when the run holds all of names, else { taken, by }.
export function claim(dir, run, names, { pid = process.pid, alive = runs } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const mine = `${run}.${pid}.json`, file = path.join(dir, mine);
  const want = names.map((n) => n.toLowerCase());
  const release = () => fs.rmSync(file, { force: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ run, pid, cmd: cmdOf(pid), names: want }));
  fs.renameSync(`${file}.tmp`, file);
  for (const f of list(dir).filter((x) => x !== mine)) {
    const other = read(dir, f);
    if (!other) continue;
    if (!alive(other)) { fs.rmSync(path.join(dir, f), { force: true }); continue; }
    const taken = want.includes(EVERYTHING) || other.names.includes(EVERYTHING) ? EVERYTHING : want.find((n) => other.names.includes(n));
    if (taken) { release(); return { taken, by: other.run }; }
  }
  return { release };
}
