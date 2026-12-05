import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRuntimeAssets, hasRuntimeBuild, verifyRuntimeAssets } from '../lib/runtime-assets.mjs';

test('Rex verifies fresh PR and dev asset bytes against their own builds', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-assets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const side of ['pr', 'dev']) {
    const dir = path.join(root, side, 'xspeed-pro');
    const free = path.join(root, side, 'xspeed');
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'public'));
    fs.writeFileSync(path.join(dir, 'public/theme.css'), 'source');
    fs.writeFileSync(path.join(dir, 'assets/admin.js'), 'shipped');
    const assets = await buildRuntimeAssets(dir, free, { env: { ...process.env, SOME_TOKEN: 'fixture' }, run: async (check, cwd, env) => {
      assert.equal(check.cmd, 'npm run build');
      assert.equal(cwd, dir);
      assert.equal(env.XSPEED_DIR, free);
      assert.equal(env.SOME_TOKEN, undefined);
      assert.equal(fs.existsSync(path.join(cwd, 'assets/admin.js')), false);
      for (const file of ['admin.js', 'admin.css', 'theme.css']) fs.writeFileSync(path.join(cwd, 'assets', file), `${side} ${file}`);
      return { status: 0 };
    } });
    const read = async (url, size) => {
      assert.match(url, /^\/wp-content\/plugins\/xspeed-pro\/assets\//);
      const name = path.basename(url.split('?')[0]);
      assert.equal(url.split('?')[1], `ver=1.2.${assets[name].mtime}`);
      const bytes = fs.readFileSync(path.join(dir, 'assets', name));
      assert.equal(bytes.length, size);
      return bytes;
    };
    await verifyRuntimeAssets(read, 'xspeed-pro', '1.2', assets);
    await assert.rejects(verifyRuntimeAssets(async () => Buffer.from('committed bundle'), 'xspeed-pro', '1.2', assets), /does not match/);
    await assert.rejects(buildRuntimeAssets(dir, free, { run: async () => ({ status: 0 }) }), /did not write assets\/admin.js/);
  }
  assert.equal(hasRuntimeBuild({ kind: 'wp-plugin', fast_checks: [{ cmd: 'npm run build' }] }), true);
  assert.equal(hasRuntimeBuild({ kind: 'hub', fast_checks: [{ cmd: 'npm run build' }] }), false);
});
