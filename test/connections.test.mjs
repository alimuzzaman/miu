// The key that seals Miu's saved keys: what is asked for it, and when.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { envSecrets, scrub, secrets } from '../lib/connections.mjs';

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

test('what the environment holds under a secret\'s name is taken out of what Miu keeps', () => {
  const v = (x) => `${x}-0123456789abcdef`;
  const env = { AGENT_NOTES_TOKEN: v('notes'), CLOUDINARY_URL: `cloudinary://12345:${v('cloud')}@name`, COMPOSER_AUTH: JSON.stringify({ 'github-oauth': { 'github.com': v('composer') } }), MIU_GH_CLIENT_SECRET: v('client'), GITHUB_TOKEN: v('gh'), PATH: '/usr/bin:/usr/local/bin', QA_CLAUDE_TOKEN_FILE: '/home/miu/claude-token' };
  const text = Object.values(env).join('\n') + `\n${v('cloud')}\n${v('composer')}`, left = scrub(text, envSecrets(env));
  for (const x of ['notes', 'cloud', 'composer', 'client', 'gh']) assert.ok(!left.includes(v(x)), x);
  assert.ok(left.includes(env.PATH) && left.includes(env.QA_CLAUDE_TOKEN_FILE));
  const was = process.env.AGENT_NOTES_TOKEN;
  try { process.env.AGENT_NOTES_TOKEN = v('mine'); assert.ok(secrets().includes(v('mine'))); }
  finally { if (was === undefined) delete process.env.AGENT_NOTES_TOKEN; else process.env.AGENT_NOTES_TOKEN = was; }
});

// A new variable with a secret's name is covered, or listed here with a reason.
test('every secret-like variable Miu reads is on the list', () => {
  const root = new URL('..', import.meta.url), names = new Set();
  for (const d of ['bin/', 'lib/']) for (const f of fs.readdirSync(new URL(d, root), { withFileTypes: true })) {
    if (f.isFile()) for (const [, n] of fs.readFileSync(new URL(d + f.name, root), 'utf8').matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)) names.add(n);
  }
  const PATHS = ['QA_CLAUDE_TOKEN_FILE', 'MIU_SECRETS_KEY_FILE', 'CREDENTIALS_DIRECTORY'];
  const like = [...names].filter((n) => /TOKEN|SECRET|PASS|KEY|AUTH|CREDENTIAL|CLOUDINARY|WEBHOOK/.test(n) && !PATHS.includes(n));
  assert.ok(like.length > 5, like.join());
  assert.deepEqual(like.filter((n) => !envSecrets({ [n]: 'x' }).length), []);
});
