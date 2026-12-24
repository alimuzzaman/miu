// The models each engine offers right now, asked from the engine itself, so a
// new release needs no change here:
//   claude  Anthropic's Models API, with the sign-in the runs use
//   codex   `codex debug models`, the catalog of the installed CLI
// The dashboard refreshes the list (at start and every six hours) into
// runs/.models.json; lib/engines.mjs builds its MODELS from it, in every
// process. Without the file the built-in list below is used.
//
// A family ("opus") has one "latest" choice. It moves to a newer model only
// after that model answered a small request on Miu's own sign-in: the API can
// list a model that the plan or the installed CLI cannot use yet, and every
// run would then fail.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODELS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'runs', '.models.json');

// In the order they are offered; the first is the default.
export const FAMILIES = [
  { family: 'opus', engine: 'claude', name: 'Opus', note: 'Recommended. Finds the most.' },
  { family: 'sonnet', engine: 'claude', name: 'Sonnet', note: 'Faster, uses less of the plan.' },
  { family: 'fable', engine: 'claude', name: 'Fable', note: 'Strongest and slowest. Uses the most of the plan.' },
  { family: 'haiku', engine: 'claude', name: 'Haiku', note: 'Fastest. Misses more.' },
  { family: 'astra', engine: 'codex', name: 'GPT Astra', note: 'Codex. For complex work.' },
  { family: 'sol', engine: 'codex', name: 'GPT Sol', note: 'Codex. Everyday model, faster.' },
  { family: 'terra', engine: 'codex', name: 'GPT Terra', note: 'Codex. Good at screens and images.' },
  { family: 'luna', engine: 'codex', name: 'GPT Luna', note: 'Codex. Fastest. Misses more.' },
];
export const BUILT_IN = [
  'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-haiku-5-5',
  'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna',
];

// { id, engine, family, version: [major, minor] }, or null for an id that is
// not a plain release of a known family (a preview, a review model).
export function parseModel(id) {
  const c = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  const g = c ? null : /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/.exec(id);
  if (!c && !g) return null;
  const [family, major, minor] = c ? [c[1], c[2], c[3]] : [g[3], g[1], g[2]];
  const f = FAMILIES.find((x) => x.family === family && x.engine === (c ? 'claude' : 'codex'));
  return f ? { id, engine: f.engine, family, version: [Number(major), Number(minor ?? 0)] } : null;
}
const newestFirst = (a, b) => b.version[0] - a.version[0] || b.version[1] - a.version[1];
const versionText = (m) => m.version[0] + (m.version[1] ? `.${m.version[1]}` : '');
export const latestId = (f) => (f.engine === 'claude' ? `claude-${f.family}-latest` : `gpt-${f.family}-latest`);

export function readCatalog(file = MODELS_FILE) {
  try { const c = JSON.parse(fs.readFileSync(file, 'utf8')); return c && typeof c === 'object' ? c : {}; } catch { return {}; }
}

// The offered models: for each family its "latest" and the two newest
// releases, to pin a run to one. `of` on a "latest" is the model it means now.
export function buildModels(catalog = {}) {
  const latest = [], pinned = [];
  for (const f of FAMILIES) {
    const ids = Array.isArray(catalog[f.engine]) && catalog[f.engine].length ? catalog[f.engine] : BUILT_IN;
    const all = ids.map(parseModel).filter((m) => m?.family === f.family && m.engine === f.engine).sort(newestFirst);
    if (!all.length) continue;
    const works = (m) => f.engine !== 'claude' || BUILT_IN.includes(m.id) || !!catalog.checked?.[m.id];
    const now = all.find(works);
    if (now) latest.push({ id: latestId(f), engine: f.engine, label: `${f.name} latest (${versionText(now)})`, note: f.note, of: now.id });
    for (const m of all.filter(works).slice(0, 2)) pinned.push({ id: m.id, engine: f.engine, label: `${f.name} ${versionText(m)}`.replace(/^GPT (\w+) (.+)$/, 'GPT-$2 $1'), note: `Stays on ${versionText(m)}.` });
  }
  return [...latest, ...pinned];
}

// The newest release of each Claude family that has not answered yet.
export const unchecked = (catalog) => FAMILIES.filter((f) => f.engine === 'claude').map((f) => (catalog.claude ?? []).map(parseModel).filter((m) => m?.family === f.family).sort(newestFirst)[0]?.id)
  .filter((id) => id && !BUILT_IN.includes(id) && !catalog.checked?.[id]);

// Ask each connected engine, check the new Claude models, save. An engine that
// does not answer keeps the list it had. `list(engine)` returns ids;
// `check(id)` returns { ok, error }.
export async function refreshCatalog({ engines, list, check, file = MODELS_FILE, log = () => {} }) {
  const cat = readCatalog(file);
  for (const e of engines) {
    try {
      const ids = (await list(e)).filter((id) => parseModel(id));
      if (ids.length) cat[e] = ids; else log(`models: ${e} listed none that Miu knows`);
    } catch (err) { log(`models: ${e} did not list its models: ${err.message}`); }
  }
  if (engines.includes('claude')) {
    for (const id of unchecked(cat)) {
      const r = await check(id);
      if (r.ok) { cat.checked = { ...cat.checked, [id]: new Date().toISOString() }; log(`models: ${id} is new and answers; its family's latest is now this one`); }
      else log(`models: ${id} is listed but did not answer, so the one before it stays: ${r.error}`);
    }
  }
  cat.at = new Date().toISOString();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cat, null, 2));
  fs.renameSync(tmp, file);
  return cat;
}
