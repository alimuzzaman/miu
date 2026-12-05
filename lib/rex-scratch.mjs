import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 30000 });

export function scratchReceipt(output) {
  try {
    const text = Array.isArray(output) ? output.find((row) => row.type === 'text')?.text : output;
    const { id, domain } = typeof text === 'string' ? JSON.parse(text) : text;
    if (/^[a-f0-9-]{36}$/.test(id) && /^[a-z0-9-]+\.scratch\.[a-z0-9.-]+$/.test(domain)) return { id, domain };
  } catch { /* An unsuccessful create has no site receipt. */ }
  return null;
}

function worktreeMarker(dir) {
  const file = path.join(dir, '.git');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4096) return null;
  const marker = fs.readFileSync(file, 'utf8').trim().match(/^gitdir: (.+)$/);
  return marker ? path.resolve(dir, marker[1]) : null;
}

export function releaseScratchWorktrees(site, repos, retained) {
  const root = fs.realpathSync(site.path);
  if (site.origin !== 'agent' || root !== site.path || path.basename(root) !== site.domain) {
    throw new Error('RexEnv scratch docroot could not be verified');
  }
  if (process.platform === 'linux') {
    const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n')
      .map((line) => line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
    if (mounts.some((mount) => mount === root || mount.startsWith(root + path.sep))) {
      throw new Error('Scratch docroot has a filesystem mount');
    }
  }
  const retain = (name) => {
    fs.mkdirSync(retained, { recursive: true, mode: 0o700 });
    return path.join(fs.mkdtempSync(path.join(retained, 'worktree-')), name);
  };
  for (const repo of repos) {
    const prefix = 'worktree ';
    const worktrees = git(repo, ['worktree', 'list', '--porcelain', '-z']).split('\0')
      .filter((record) => record.startsWith(prefix)).map((record) => record.slice(prefix.length));
    for (const worktree of worktrees.filter((p) => p.startsWith(root + path.sep))) {
      if (fs.realpathSync(worktree) !== worktree) throw new Error('Scratch worktree path changed');
      git(repo, ['worktree', 'move', '--', worktree, retain(path.basename(worktree))]);
    }
    // Rex package copies can include the source checkout's .git file.
    // Move only that copy, leaving Git's registered checkout in place.
    const slug = path.basename(repo, '.git');
    const copy = path.join(root, 'wp-content', 'plugins', slug);
    if (fs.lstatSync(copy, { throwIfNoEntry: false })?.isDirectory() && fs.realpathSync(copy) === copy) {
      const marker = worktreeMarker(copy);
      if (marker?.startsWith(path.join(repo, 'worktrees') + path.sep)
        && worktrees.some((p) => !p.startsWith(root + path.sep) && worktreeMarker(p) === marker)) {
        const saved = retain(slug);
        fs.renameSync(copy, saved);
        fs.renameSync(path.join(saved, '.git'), path.join(path.dirname(saved), 'copied-git-marker'));
      }
    }
  }
}

export async function deleteRexScratch(rex, receipt, repos, retained) {
  const detail = JSON.parse(execFileSync(process.env.QA_REX_BIN ?? 'rex', ['--json', 'site', 'info', receipt.domain], {
    encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  if (detail.site?.id !== receipt.id || detail.site.domain !== receipt.domain) {
    throw new Error('RexEnv scratch identity changed');
  }
  releaseScratchWorktrees(detail.site, repos, retained);
  const result = await rex.call('scratch_delete_site', { site_id: receipt.id });
  if (result.deleted !== true) throw new Error('RexEnv did not confirm scratch deletion');
}
