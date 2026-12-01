import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGmailConnection } from '../lib/gmail.mjs';

const origin = 'https://miu.example.test';
const scope = 'https://www.googleapis.com/auth/gmail.readonly';
const mailbox = 'qa@example.test';
const env = {
  MIU_GMAIL_CLIENT_ID: 'fake-id', MIU_GMAIL_CLIENT_SECRET: 'fake-secret',
  MIU_GMAIL_QA_EMAIL: mailbox, MIU_AGENT_USER: 'synthetic-qa-agent',
};
const admin = () => true;

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-gmail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mcp', 'gmail.json');
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, ...init });
    return url.endsWith('/token')
      ? Response.json({ access_token: 'fake-access', refresh_token: 'fake-refresh', scope: options.scope ?? scope })
      : Response.json({ emailAddress: options.mailbox ?? mailbox });
  };
  const client = createGmailConnection({ file, env, fetch, ...options.dependencies });
  const start = () => new URL(client.start(origin, 'session').url);
  return { file, calls, client, start };
}

test('Gmail requires HTTPS and a signed-in administrator', (t) => {
  const { client } = fixture(t);
  assert.equal(client.status('http://localhost:4747').configured, false);
  assert.throws(() => client.start('http://localhost:4747', 'session'));
  assert.throws(() => client.start(origin, null));
});

test('Gmail refuses authorization when QA shares the dashboard account', (t) => {
  const { client } = fixture(t, { dependencies: { env: { ...env, MIU_AGENT_USER: os.userInfo().username } } });
  assert.equal(client.status(origin).configured, false);
  assert.throws(() => client.start(origin, 'session'));
});

test('Gmail accepts only a fresh, single-use callback from the same session', async (t) => {
  let time = 0;
  const { calls, client, start } = fixture(t, { dependencies: { now: () => time } });
  const state = start().searchParams.get('state');
  const input = { state, code: 'fake-code' };
  assert.equal(await client.finish(origin, 'other', input, admin), 'expired');
  assert.equal(await client.finish(origin, 'session', { ...input, state: 'invalid' }, admin), 'expired');
  assert.equal(calls.length, 0);
  assert.equal(await client.finish(origin, 'session', input, admin), 'connected');
  assert.equal(await client.finish(origin, 'session', input, admin), 'expired');
  const later = start().searchParams.get('state');
  time += 600000;
  assert.equal(await client.finish(origin, 'session', { ...input, state: later }, admin), 'expired');
  assert.equal(calls.length, 2);
});

test('Gmail uses PKCE and keeps tokens out of connection status', async (t) => {
  const { file, calls, client, start } = fixture(t);
  const url = start();
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('scope'), scope);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const state = url.searchParams.get('state');
  assert.equal(await client.finish(origin, 'session', { state, code: 'fake-code' }, admin), 'connected');
  const verifier = calls[0].body.get('code_verifier');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(client.status(origin), {
    configured: true, connected: true, saved: true, email: mailbox, isolatedAgent: true,
    redirectUri: origin + '/auth/mcp/gmail/callback',
  });
  assert.deepEqual(await client.test(), { ok: true });
  assert.equal(calls[2].body.get('grant_type'), 'refresh_token');
  client.disconnect();
  assert.equal(client.status(origin).connected, false);
  assert.equal(fs.existsSync(file), false);
});

test('Gmail rejects a different mailbox, broader scope, or lost admin access', async (t) => {
  for (const options of [
    { mailbox: 'personal@example.test' },
    { scope: 'https://mail.google.com/' },
    { stillAdmin: () => false },
  ]) {
    const { file, client, start } = fixture(t, options);
    const state = start().searchParams.get('state');
    const result = await client.finish(origin, 'session', { state, code: 'fake-code' }, options.stillAdmin ?? admin);
    assert.notEqual(result, 'connected');
    assert.equal(fs.existsSync(file), false);
  }
});

test('Removing Gmail invalidates any in-flight authorization', async (t) => {
  const { file, client, start } = fixture(t);
  const state = start().searchParams.get('state');
  const result = client.finish(origin, 'session', { state, code: 'fake-code' }, admin);
  client.disconnect();
  assert.equal(await result, 'expired');
  assert.equal(fs.existsSync(file), false);
});
