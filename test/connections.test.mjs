// The key that seals Miu's saved keys: what is asked for it, and when.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const LIB = new URL('../lib/connections.mjs', import.meta.url).href;

// macOS opens a "Keychain Not Found" window for each such call.
test('with HOME somewhere else the macOS Keychain is not asked', { skip: process.platform !== 'darwin' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-keychain-'));
  try {
    fs.writeFileSync(path.join(tmp, 'security'), `#!/bin/sh\necho "$1" >> '${tmp}/asked'\nexit 1\n`, { mode: 0o755 });
    const env = { ...process.env, HOME: tmp, PATH: `${tmp}:${process.env.PATH}` };
    for (const k of ['MIU_SECRETS_KEY_FILE', 'CREDENTIALS_DIRECTORY']) delete env[k];
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { storage } = await import(${JSON.stringify(LIB)}); console.log(JSON.stringify(storage()));`], { env, encoding: 'utf8' });
    assert.equal(r.stdout.trim(), '{"encrypted":false,"keyFrom":null}', r.stderr);
    assert.ok(!fs.existsSync(path.join(tmp, 'asked')), 'security was called');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
