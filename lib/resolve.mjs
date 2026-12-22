// The resolve passes: each claim cell still blocked, not run or unverified goes
// back to the agent, which must settle it with evidence (another route, a
// reset site, a scratch site) as holding or failing. Two passes at most, and
// no second one when the first captured nothing and left the same claims open:
// it would find the same wall.
import fs from 'node:fs';
import path from 'node:path';
import { loadLedger, openCells } from './report.mjs';

// runPass(open) runs the agent once and returns how it ended.
export async function resolveOpen(runDir, runPass, log) {
  let last;
  for (let pass = 1; pass <= 2; pass++) {
    let res; try { res = JSON.parse(fs.readFileSync(path.join(runDir, 'results.json'), 'utf8')); } catch { return; }
    const open = openCells({ criteria: res.criteria ?? [] });
    if (!open.length) return;
    const now = JSON.stringify([loadLedger(runDir).size, ...open.map((o) => [o.id, o.column, o.status])]);
    if (now === last) { log('resolve pass 2 skipped: the first captured no new evidence and the same claims are open'); return; }
    last = now;
    log(`resolve pass ${pass}: ${open.length} claim cell(s) not proven yet`);
    log(`resolve pass ${pass} exit (${await runPass(open)})`);
  }
}
