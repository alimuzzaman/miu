// Which process is which. A pid is given out again, at the latest after a
// reboot, so a saved one names a process only with the boot it was seen in and
// the time it started. Times are seconds since the boot on Linux, which a
// change of the clock does not move.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const LINUX = process.platform === 'linux';
const out = (cmd, ...args) => (spawnSync(cmd, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stdout || '').trim();
const proc = (pid, f) => { try { return fs.readFileSync(`/proc/${pid}/${f}`, 'utf8'); } catch { return ''; } };

export const BOOT = LINUX ? proc('sys', 'kernel/random/boot_id').trim() : out('sysctl', '-n', 'kern.bootsessionuuid');
export const upNow = () => (LINUX ? os.uptime() : Date.now() / 1000);
// null: no such process.
export function startOf(pid) {
  const at = LINUX ? Number(proc(pid, 'stat').split(') ').pop().split(' ')[19]) / 100 : Date.parse(out('ps', '-o', 'lstart=', '-p', String(pid))) / 1000;
  return Number.isFinite(at) ? at : null;
}
const uidOf = (pid) => Number((LINUX ? proc(pid, 'status').match(/^Uid:\s+\d+\s+(\d+)/m)?.[1] : out('ps', '-o', 'uid=', '-p', String(pid))) || NaN);
export const identify = (pid) => ({ pid, started: startOf(pid), uid: uidOf(pid) });
// Whether that very process still runs, as the same user.
export const isStill = ({ pid, started, uid }) => started != null && startOf(pid) === started && uidOf(pid) === uid;

// Every process: { pid, ppid, group, session, name }.
export const processes = () => out('ps', '-eo', 'pid=,ppid=,pgid=,sess=,stat=,comm=').split('\n')
  .map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/)).filter((m) => m && !m[5].startsWith('Z'))
  .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), group: Number(m[3]), session: Number(m[4]), name: path.basename(m[6]) }));
