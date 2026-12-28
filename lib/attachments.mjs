// Report screenshots live on GitHub itself, as attachments of the repo under
// test (the endpoint `gh pr comment --attach` uses). On a private repo only
// people who can read the repo see them.
//
// The endpoint refuses GitHub App tokens, the App's own (ghs_) and a person's
// sign-in through the App (ghu_), with a 404. It takes a person's own token,
// so the App and collaborator tokens the rest of Miu writes with are not used
// here. Tokens are never logged.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readSecret } from './connections.mjs';
import { rest, validRepo } from './github.mjs';

const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX = 10 * 1024 * 1024; // GitHub's limit for an image
const ASSET = /^https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]{36}$/;
export const isAttachment = (u) => typeof u === 'string' && ASSET.test(u);

let ghToken; // undefined: not looked up yet; null: none
export function uploadToken() {
  const own = [readSecret('github', 'token'), process.env.GITHUB_TOKEN, readSecret('github', 'pushToken')].find((t) => t && !/^gh[su]_/.test(t));
  if (own) return own;
  if (ghToken === undefined) {
    try { ghToken = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim() || null; }
    catch { ghToken = null; }
  }
  return ghToken;
}
export const NO_TOKEN = "no personal GitHub token is saved, and GitHub takes no images from an App";

const ids = new Map(); // repo -> numeric id
async function repoId(repo) {
  if (!validRepo(repo)) throw new Error('not a repo name');
  if (!ids.has(repo)) ids.set(repo, (await rest('GET', `repos/${repo}`)).id);
  return ids.get(repo);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const done = new Map(); // file -> promise of its URL: a report shows one image in several places

// Upload one image; returns the URL to put in the markdown.
export function uploadImage(file, repo) {
  const key = `${repo} ${path.resolve(file)}`;
  if (!done.has(key)) done.set(key, send(file, repo).catch((e) => { done.delete(key); throw e; }));
  return done.get(key);
}

async function send(file, repo) {
  const token = uploadToken();
  if (!token) throw new Error(NO_TOKEN);
  const type = TYPES[path.extname(file).toLowerCase()];
  if (!type) throw new Error(`not an image GitHub takes: ${path.basename(file)}`);
  const body = fs.readFileSync(file);
  if (body.length > MAX) throw new Error(`${path.basename(file)} is over GitHub's 10 MB limit`);
  const q = new URLSearchParams({ name: path.basename(file), content_type: type, repository_id: String(await repoId(repo)) });
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(`https://uploads.github.com/user-attachments/assets?${q}`, {
        method: 'POST', body, signal: AbortSignal.timeout(60000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/octet-stream', 'User-Agent': 'miu' },
      });
    } catch (e) {
      if (attempt < 3) { await sleep(2000 * attempt); continue; }
      throw new Error(`GitHub image upload: ${e.message}`);
    }
    if (attempt < 3 && (res.status === 429 || res.status >= 502)) { await sleep(Math.min(30, Number(res.headers.get('retry-after')) || 2 * attempt) * 1000); continue; }
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub image upload: HTTP ${res.status}${res.status === 404 ? ' (the token needs write access to the repo)' : ''} ${text.slice(0, 160)}`);
    const { url } = JSON.parse(text);
    if (!isAttachment(url)) throw new Error('GitHub image upload: no attachment URL in the answer');
    return url;
  }
}

// An uploaded image's bytes, for the dashboard: a browser shows a private
// repo's attachment only inside GitHub. { type, body }, or null.
export async function fetchImage(url) {
  const token = uploadToken();
  if (!isAttachment(url) || !token) return null;
  // fetch drops the Authorization header when GitHub redirects to its storage.
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'miu' }, signal: AbortSignal.timeout(30000) });
  const type = (res.headers.get('content-type') ?? '').split(';')[0];
  if (!res.ok || !Object.values(TYPES).includes(type)) return null;
  return { type, body: Buffer.from(await res.arrayBuffer()) };
}
