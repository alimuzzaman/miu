import fs from 'node:fs';
import path from 'node:path';

const mcpHeader = '$ rexenv site_wp_run ';
const isHttpStatus = (n) => Number.isInteger(n) && n >= 100 && n <= 599;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const expiryInputs = new Map([['w3-total-cache', 'pgcache.lifetime'], ['litespeed-cache', 'cache-ttl_pub']]);

function rowsOf(stdout) {
  try { return stdout.trim().split('\n').map((line) => JSON.parse(line)); }
  catch { return []; }
}

function validObservation(value) {
  if (typeof value === 'string') return value.length >= 8 && value.length <= 300;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = Object.entries(value);
  return fields.length > 0 && fields.length <= 8 && fields.every(([key, expected]) =>
    /^[a-zA-Z][a-zA-Z0-9_]{0,49}$/.test(key) && (typeof expected === 'boolean'
      || Number.isFinite(expected) || typeof expected === 'string' && expected.length > 0 && expected.length <= 200));
}

function variantInputs(args) {
  const values = new Map();
  const recipe = args.map((arg) => arg.replace(
    /^(\s*'([\w-]+)'\s*=>\s*\[[^\n]+)$/gm,
    (line, _entry, source) => line.replace(/'([\w.-]+)'(\s*=>\s*)(\d+)\b/g, (literal, key, arrow, value) => {
      if (expiryInputs.get(source) !== key) return literal;
      values.set(source, Number(value));
      return `'${key}'${arrow}#`;
    }),
  ));
  return { recipe: JSON.stringify(recipe), values };
}

function rexVariant(dev, pr) {
  if (!dev.variant || !pr.variant || dev.action !== pr.action || dev.recipe === pr.recipe) return false;
  const a = dev.variant, b = pr.variant;
  if (a.recipe !== b.recipe || a.rows.length !== b.rows.length) return false;
  return a.rows.every((before, i) => {
    const after = b.rows[i];
    if (same(before, after)) return true;
    const { stored_expiry: old, ...oldResult } = before;
    const { stored_expiry: next, ...newResult } = after;
    // A second import may seed a different expiry. Its saved value must track
    // the same input field. All other per-source results still have to match.
    return old !== next && same(oldResult, newResult) && Number.isInteger(old) && Number.isInteger(next)
      && a.values.get(before.source) === old && b.values.get(after.source) === next;
  });
}

function rexCapture(row, header, body, siteId, observed) {
  if (row.tool !== 'site_wp_run' || !siteId || !header.startsWith(mcpHeader)) return null;
  const input = JSON.parse(header.slice(mcpHeader.length));
  if (input.site_id !== siteId || !Array.isArray(input.args) || !input.args.every((arg) => typeof arg === 'string')) return null;
  const reply = JSON.parse(body);
  if (reply.succeeded !== true || reply.truncated || row.exit !== reply.exitCode || typeof reply.stdout !== 'string') return null;
  const recipe = JSON.stringify(input.args);
  const routes = input.args[0] === 'eval' ? [...input.args.join(' ').matchAll(/\bnew\s+WP_REST_Request\s*\(\s*['"]([A-Z]+)['"]\s*,\s*['"](\/[\w./-]+)['"]\s*\)/g)]
    .map((m) => m.slice(1)) : [];
  const action = JSON.stringify(['rex', routes.length ? routes : recipe]);
  const rows = rowsOf(reply.stdout);
  const hasObservation = typeof observed === 'string' ? reply.stdout.includes(observed)
    : rows.some((row) => row && typeof row === 'object' && Object.entries(observed).every(([key, value]) =>
      Object.hasOwn(row, key) && row[key] === value));
  const stderr = reply.stderr ?? '';
  const variant = routes.length === 1 && hasObservation && !stderr && rows.length
    && rows.every((r) => typeof r?.source === 'string' && isHttpStatus(r.status) && typeof r.outcome === 'string')
    ? { ...variantInputs(input.args), rows } : null;
  return { action, recipe, variant, observed: hasObservation,
    exact: JSON.stringify([action, recipe, row.exit, reply.stdout, stderr]) };
}

const urlsIn = (args) => [...String(args ?? '').matchAll(/https?:\/\/[^\s'"<>]+/g)].flatMap(([url]) => {
  try { return [new URL(url)]; } catch { return []; }
});
const isProbe = (row) => row?.kind === 'http' || row?.kind === 'mcp' && row.tool === 'site_wp_run'
  || row?.kind === 'cmd' && urlsIn(row.cmd).length > 0;

function shellCapture(row, body, origins, observed) {
  const status = row.kind === 'http' ? Number(row.status) : null;
  if (row.kind === 'http' && !isHttpStatus(status)) return null;
  const args = row.kind === 'http' ? row.args : row.cmd;
  const targets = urlsIn(args);
  if (!targets.length || targets.some(({ origin }) => !origins.has(origin))) return null;
  const normalize = (str) => [...origins].reduce((value, origin) => value.replaceAll(origin, 'https://qa.invalid'), String(str));
  const routes = targets.map((url) => url.pathname + url.search);
  const action = JSON.stringify([row.kind, routes, normalize(args)]);
  const hasObservation = typeof observed === 'string' && body.includes(observed);
  return { action, observed: hasObservation, exact: JSON.stringify([action, row.exit, status, row.kind === 'cmd' ? normalize(body) : null]) };
}

function captures(ids, urls = [], siteId, observed, ledger, runDir) {
  const out = new Map();
  const files = new Set();
  const origins = new Set(urls.map((url) => new URL(url).origin));
  for (const id of ids) {
    const row = ledger.get(id);
    if (!/^ev-\d+$/.test(id) || row?.carried_from || !isProbe(row)
      || !Number.isInteger(row.exit) || !/^[\w.-]+\.(http|log)$/.test(row.file)) continue;
    const file = path.join(runDir, 'evidence', row.file);
    try {
      const stat = fs.lstatSync(file);
      const inode = `${stat.dev}:${stat.ino}`;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || files.has(inode)) continue;
      const raw = fs.readFileSync(file, 'utf8');
      const newline = raw.indexOf('\n');
      if (newline < 0) continue;
      const body = raw.slice(newline + 1);
      const capture = row.kind === 'mcp' ? rexCapture(row, raw.slice(0, newline), body, siteId, observed)
        : shellCapture(row, body, origins, observed);
      if (!capture) continue;
      files.add(inode);
      out.set(id, { ...capture, inode });
    } catch { /* Keep unavailable or invalid evidence out of the comparison. */ }
  }
  return out;
}

export function compareBaselineEvidence(devIds, prIds, tested, observed, ledger, runDir, confirmations) {
  if (!Array.isArray(devIds) || !validObservation(observed) || prIds.some((id) => !ledger.has(id))) return null;
  const { devUrls, prUrls, devSiteId, prSiteId } = tested;
  const distinctSites = devSiteId !== prSiteId;
  const dev = captures(devIds, devUrls, distinctSites && devSiteId, observed, ledger, runDir);
  const pr = captures(prIds, prUrls, distinctSites && prSiteId, observed, ledger, runDir);
  const probes = [...new Set(prIds.filter((id) => isProbe(ledger.get(id))))];
  if (pr.size < confirmations || probes.some((id) => !pr.get(id)?.observed)) return null;
  const prInodes = new Set([...pr.values()].map((p) => p.inode));
  const comparable = [...dev].filter(([, d]) => d.observed && !prInodes.has(d.inode));
  const exact = ([, d], p) => d.exact === p.exact;
  // A variant can confirm a result only after an exact match on the same route.
  const anchored = new Set([...pr.values()].filter((p) => comparable.some((entry) => exact(entry, p))).map((p) => p.action));
  if (!anchored.size) return null;
  const proof = new Set();
  const matched = [];
  for (const [id, p] of pr) {
    const pair = comparable.find((entry) => exact(entry, p)) ?? comparable.find(([, d]) => anchored.has(p.action) && rexVariant(d, p));
    if (!pair) return null;
    proof.add(pair[0]);
    matched.push(id);
  }
  return { proof: [...proof], matched };
}
