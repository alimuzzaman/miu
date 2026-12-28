import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const secrets = {};
mock.module(new URL('../lib/connections.mjs', import.meta.url).href, { namedExports: { readSecret: (e, k) => secrets[`${e}:${k}`] ?? null } });
mock.module(new URL('../lib/github.mjs', import.meta.url).href, { namedExports: { validRepo: (r) => /^[\w.-]+\/[\w.-]+$/.test(r), rest: async () => ({ id: 42 }) } });
delete process.env.GITHUB_TOKEN;
const { uploadImage, uploadToken, isAttachment, fetchImage } = await import('../lib/attachments.mjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-att-'));
const file = (n, size = 4) => { const p = path.join(dir, n); fs.writeFileSync(p, Buffer.alloc(size)); return p; };
const URL_OK = 'https://github.com/user-attachments/assets/23457b38-f08a-4f4f-b2a4-7c10254b93cf';
let calls, answers;
globalThis.fetch = async (url, opts = {}) => { calls.push({ url: String(url), opts }); return answers.shift() ?? Response.json({ url: URL_OK }, { status: 201 }); };
beforeEach(() => { calls = []; answers = []; secrets['github:token'] = 'gho_person'; });

test('an App token is never used to upload, a person\'s is', () => {
  process.env.GITHUB_TOKEN = 'ghs_app';
  assert.equal(uploadToken(), 'gho_person');
  secrets['github:token'] = null; secrets['github:pushToken'] = 'ghp_push';
  assert.equal(uploadToken(), 'ghp_push');
  delete secrets['github:pushToken']; delete process.env.GITHUB_TOKEN;
});

test('an image is sent once per repo, with its name, type and repo id', async () => {
  const f = file('ev-001.png');
  const [a, b] = await Promise.all([uploadImage(f, 'acme/shop'), uploadImage(f, 'acme/shop')]);
  assert.equal(a, URL_OK); assert.equal(b, URL_OK);
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(u.host, 'uploads.github.com');
  assert.deepEqual(Object.fromEntries(u.searchParams), { name: 'ev-001.png', content_type: 'image/png', repository_id: '42' });
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer gho_person');
});

test('a failed upload throws without the token, and can be tried again', async () => {
  const f = file('ev-002.png');
  answers = [new Response('{"message":"Not Found"}', { status: 404 })];
  await assert.rejects(uploadImage(f, 'acme/shop'), (e) => /HTTP 404/.test(e.message) && !/gho_/.test(e.message));
  assert.equal(await uploadImage(f, 'acme/shop'), URL_OK);
});

test('a rate limit is waited out', async () => {
  answers = [new Response('', { status: 429, headers: { 'retry-after': '1' } })];
  assert.equal(await uploadImage(file('ev-003.png'), 'acme/shop'), URL_OK);
  assert.equal(calls.length, 2);
});

test('what GitHub would refuse is not sent', async () => {
  await assert.rejects(uploadImage(file('log.txt'), 'acme/shop'), /not an image/);
  await assert.rejects(uploadImage(file('big.png', 10 * 1024 * 1024 + 1), 'acme/shop'), /10 MB/);
  assert.equal(calls.length, 0);
});

test('only GitHub attachment addresses get the token on a read', async () => {
  assert.equal(isAttachment(URL_OK), true);
  for (const u of ['https://res.cloudinary.com/x/a.png', `${URL_OK}/../x`, 'https://github.com.evil.test/user-attachments/assets/23457b38-f08a-4f4f-b2a4-7c10254b93cf', null]) {
    assert.equal(isAttachment(u), false); assert.equal(await fetchImage(u), null);
  }
  assert.equal(calls.length, 0);
  answers = [new Response('<html>', { headers: { 'content-type': 'text/html' } })];
  assert.equal(await fetchImage(URL_OK), null);
  answers = [new Response('png', { headers: { 'content-type': 'image/png' } })];
  assert.equal((await fetchImage(URL_OK)).type, 'image/png');
});
