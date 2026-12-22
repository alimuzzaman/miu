// The next evidence id of a run, for everything that writes its ledger
// (bin/qa-evidence and recordMcpEvidence in lib/rules.mjs). Taking an id
// creates evidence/.ids/<id>, which only one capture can do, so two captures
// at the same moment never get the same id.
//
//   node lib/evidenceid.mjs <evidence-dir>     print the id taken
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function takeEvidenceId(dir) {
  const ids = path.join(dir, '.ids');
  fs.mkdirSync(ids, { recursive: true });
  // Start after the highest number used so far, in a row, a file or a taken id:
  // a row or a file can be there without the others.
  let rows = '';
  try { rows = fs.readFileSync(path.join(dir, 'index.jsonl'), 'utf8'); } catch { /* no ledger yet */ }
  const used = [...rows.matchAll(/"id":\s*"(ev-[^"]*)"/g)].map((m) => m[1]).concat(fs.readdirSync(dir), fs.readdirSync(ids));
  let n = Math.max(0, ...used.map((x) => Number(/^(?:p-)*ev-p*(\d+)/.exec(x)?.[1] ?? 0)));
  for (;;) {
    const id = `ev-${String(++n).padStart(3, '0')}`;
    try { fs.mkdirSync(path.join(ids, id)); return id; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

if (fs.existsSync(process.argv[1] ?? '') && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) console.log(takeEvidenceId(process.argv[2]));
