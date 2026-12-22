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
  // Start after the rows already there (a re-test begins with carried ones).
  let n = 0;
  try { n = fs.readFileSync(path.join(dir, 'index.jsonl'), 'utf8').split('\n').filter(Boolean).length; } catch { /* no ledger yet */ }
  for (;;) {
    const id = `ev-${String(++n).padStart(3, '0')}`;
    try { fs.mkdirSync(path.join(ids, id)); return id; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

if (fs.existsSync(process.argv[1] ?? '') && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) console.log(takeEvidenceId(process.argv[2]));
