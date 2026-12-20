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

function runs(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  let cmd = '';
  try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { cmd = spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout || ''; }
  return cmd.includes('qa-run');
}

// -> { release } when the run holds all of names, else { taken, by }.
export function claim(dir, run, names, { pid = process.pid, alive = runs } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const mine = `${run}.json`, file = path.join(dir, mine);
  const want = names.map((n) => n.toLowerCase());
  const release = () => fs.rmSync(file, { force: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ pid, names: want }));
  fs.renameSync(`${file}.tmp`, file);
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json') && x !== mine)) {
    let other;
    try { other = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; } // released meanwhile
    if (!alive(other.pid)) { fs.rmSync(path.join(dir, f), { force: true }); continue; }
    const taken = want.includes(EVERYTHING) || other.names.includes(EVERYTHING) ? EVERYTHING : want.find((n) => other.names.includes(n));
    if (taken) { release(); return { taken, by: f.slice(0, -5) }; }
  }
  return { release };
}
