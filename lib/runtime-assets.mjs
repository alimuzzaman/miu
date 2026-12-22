import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkEnv } from './worktrees.mjs';
import { runFastCommand } from './fastchecks.mjs';

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

export const hasRuntimeBuild = (profile) => profile?.kind === 'wp-plugin'
  && profile.fast_checks?.some((check) => !check.sandbox_ci && check.cmd === 'npm run build');

export async function buildRuntimeAssets(dir, freeDir, { env = process.env, run = (check, cwd, vars, inBox) => runFastCommand(check, cwd, vars, undefined, inBox), box = null } = {}) {
  const names = ['admin.js', 'admin.css'];
  if (fs.existsSync(path.join(dir, 'public/theme.css'))) names.push('theme.css');
  const assets = path.join(dir, 'assets');
  const checkDir = () => {
    const entry = fs.lstatSync(assets, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error('assets must be a directory in the checkout');
  };
  checkDir();
  // Remove shipped copies so a build that emits nothing cannot pass.
  for (const name of names) fs.rmSync(path.join(assets, name), { force: true });
  // In its box (lib/checkbox.mjs), from the checkout as it is now, and back.
  box?.send();
  const build = box ? { done: () => {} } : checkEnv({ HOME: env.HOME, PATH: `${path.dirname(process.execPath)}:${env.PATH ?? ''}`, XSPEED_DIR: freeDir ?? '' });
  try {
    const result = await run({ cmd: 'npm run build' }, dir, build.env, box && { ...box, env: { XSPEED_DIR: freeDir ?? '' }, reads: [freeDir] });
    if (result.notRun) throw new Error(`npm run build did not run: ${result.notRun}`);
    if (result.status !== 0) {
      const error = new Error(`npm run build failed (${result.timeoutSeconds ? `timeout after ${result.timeoutSeconds}s` : `exit ${result.status}`})`);
      error.buildResult = result;
      throw error;
    }
    box?.take(['assets']);
    checkDir();
    return Object.fromEntries(names.map((name) => {
      const file = path.join(assets, name);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`build did not write assets/${name}`);
      const bytes = fs.readFileSync(file);
      if (!bytes.length) throw new Error(`build wrote empty assets/${name}`);
      return [name, { sha256: digest(bytes), size: bytes.length, mtime: Math.floor(fs.statSync(file).mtimeMs / 1000) }];
    }));
  } finally {
    build.done();
  }
}

export async function verifyRuntimeAssets(get, slug, version, assets) {
  for (const [name, { sha256, size, mtime }] of Object.entries(assets)) {
    const bytes = await get(`/wp-content/plugins/${encodeURIComponent(slug)}/assets/${name}?ver=${encodeURIComponent(`${version}.${mtime}`)}`, size);
    if (digest(bytes) !== sha256) throw new Error(`served ${slug}/assets/${name} does not match the runtime build`);
  }
}
