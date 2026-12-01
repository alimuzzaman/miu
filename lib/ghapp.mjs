// Miu's own GitHub identity: a GitHub App, so comments, labels and statuses
// show as "Miu [bot]" instead of the person whose gh login runs the harness.
//
// The App is made once from the dashboard (/github-app) with GitHub's manifest
// flow; its id and private key are kept outside the repo, in
// ~/.config/miu/github-app.json (mode 600). An installation token lasts an
// hour, so it is minted before each write phase. Until the App is installed on
// the owner of the profiles' repos, Miu falls back to the local gh login.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { project, profiles } from './project.mjs';

export const APP_FILE = process.env.MIU_APP_FILE ?? path.join(os.homedir(), '.config', 'miu', 'github-app.json');
// The account the App is installed on: the owner of the repos Miu tests, or,
// before any repo has a profile, the account the App was first installed on.
export const owner = () => project().owner ?? readApp()?.account ?? null;
const repoNames = () => profiles().filter((p) => p.repo.split('/')[0].toLowerCase() === String(owner()).toLowerCase()).map((p) => p.repo.split('/')[1]);

// What the App may do: write comments, labels and statuses, read code. It
// cannot push, merge or approve.
export function manifest(redirectUrl) {
  return {
    // App names are unique on GitHub, so each Miu's carries its owner.
    name: `Miu ${owner() ?? ''}`.trim().slice(0, 34),
    url: 'https://github.com/akashmdiu/miu',
    description: 'Tests pull requests in a real environment: reproduces each claim on the base branch, checks it on the pull request, and reports with evidence.',
    redirect_url: redirectUrl,
    public: true, // only a public App can be installed on an org it does not belong to
    default_permissions: { issues: 'write', pull_requests: 'write', statuses: 'write', contents: 'read', metadata: 'read' },
    default_events: [],
    hook_attributes: { url: 'https://example.invalid/miu-no-webhook', active: false },
  };
}

export function readApp() {
  try { return JSON.parse(fs.readFileSync(APP_FILE, 'utf8')); } catch { return null; }
}

// GitHub hands the App's credentials back once, for the code in the redirect.
export async function convertManifest(code) {
  const res = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'miu' } });
  if (!res.ok) throw new Error(`GitHub refused the App code: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const a = await res.json();
  const keep = { id: a.id, slug: a.slug, name: a.name, owner: a.owner?.login, html_url: a.html_url, client_id: a.client_id, pem: a.pem, created_at: new Date().toISOString() };
  fs.mkdirSync(path.dirname(APP_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(APP_FILE, JSON.stringify(keep, null, 2), { mode: 0o600 });
  return keep;
}

const b64url = (b) => Buffer.from(b).toString('base64url');
function appJwt(app) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(app.id) }));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), app.pem).toString('base64url');
  return `${head}.${body}.${sig}`;
}

async function api(pathname, { method = 'GET', token, jwt } = {}) {
  // Every call has a deadline: a CI run waits on the installation lookup.
  const res = await fetch(`https://api.github.com${pathname}`, { method, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'miu', Authorization: jwt ? `Bearer ${jwt}` : `token ${token}` }, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub ${method} ${pathname}: HTTP ${res.status} ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

// Where the App stands: not made, made but not installed on the org, or ready.
export async function appStatus() {
  const app = readApp();
  if (!app) return { state: 'none' };
  const base = { slug: app.slug, name: app.name, owner: app.owner, settingsUrl: `https://github.com/settings/apps/${app.slug}`, installUrl: `https://github.com/apps/${app.slug}/installations/new` };
  try {
    const installs = await api('/app/installations', { jwt: appJwt(app) });
    if (!owner() && installs[0]?.account?.login) {
      fs.writeFileSync(APP_FILE, JSON.stringify({ ...app, account: installs[0].account.login }, null, 2), { mode: 0o600 });
    }
    const org = installs.find((i) => i.account?.login?.toLowerCase() === String(owner()).toLowerCase());
    if (!org) return { ...base, state: 'not_installed' };
    const tok = await api(`/app/installations/${org.id}/access_tokens`, { method: 'POST', jwt: appJwt(app) });
    const repos = (await api('/installation/repositories?per_page=100', { token: tok.token })).repositories.map((r) => r.name);
    const missing = repoNames().filter((r) => !repos.includes(r));
    return { ...base, state: missing.length ? 'partial' : 'ready', installationId: org.id, repos, missing };
  } catch (e) {
    return { ...base, state: 'error', error: e.message };
  }
}

// Installation tokens, one per owner (org), cached until 15 minutes before
// they expire. null when the App is not set up or not installed there.
const tokens = new Map();
export async function verifyAppSlug(slug) {
  const app = readApp();
  if (!app || app.slug !== slug) throw new Error(`Configure GitHub App ${slug} for this run.`);
  const actual = await api('/app', { jwt: appJwt(app) });
  if (actual.slug !== slug || actual.id !== app.id) throw new Error(`GitHub did not verify App ${slug}.`);
  return actual.id;
}
export async function installationToken(owner, { requiredAppId } = {}) {
  const app = readApp();
  if (!app || !owner || (requiredAppId !== undefined && app.id !== requiredAppId)) return null;
  const cacheKey = `${app.id}:${owner.toLowerCase()}`;
  const hit = tokens.get(cacheKey);
  if (hit && Date.parse(hit.expires_at) - Date.now() > 15 * 60 * 1000) return hit.token;
  const installs = await api('/app/installations', { jwt: appJwt(app) });
  const inst = installs.find((i) => i.account?.login?.toLowerCase() === owner.toLowerCase());
  if (!inst) return null;
  const t = await api(`/app/installations/${inst.id}/access_tokens`, { method: 'POST', jwt: appJwt(app) });
  tokens.set(cacheKey, t);
  return t.token;
}

// A token for one CI run, which the pull request's code can read: read-only
// (contents), for the named repos of one owner and no others, never cached,
// with GitHub's own one-hour expiry. names are repo names without the owner;
// publicRepos (owner/name of other owners) must be readable with it.
// permissions: contents read, or metadata read when only publicRepos are read.
// { token, expiresAt } (GitHub's expires_at, as ms) or { missing: ['owner/name' the run cannot reach] }.
export async function ciRepoToken(owner, names, { app = readApp(), publicRepos = [], permissions = { contents: 'read' } } = {}) {
  const full = (n) => `${owner}/${n}`;
  // GitHub reads no list as every repository of the installation.
  if (!Array.isArray(names) || !names.length) throw new Error('a CI token needs at least one repository');
  if (!app) return { missing: names.map(full) };
  const jwt = appJwt(app);
  const installs = await api('/app/installations?per_page=100', { jwt });
  const inst = installs.find((i) => i.account?.login?.toLowerCase() === String(owner).toLowerCase());
  if (!inst) return { missing: names.map(full) };
  const res = await fetch(`https://api.github.com/app/installations/${inst.id}/access_tokens`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'miu', Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repositories: names, permissions }),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  if (res.ok) {
    const { token, expires_at: expires } = JSON.parse(text);
    // The caller owns the token only once it is returned; until then any failure revokes it.
    let handed = false;
    try {
      const unreadable = [];
      for (const r of publicRepos) {
        const got = await fetch(`https://api.github.com/repos/${r}`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'miu', Authorization: `token ${token}` }, signal: AbortSignal.timeout(30000) });
        if (!got.ok) unreadable.push(r);
      }
      if (unreadable.length) return { missing: unreadable };
      handed = true;
      return { token, expiresAt: Date.parse(expires) };
    } finally {
      if (!handed) await revokeSurely(token, 'a CI token that was not handed out');
    }
  }
  // 422: a repo the installation does not cover. Which ones, from its list.
  if (res.status !== 422) throw new Error(`GitHub POST /app/installations/${inst.id}/access_tokens: HTTP ${res.status} ${text.slice(0, 160)}`);
  // Only to list the installation's repositories: metadata, nothing else.
  const listRes = await fetch(`https://api.github.com/app/installations/${inst.id}/access_tokens`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'miu', Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { metadata: 'read' } }),
    signal: AbortSignal.timeout(60000),
  });
  if (!listRes.ok) throw new Error(`GitHub POST /app/installations/${inst.id}/access_tokens: HTTP ${listRes.status}`);
  const all = await listRes.json();
  const have = new Set();
  try {
    for (let page = 1; page <= 10; page++) {
      const list = (await api(`/installation/repositories?per_page=100&page=${page}`, { token: all.token })).repositories ?? [];
      for (const r of list) have.add(r.name.toLowerCase());
      if (list.length < 100) break;
    }
  } finally { await revokeSurely(all.token, 'the token that listed the installation'); }
  const missing = names.filter((n) => !have.has(n.toLowerCase()));
  return { missing: (missing.length ? missing : names).map(full) };
}

// revokeToken, tried three times; a failure is logged without the token,
// which then still expires within the hour. Never throws.
export async function revokeSurely(token, what = 'a CI token') {
  for (let i = 0; i < 3; i++) if (await revokeToken(token).then(() => true, () => false)) return true;
  console.error(`github: could not revoke ${what}; it expires within the hour`);
  return false;
}

// Ends an installation token before its hour is up.
export async function revokeToken(token) {
  const res = await fetch('https://api.github.com/installation/token', { method: 'DELETE', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'miu', Authorization: `token ${token}` }, signal: AbortSignal.timeout(30000) });
  if (!res.ok && res.status !== 401) throw new Error(`GitHub DELETE /installation/token: HTTP ${res.status}`);
}

// Ends an installation token and says whether GitHub confirmed it: true when
// the DELETE gives 204, or when a call with the token then gives 401 (it was
// already revoked, by the CI worker for one). Anything else (an error, a
// timeout, another status) is false. Never throws.
export async function revokeConfirmed(token) {
  const call = (method, url) => fetch(url, { method, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'miu', Authorization: `token ${token}` }, signal: AbortSignal.timeout(30000) }).then((r) => r.status, () => 0);
  if (await call('DELETE', 'https://api.github.com/installation/token') === 204) return true;
  return await call('GET', 'https://api.github.com/installation/repositories?per_page=1') === 401;
}

// Runs fn with whether GitHub writes go out as the App. The GitHub client
// picks the App token on its own; nothing here changes the environment.
export async function withAppToken(fn, log = () => {}) {
  const asApp = !!(await installationToken(owner()).catch(() => null));
  if (!asApp && readApp()) log(`github: the App is not installed on ${owner()} yet, writing with the fallback token`);
  return fn(asApp);
}
