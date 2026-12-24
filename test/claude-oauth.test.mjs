import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'sk-ant-oat01-' + 'Ab3_-'.repeat(19);

// A stand-in for `claude setup-token`: a link, a wait for the code, then the
// token and, as the real CLI draws it, the next line with cursor moves for spaces.
const fake = (dir) => {
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, `#!/usr/bin/env python3
import sys
sys.stdout.write('\\x1b]8;;https://claude.example/oauth?x=1\\x07Open\\x1b]8;;\\x07\\r\\n'); sys.stdout.flush()
sys.stdin.readline()
sys.stdout.write('\\x1b[32m${TOKEN}\\x1b[0m\\r\\n\\r\\nStore\\x1b[1Cthis\\x1b[1Ctoken\\x1b[1Csecurely.\\r\\n'); sys.stdout.flush()
sys.stdin.readline()
`, { mode: 0o755 });
  return file;
};

test('the sign-in hands back the token alone, without the text drawn after it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-oauth-'));
  try {
    const child = spawn('python3', [path.join(ROOT, 'lib/claude-oauth.py'), fake(dir)], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = [];
    const done = new Promise((resolve) => child.on('close', resolve));
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        const o = JSON.parse(buf.slice(0, i));
        lines.push(o);
        if (o.url) child.stdin.write(JSON.stringify({ code: 'abcdefghij1234567890#state' }) + '\n');
      }
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    await done;
    clearTimeout(timer);
    assert.equal(lines[0].url, 'https://claude.example/oauth?x=1');
    assert.deepEqual(lines.at(-1), { token: TOKEN });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
