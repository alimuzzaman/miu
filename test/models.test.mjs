import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildModels, parseModel, refreshCatalog, readCatalog } from '../lib/models.mjs';
import { MODELS, reloadModels, resolveModel, engineOf } from '../lib/engines.mjs';

const means = (models, id) => models.find((m) => m.id === id)?.of;
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'miu-models-')), 'm.json');

test('only plain releases of known families are read', () => {
  assert.deepEqual(parseModel('claude-opus-5-6').version, [5, 6]);
  assert.deepEqual(parseModel('claude-opus-5').version, [5, 0]);
  assert.deepEqual(parseModel('claude-haiku-4-5-20251001').version, [4, 5]);
  assert.deepEqual(parseModel('gpt-6.1-sol').version, [6, 1]);
  for (const id of ['claude-opus-6-preview', 'codex-auto-review', 'gpt-reserve', 'claude-mythos-5-2', 'auto', '']) assert.equal(parseModel(id), null, id);
});

test('without a saved list the built-in models are offered, Opus latest first', () => {
  const m = buildModels({});
  assert.equal(m[0].id, 'claude-opus-latest');
  assert.equal(m[0].of, 'claude-opus-5-6');
});

test('a new model becomes the latest only after it answered', async () => {
  const file = tmp();
  const run = (ok) => refreshCatalog({ engines: ['claude'], file, list: async () => ['claude-opus-5-6', 'claude-opus-6', 'claude-opus-5-10', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'], check: async () => ({ ok, error: 'not on this plan' }) });
  let m = buildModels(await run(false));
  assert.equal(means(m, 'claude-opus-latest'), 'claude-opus-5-6');
  assert.ok(!m.some((x) => x.id === 'claude-opus-6'));
  m = buildModels(await run(true));
  assert.equal(means(m, 'claude-opus-latest'), 'claude-opus-6');
  assert.equal(means(m, 'gpt-sol-latest'), 'gpt-6.1-sol', 'an engine that was not asked keeps its models');
});

test('each new model is checked once, and only the newest of a family', async () => {
  const file = tmp(), asked = [];
  const go = () => refreshCatalog({ engines: ['claude'], file, list: async () => ['claude-opus-7', 'claude-opus-6'], check: async (id) => { asked.push(id); return { ok: true }; } });
  await go(); await go();
  assert.deepEqual(asked, ['claude-opus-7']);
});

test('an engine that does not answer keeps the list it had', async () => {
  const file = tmp();
  await refreshCatalog({ engines: ['codex'], file, list: async () => ['gpt-7-sol'], check: async () => ({ ok: true }) });
  await refreshCatalog({ engines: ['codex'], file, list: async () => { throw new Error('offline'); }, check: async () => ({ ok: true }) });
  assert.deepEqual(readCatalog(file).codex, ['gpt-7-sol']);
  await refreshCatalog({ engines: ['codex'], file, list: async () => [], check: async () => ({ ok: true }) });
  assert.deepEqual(readCatalog(file).codex, ['gpt-7-sol']);
});

test('a latest id resolves to one exact model, others to themselves', () => {
  reloadModels({ claude: ['claude-opus-8'], checked: { 'claude-opus-8': 'x' } });
  assert.equal(resolveModel('claude-opus-latest'), 'claude-opus-8');
  assert.equal(resolveModel('claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(engineOf('gpt-sol-latest'), 'codex');
  assert.equal(engineOf('claude-opus-latest'), 'claude');
  assert.equal(MODELS[0].of, 'claude-opus-8');
  reloadModels({});
});
