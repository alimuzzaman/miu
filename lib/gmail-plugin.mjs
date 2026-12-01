import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const MAX_RESPONSE_BYTES = 1024 * 1024;

function includesInbox(value) {
  if (Array.isArray(value)) return value.some(includesInbox);
  if (!value || typeof value !== 'object') return false;
  if (value.id === 'INBOX') return true;
  return Object.values(value).some(includesInbox);
}

// Internal caller. Never expose this interface to dashboards or QA agents.
export async function withGmailPlugin(bin, env, use, { timeoutMs = 25000 } = {}) {
  if (!bin) throw new Error('Codex is unavailable');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-gmail-check-'));
  const child = spawn(bin, ['app-server', '--listen', 'stdio://'], {
    cwd, env, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const quiet = () => {};
  child.on('error', quiet);
  child.stdin.on('error', quiet);
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  let size = 0;
  child.stdout.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) child.kill('SIGKILL');
  });

  let id = 0;
  const next = lines[Symbol.asyncIterator]();
  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  async function request(method, params) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    for (let item = await next.next(); !item.done; item = await next.next()) {
      const message = JSON.parse(item.value);
      if (message.id !== requestId) {
        // This check has no reason to answer an approval or an elicitation.
        if (message.id !== undefined && message.method) throw new Error('Unexpected server request');
        continue;
      }
      if (message.error) throw new Error('Codex app-server request failed');
      return message.result;
    }
    throw new Error('Codex app-server closed');
  }

  try {
    await request('initialize', {
      clientInfo: { name: 'miu-gmail-check', version: '1' },
      capabilities: { experimentalApi: true },
    });
    send({ method: 'initialized' });
    const opened = await request('thread/start', {
      cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
    });
    return await use(async (tool, args) => {
      const result = await request('mcpServer/tool/call', {
        threadId: opened.thread.id, server: 'codex_apps', tool, arguments: args,
      });
      if (!result || result.isError || size > MAX_RESPONSE_BYTES) throw new Error('Gmail tool failed');
      if (result.structuredContent != null) return result.structuredContent;
      for (const item of result.content ?? []) {
        if (item?.type !== 'text') continue;
        try { return JSON.parse(item.text); } catch { /* The tool may return a plain-text error. */ }
      }
      throw new Error('Gmail response is unavailable');
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.destroy();
    child.kill('SIGKILL');
    await closed;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// The dashboard check has no caller-supplied arguments and returns status only.
export async function checkGmailPlugin(bin, env, options) {
  try {
    return await withGmailPlugin(bin, env, async (call) => ({
      ok: includesInbox(await call('gmail.list_labels', { label_names: ['INBOX'] })),
    }), options);
  } catch {
    return { ok: false };
  }
}
