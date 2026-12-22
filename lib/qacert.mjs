// Lets the screenshot and clip browser open the QA sites, whose certificates
// come from rexenv's own authority. Chromium on Linux does not read the
// system's list; it reads ~/.pki/nssdb. So the browser gets a home of its own
// with that one authority in it. Every other bad certificate still fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// The browser's environment, or undefined (Playwright's default) where there
// is no such authority to add.
export function qaCertEnv(ca = process.env.QA_CA_FILE || '/usr/local/share/ca-certificates/rexenv-local-ca.crt') {
  if (process.platform !== 'linux' || !fs.existsSync(ca)) return undefined;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-browser-'));
  process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
  const db = path.join(home, '.pki/nssdb');
  fs.mkdirSync(db, { recursive: true });
  for (const args of [['-N', '--empty-password'], ['-A', '-n', 'miu-qa', '-t', 'C,,', '-i', ca]]) {
    const r = spawnSync('certutil', ['-d', `sql:${db}`, ...args], { encoding: 'utf8' });
    if (r.status !== 0) {
      console.error(`The QA sites' certificate is not trusted in this browser: ${r.error?.code === 'ENOENT' ? 'certutil (libnss3-tools) is not installed' : `certutil: ${String(r.stderr).trim()}`}`);
      return undefined;
    }
  }
  return { ...process.env, HOME: home };
}
