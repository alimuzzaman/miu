// Lets the screenshot and clip browser open the QA sites, whose certificates
// come from rexenv's own authority. Chromium on Linux does not read the
// system's list; it reads ~/.pki/nssdb. So the browser gets a home of its own
// with that one authority in it. Every other bad certificate still fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Both are root's, at fixed paths: the agent runs the capture, and must not be
// able to choose whom its browser trusts (no setting, no PATH).
const REX_CA = '/usr/local/share/ca-certificates/rexenv-local-ca.crt';
const CERTUTIL = '/usr/bin/certutil';

// The browser's environment, or undefined (Playwright's default) on a machine
// with no such authority. Throws when it is there and cannot be added.
export function qaCertEnv(ca = REX_CA, certutil = CERTUTIL) {
  if (process.platform !== 'linux' || !fs.existsSync(ca)) return undefined;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-browser-'));
  process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
  const db = path.join(home, '.pki/nssdb');
  fs.mkdirSync(db, { recursive: true });
  for (const args of [['-N', '--empty-password'], ['-A', '-n', 'miu-qa', '-t', 'C,,', '-i', ca]]) {
    const r = spawnSync(certutil, ['-d', `sql:${db}`, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`The capture browser could not be told to trust the QA sites: ${r.error?.code === 'ENOENT' ? `${certutil} is missing (install libnss3-tools)` : `certutil: ${String(r.stderr || r.error?.message).trim()}`}`);
  }
  return { ...process.env, HOME: home };
}
