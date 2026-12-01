import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkGmailPlugin } from '../lib/gmail-plugin.mjs';

test('Gmail checks only the Inbox label and returns no mailbox data', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-gmail-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'codex');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const readline = require('node:readline');
assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://']);
let requests = 0;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const x = JSON.parse(line);
  if (x.method === 'initialized') return;
  const method = ['initialize', 'thread/start', 'mcpServer/tool/call'][requests++];
  assert.equal(x.method, method);
  let result = {};
  if (method === 'thread/start') {
    assert.equal(x.params.ephemeral, true);
    assert.equal(x.params.sandbox, 'read-only');
    result = { thread: { id: 'ephemeral-thread' } };
  }
  if (method === 'mcpServer/tool/call') {
    assert.deepEqual(x.params, {
      threadId: 'ephemeral-thread', server: 'codex_apps', tool: 'gmail.list_labels',
      arguments: { label_names: ['INBOX'] },
    });
    const response = process.env.FIXTURE_RESULT;
    result = {
      isError: response === 'error',
      structuredContent: { labels: [{ id: response === 'missing' ? 'OTHER' : 'INBOX', name: 'fixture' }] },
    };
  }
  console.log(JSON.stringify({ id: x.id, result }));
});
`, { mode: 0o700 });
  for (const [response, ok] of [['inbox', true], ['missing', false], ['error', false]]) {
    const result = await checkGmailPlugin(bin, { ...process.env, FIXTURE_RESULT: response });
    assert.deepEqual(result, { ok });
  }
});
