// Two QA sites in rexenv that stay up between runs, so a test starts at once:
//   qa-pr.rex    runs the pull request's code
//   qa-dev.rex   runs the base branch, for the "before" half of each claim
//   qa-fix.rex   runs a fix in progress (bin/qa-fix), so fixing never takes
//                a site a test is using
//
// Their plugin folders are symlinks into the git worktrees (lib/worktrees.mjs),
// so moving a worktree to another commit changes what the site runs. A clean
// database snapshot is taken once per site; reset() puts it back and removes
// what a test leaves on disk (drop-ins, cache folders), in about a second.
//
//   node lib/warmsites.mjs reset pr|dev|fix     clean state for the next combo
//   node lib/warmsites.mjs login pr|dev|fix     one-time wp-admin sign-in link
//   node lib/warmsites.mjs info             ids, URLs, what each site runs
//   node lib/warmsites.mjs rig|server|move|php ...   the lane's server rig (lib/rig.mjs)
//   node lib/warmsites.mjs job ...          long wp-cli commands as background jobs (lib/wpjob.mjs)
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withRex } from './rexmcp.mjs';
import { loadProvider, NO_LICENSE } from './providers.mjs';
import { codexBinary } from './codex.mjs';
import { authFor, applyAuth } from './connections.mjs';
import { CACHE } from './worktrees.mjs';
import { LANE, siteDomain, plainArgs } from './lane.mjs';
import { project } from './project.mjs';
import { makeRig, QA_PHP, QA_PHP_VERSIONS } from './rig.mjs';
import { makeJobs } from './wpjob.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SITES = { pr: siteDomain('pr'), dev: siteDomain('dev'), fix: siteDomain('fix') };
const SITES_DIR = process.env.QA_REX_SITES ?? path.join(os.homedir(), 'rexenv', 'Sites');
const SNAP_DIR = path.join(CACHE, 'snapshots');
// The guard the sites run is a copy in the cache, beside the project's hosts:
// Miu's account may not write its own code folder on a server.
const GUARD_SRC = path.join(ROOT, 'env/rexenv/qa-network-guard');
export const GUARD = path.join(CACHE, 'qa-network-guard');

const rexCli = (args) => {
  const r = spawnSync(process.env.QA_REX_BIN ?? 'rex', args, { encoding: 'utf8', timeout: 10 * 60 * 1000 });
  if (r.status !== 0) throw new Error(`rex ${args.join(' ')}: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  return r.stdout;
};

// rexenv's edge can sit off 443 (a server where another web server holds it),
// and then every site URL carries the port. An older rexenv cannot say: 443.
let httpsPort;
const siteUrl = (domain) => {
  if (httpsPort === undefined) { try { httpsPort = Number(rexCli(['config', 'get', 'edge_https_port']).trim()) || 443; } catch { httpsPort = 443; } }
  return httpsPort === 443 ? `https://${domain}` : `https://${domain}:${httpsPort}`;
};

// The lane's server rig: its own nginx, Apache through rexenv, a moved docroot.
export const rig = () => makeRig({ cache: CACHE, sites: { pr: SITES.pr, dev: SITES.dev }, rex: rexCli, sitesDir: SITES_DIR });
// Long wp-cli commands on the lane's sites (lib/wpjob.mjs).
export const jobs = () => makeJobs({ dir: path.join(CACHE, 'jobs'), rex: rexCli, sites: { pr: SITES.pr, dev: SITES.dev }, project: project() });

async function siteRecord(rex, domain) {
  const listed = await rex.call('list_sites');
  return (Array.isArray(listed) ? listed : listed.sites ?? []).find((s) => s.domain === domain) ?? null;
}

async function wp(rex, id, args) {
  const r = await rex.call('site_wp_run', { site_id: id, args });
  // rexenv's wp-cli reports "Could not open input file: <home>/Library/Application"
  // after a rewrite flush (an unquoted path with a space); wp-cli itself said Success.
  const okAnyway = /^Success:/m.test(r.stdout || '') && /Could not open input file/.test(r.stderr || '');
  if (!r.succeeded && !okAnyway) throw new Error(`wp ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout;
}

const pluginsDir = (domain) => path.join(SITES_DIR, domain, 'wp-content', 'plugins');

// Point a site's plugin folders at worktrees (null removes the plugin).
export function mount(which, plugins) {
  const dir = pluginsDir(SITES[which]);
  for (const [slug, target] of Object.entries(plugins)) {
    const link = path.join(dir, slug);
    if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) fs.rmSync(link, { recursive: true, force: true });
    if (target) fs.symlinkSync(target, link);
  }
  // A link left from another checkout path dangles: existsSync is false for it, so check the link itself.
  const guard = path.join(dir, 'qa-network-guard');
  writeGuardHosts();
  let target = null; try { target = fs.readlinkSync(guard); } catch { /* none, or not a link */ }
  if (target !== GUARD) { fs.rmSync(guard, { recursive: true, force: true }); fs.symlinkSync(GUARD, guard); }
}

// The guard plugin and the project's live hosts for it to refuse (project.json).
export function writeGuardHosts() {
  fs.mkdirSync(GUARD, { recursive: true });
  const sync = (f, want) => { let have = null; try { have = fs.readFileSync(f, 'utf8'); } catch { /* first time */ } if (have !== want) fs.writeFileSync(f, want); };
  sync(path.join(GUARD, 'qa-network-guard.php'), fs.readFileSync(path.join(GUARD_SRC, 'qa-network-guard.php'), 'utf8'));
  sync(path.join(GUARD, 'hosts.txt'), project().live_hosts.map((h) => h.replace(/^\*\./, '')).join('\n') + '\n');
}

// Create the sites and their snapshots on first use; later calls only check.
// which: the sites a run needs (a test: pr and dev; a fix: fix).
export async function ensureSites(log = () => {}, wanted = ['pr', 'dev']) {
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  return withRex(async (rex) => {
    const out = {};
    for (const [which, domain] of Object.entries(SITES).filter(([w]) => wanted.includes(w))) {
      let rec = await siteRecord(rex, domain);
      if (!rec) {
        log(`rexenv: creating ${domain}`);
        rexCli(['site', 'create', domain, '--type', 'wordpress', '--php', QA_PHP, '--server', 'nginx', '--db', 'mysql']);
        rec = await siteRecord(rex, domain);
      }
      // A run that ended mid-test can leave the site moved or on Apache; put
      // it back before anything uses its folder.
      if (which !== 'fix') {
        await jobs().clearSite(which);
        rig().restore(which);
      }
      mount(which, {});
      const snap = path.join(SNAP_DIR, `${domain}.sql`);
      if (!fs.existsSync(snap)) {
        // The clean state every combo starts from: WordPress, debug logging,
        // pretty permalinks, and only the network guard active.
        await wp(rex, rec.id, ['config', 'set', 'WP_DEBUG', 'true', '--raw']);
        await wp(rex, rec.id, ['config', 'set', 'WP_DEBUG_LOG', 'true', '--raw']);
        await wp(rex, rec.id, ['config', 'set', 'WP_DEBUG_DISPLAY', 'false', '--raw']);
        await wp(rex, rec.id, ['rewrite', 'structure', '/%postname%/']);
        await wp(rex, rec.id, ['plugin', 'deactivate', '--all']);
        await wp(rex, rec.id, ['plugin', 'activate', 'qa-network-guard']);
        // wp db export needs mysqldump on PATH, which rexenv's wp-cli may not
        // have (it failed for qa-pr-2.rex on a Mac); rexenv's own exporter
        // writes to ~/Downloads and prints the path.
        try { await wp(rex, rec.id, ['db', 'export', snap]); }
        catch (e) {
          // It prints "✓ exported → /Users/…/Downloads/<domain>-db-1.sql".
          const out = (rexCli(['db', 'export', domain]).match(/(\/\S+\.sql)\s*$/m) ?? [])[1];
          if (!out || !fs.existsSync(out)) throw new Error(`could not save a clean snapshot of ${domain}: ${e.message}`);
          fs.copyFileSync(out, snap);
          fs.rmSync(out, { force: true });
        }
        log(`rexenv: clean snapshot saved for ${domain}`);
      }
      out[which] = { id: rec.id, domain, url: siteUrl(domain), snapshot: snap, ...(LANE ? { lane: LANE } : {}) };
    }
    let all = {}; try { all = JSON.parse(fs.readFileSync(path.join(CACHE, 'sites.json'), 'utf8')); } catch { /* first time */ }
    fs.writeFileSync(path.join(CACHE, 'sites.json'), JSON.stringify({ ...all, ...out }, null, 2));
    return out;
  });
}

export function clearImportFixture(domain) {
  const folder = path.join(SITES_DIR, domain, 'wp-content', 'mu-plugins');
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) return;
  const expected = path.join(fs.realpathSync(SITES_DIR), domain, 'wp-content', 'mu-plugins');
  if (!stat.isDirectory() || fs.realpathSync(folder) !== expected) throw new Error(`Unsafe MU plugin folder on ${domain}`);
  fs.rmSync(path.join(folder, 'qa-import-guard.php'), { force: true });
}

// Back to the clean snapshot, and remove what a test can leave on disk.
export async function reset(which) {
  const domain = SITES[which];
  // First a long job still on the site, then the server, the PHP version, the
  // folder and the rig files a test changed: the paths below are the site's
  // own folder in rexenv's Sites.
  const stopped = which === 'fix' ? [] : await jobs().stopSite(which);
  const undone = which === 'fix' ? [] : [...stopped.map((id) => `job ${id}`), ...rig().restore(which)];
  const content = path.join(SITES_DIR, domain, 'wp-content');
  for (const f of ['advanced-cache.php', 'object-cache.php', 'db.php', 'debug.log', 'qa-blocked-http.log']) fs.rmSync(path.join(content, f), { force: true });
  const proj = project();
  for (const d of ['cache', 'upgrade', ...proj.reset_dirs]) fs.rmSync(path.join(content, d), { recursive: true, force: true });
  // The fix site starts each replay from nothing a fix agent left: its probe's
  // setup has to make what the steps need, so Miu can replay it on its own.
  if (which === 'fix') fs.rmSync(path.join(content, 'mu-plugins'), { recursive: true, force: true });
  // This test fixture can deny store requests after its test has ended.
  else clearImportFixture(domain);
  for (const d of fs.existsSync(path.join(content, 'uploads')) ? fs.readdirSync(path.join(content, 'uploads')) : []) {
    if (proj.reset_upload_prefix && d.startsWith(proj.reset_upload_prefix)) fs.rmSync(path.join(content, 'uploads', d), { recursive: true, force: true });
  }
  const out = await withRex(async (rex) => {
    const rec = await siteRecord(rex, domain);
    const snap = path.join(SNAP_DIR, `${domain}.sql`);
    // wp db import fails under rexenv's MySQL 9 client (it rejects SOURCE);
    // rexenv's own importer does the same job in a few hundred milliseconds.
    rexCli(['db', 'import', domain, snap, '--yes']);
    // WP_CACHE is written by the page cache; the snapshot does not cover wp-config.
    await wp(rex, rec.id, ['config', 'delete', 'WP_CACHE']).catch(() => {});
    await wp(rex, rec.id, ['cache', 'flush']).catch(() => {});
    return { domain, id: rec.id, url: siteUrl(domain), ...(undone.length ? { undone } : {}) };
  });
  await webFresh(which);
  return out;
}

// Every lane's sites share one PHP-FPM, and its opcache (revalidate_path off)
// finds a compiled file by the path WordPress includes:
// wp-content/plugins/<slug>/<file>, the same whichever worktree the link points
// at. So after mount() moves a link, the browser keeps getting the old
// worktree's code (a Pro PR's run leaves Free dev on the PR site; the next Free
// PR's wizard then loads dev's assets from a filesystem-path URL and 404s),
// while wp-cli, a new process each time, sees the new code. So reset opcache
// through the web after every reset of the site. opcache_reset() only
// schedules the restart, and refuses while another one (another lane's) is
// pending, so wait until a restart scheduled by this call has run: each worker
// then also drops its realpath cache, so no worker still resolves the old link.
export async function webFresh(which, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), probe = webProbe, timeoutMs = 240000, now = Date.now } = {}) {
  const end = now() + timeoutMs;
  let scheduled = false;
  for (;;) {
    const st = await probe(which, !scheduled);
    if (st.opcache === false) return { opcache: false };
    if (!scheduled) scheduled = st.reset === true;
    else if (!st.pending && !st.in_progress) return { opcache: true, restarted: true };
    if (now() >= end) throw new Error(`PHP's opcache did not ${scheduled ? 'finish its restart' : 'accept a reset'} for ${SITES[which]} in ${Math.round(timeoutMs / 1000)}s`);
    await sleep(500);
  }
}

// A one-off PHP file in the site's docroot, run once through the site's own
// web server (rexenv's edge on this machine), then removed.
// The site's folder as rexenv has it now (a test can move it: lib/rig.mjs).
function docroot(domain) {
  try { return JSON.parse(rexCli(['--json', 'site', 'info', domain])).site.path || path.join(SITES_DIR, domain); } catch { return path.join(SITES_DIR, domain); }
}

async function webProbe(which, reset) {
  const domain = SITES[which];
  const file = `miu-php-${crypto.randomBytes(8).toString('hex')}.php`;
  const full = path.join(docroot(domain), file);
  fs.writeFileSync(full, [
    '<?php',
    "header('Content-Type: application/json');",
    "$st = function_exists('opcache_get_status') ? @opcache_get_status(false) : false;",
    "if (!is_array($st)) { echo json_encode(['opcache' => false]); exit; }",
    `$r = ${reset ? 'opcache_reset()' : 'null'};`,
    '$st = opcache_get_status(false);',
    "echo json_encode(['opcache' => true, 'reset' => $r, 'pending' => !empty($st['restart_pending']), 'in_progress' => !empty($st['restart_in_progress'])]);",
    '',
  ].join('\n'), { mode: 0o644 });
  try {
    return JSON.parse(await rexGet(domain, `/${file}`, 64 * 1024));
  } finally { fs.rmSync(full, { force: true }); }
}

export function rexGet(domain, urlPath, maxBytes) {
  siteUrl(domain);
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port: httpsPort, path: urlPath, servername: domain, headers: { host: httpsPort === 443 ? domain : `${domain}:${httpsPort}` }, rejectUnauthorized: false, timeout: 30000 }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error(`${domain}${urlPath} answered ${res.statusCode}`));
        return;
      }
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) res.destroy(new Error(`${domain}${urlPath} exceeded the expected size`));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error(`${domain} did not answer in 30s`)));
    req.on('error', reject);
    req.end();
  });
}

// wp-config constants that outlive reset() (the snapshot is the database
// only). A value of null removes the constant.
export async function setConstants(which, consts) {
  return withRex(async (rex) => {
    const rec = await siteRecord(rex, SITES[which]);
    for (const [name, value] of Object.entries(consts)) {
      if (value === null) await wp(rex, rec.id, ['config', 'delete', name]).catch(() => {});
      else await wp(rex, rec.id, ['config', 'set', name, String(value), ...(typeof value === 'boolean' || typeof value === 'number' ? ['--raw'] : [])]);
    }
  });
}

export async function loginUrl(which) {
  return withRex(async (rex) => {
    const rec = await siteRecord(rex, SITES[which]);
    return loginLink(await rex.call('wp_user', { site_id: rec.id, action: 'login_url' }));
  });
}

// RexEnv's answer to wp_user login_url, checked here so that a changed answer
// fails now, by name, and never reaches the agent as if it were a link. The
// error names only the keys it saw: a value could be a working link.
export function loginLink(r) {
  const url = r?.result?.loginUrl ?? r?.loginUrl ?? r?.url;
  if (typeof url === 'string' && /^https?:\/\/\S+$/.test(url)) return url;
  const keys = r === null ? 'null' : typeof r === 'object' ? Object.keys(r).join(', ') || 'none' : typeof r;
  throw new Error(`login_url_not_a_link: RexEnv's wp_user login_url answered without a sign-in link (keys: ${keys})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, site, value, ...more] = plainArgs(process.argv.slice(2));
  const shortPhp = cmd === 'php' && QA_PHP_VERSIONS.includes(site) && value === undefined;
  const [which, arg] = shortPhp ? ['pr', site] : [site, value];
  const t0 = Date.now();
  const done = (o) => { console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2)); };
  try {
    if (cmd === 'reset' && SITES[which] && (arg === undefined || (arg === 'licensed' && which !== 'fix' && !more.length))) {
      // A licensed reset activates the add-on's QA licence through the licence
      // provider (lib/providers.mjs), with Miu's Codex sign-in for its mailbox.
      const license = (await loadProvider('license')) ?? NO_LICENSE;
      const connection = () => ({ bin: codexBinary(), env: applyAuth(process.env, authFor('codex', 'plan')) });
      const restore = () => arg === 'licensed' ? license.resetLicensed(CACHE, which, reset, { connection }) : reset(which);
      const result = which !== 'fix' && license.mayNeedCleanup(CACHE) ? await license.withLock(CACHE, restore) : await restore();
      done({ ...result, reset_ms: Date.now() - t0 });
    }
    else if (cmd === 'login' && SITES[which]) done(await loginUrl(which));
    else if (cmd === 'info') done(JSON.parse(fs.readFileSync(path.join(CACHE, 'sites.json'), 'utf8')));
    else if (cmd === 'ensure') done(await ensureSites(console.log, which ? [which] : undefined));
    else if (cmd === 'server' && ['pr', 'dev'].includes(which) && arg) { const r = rig().server(which, arg); await webFresh(which); done(r); }
    else if (cmd === 'move' && ['pr', 'dev'].includes(which) && arg) done(rig().move(which, arg));
    else if (cmd === 'php' && ['pr', 'dev'].includes(which) && !more.length) { const r = rig().php(which, arg); if (arg && r.was !== r.php) await webFresh(which); done(r); }
    else if (cmd === 'job' && which === 'start' && ['pr', 'dev'].includes(arg) && more.length) done(jobs().start(arg, more[0], more.slice(1)));
    else if (cmd === 'job' && ['status', 'stop'].includes(which) && arg && !more.length) done(await jobs()[which](arg));
    else if (cmd === 'job' && which === 'output' && arg && more.length <= 1) { const o = jobs().output(arg, more[0]); process.stdout.write(o.text); if (o.text && !o.text.endsWith('\n')) process.stdout.write('\n'); console.error(`[bytes ${o.from}-${o.to}; next: qasite job output ${arg} ${o.to}]`); }
    else if (cmd === 'job' && which === 'list' && !arg) done(jobs().list());
    else if (cmd === 'rig' && ['start', 'reload', 'stop', 'show', 'default'].includes(which)) done(rig()[which === 'default' ? 'defaults' : which]());
    else if (cmd === 'rig' && which === 'put' && arg) done(rig().put(arg, fs.readFileSync(0, 'utf8')));
    else if (cmd === 'rig' && which === 'rm' && arg) done(rig().rm(arg));
    else { console.error('usage: warmsites.mjs reset|login pr|dev|fix, info, ensure, server pr|dev apache|nginx, move pr|dev <name>|back, php pr|dev [7.4|8.3|8.5], rig start|reload|stop|show|default, rig put|rm <file>, job start pr|dev plugin-check <plugin> [--flag=value ...], job status|output|stop <id>, job list'); process.exit(2); }
  } catch (e) { console.error(e.message); process.exit(1); }
}
