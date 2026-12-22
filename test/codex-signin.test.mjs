// Two runs beside each other, each with its own copy of Miu's ChatGPT sign-in:
// the newest one is what stays, whichever run ends last.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LIB = fileURLToPath(new URL('../lib/codex.mjs', import.meta.url));

test('two runs that both renewed the sign-in leave the newest one, and no log shows it', { timeout: 30000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-signin-'));
  const auth = (token, at) => JSON.stringify({ tokens: { access_token: token }, last_refresh: at });
  const script = (name, body) => fs.writeFileSync(path.join(tmp, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const saved = path.join(tmp, 'home/auth.json');
  // sudo runs the agent's command as given; Codex renews its copy ($NEW) and ends when it is told to.
  script('sudo', 'shift 5\nexec "$@"');
  script('codex', `[ "$1" = --version ] && exit
printf '%s' "$NEW" > "$CODEX_HOME/auth.json"
touch ${tmp}/$NAME.ready
while [ ! -e ${tmp}/$NAME.end ]; do sleep 0.05; done`);
  const run = (name, fresh) => {
    fs.mkdirSync(path.join(tmp, name));
    const code = `const { runCodex } = await import(${JSON.stringify(LIB)});
      await runCodex({ prompt: 'x', runDir: ${JSON.stringify(path.join(tmp, name))}, model: 'm', env: { ...process.env, CODEX_HOME: ${JSON.stringify(path.dirname(saved))} }, maxTurns: 1, timeoutMin: 1, log: console.log });`;
    const c = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, PATH: `${tmp}:${process.env.PATH}`, NAME: name, NEW: fresh, MIU_AGENT_USER: 'agent', MIU_AGENT_CODEX: path.join(tmp, 'codex'), MIU_AGENT_CODEX_DIR: path.join(tmp, 'copies') }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; for (const o of [c.stdout, c.stderr]) o.on('data', (d) => { out += d; });
    return { ended: new Promise((r) => c.on('close', () => r(out))), end: () => fs.writeFileSync(path.join(tmp, `${name}.end`), '') };
  };
  const ready = async (name) => { while (!fs.existsSync(path.join(tmp, `${name}.ready`))) await new Promise((r) => setTimeout(r, 50)); };
  try {
    fs.mkdirSync(path.dirname(saved));
    for (const [first, second, stays] of [['newer', 'older', 'newer'], ['older', 'newer', 'newer']]) {
      fs.writeFileSync(saved, auth('SECRET-start', '2026-12-01T00:00:00Z'));
      const at = { older: auth('SECRET-older', '2026-12-02T00:00:00Z'), newer: auth('SECRET-newer', '2026-12-02T00:05:00Z') };
      const a = run(`${first}-1${stays}${second}`, at[first]), b = run(`${second}-2${stays}${first}`, at[second]);
      await ready(`${first}-1${stays}${second}`); await ready(`${second}-2${stays}${first}`);
      a.end(); let out = await a.ended;
      assert.equal(fs.readFileSync(saved, 'utf8'), at[first]);
      b.end(); out += await b.ended;
      assert.equal(fs.readFileSync(saved, 'utf8'), at[stays], `${first} ended first`);
      assert.match(out, /kept the refreshed ChatGPT sign-in/);
      assert.doesNotMatch(out, /SECRET/);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
