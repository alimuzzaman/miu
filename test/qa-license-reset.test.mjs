import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clearQaLicense, grantQaLicense, resetLicensedSite } from '../lib/qa-license-reset.mjs';

const site = { id: 'qa-pr', domain: 'qa-pr.rex', url: 'https://qa-pr.rex:8543' };
const connection = () => ({ bin: 'fixture', env: {} });

test('licensed reset activates only after restoring the requested site', async () => {
  const calls = [];
  const result = await resetLicensedSite('cache', 'pr', async (side) => {
    calls.push(['reset', side]);
    return site;
  }, {
    permits: () => true, connection,
    activate: async (request) => { calls.push(['activate', request.side]); return 'active'; },
  });
  assert.deepEqual(calls, [['reset', 'pr'], ['activate', 'pr']]);
  assert.deepEqual(result, { ...site, license: 'active' });
});

test('an unsuccessful activation leaves a clean site and a non-blocking status', async () => {
  let resets = 0;
  const result = await resetLicensedSite('cache', 'pr', async () => {
    resets++;
    return site;
  }, { permits: () => true, connection, activate: async () => 'otp_not_available' });
  assert.deepEqual(result, { ...site, license: 'otp_not_available' });
  assert.equal(resets, 2);
});

test('a failed licensed reset says which stage it reached without the error text', async () => {
  const result = await resetLicensedSite('cache', 'pr', async () => site, {
    permits: () => true, connection,
    activate: async (_, { onStage }) => {
      onStage('mailbox_lookup');
      throw new Error('private error detail');
    },
  });
  assert.deepEqual(result, { ...site, license: 'unavailable', license_stage: 'mailbox_lookup' });
});

test('an exact site and the live run lock are required, and cleanup revokes the grant', { skip: process.platform !== 'linux' }, async (t) => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-licensed-reset-'));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const lock = path.join(cache, 'run.lock');
  fs.writeFileSync(lock, String(process.pid));
  assert.equal(grantQaLicense(cache, { pr: site }), true);
  const checks = { connection, activate: async () => 'active' };
  assert.equal((await resetLicensedSite(cache, 'pr', async () => site, checks)).license, 'active');
  assert.equal((await resetLicensedSite(cache, 'pr', async () => ({ ...site, id: 'other' }), checks)).license, 'unconfigured');
  fs.writeFileSync(lock, '0');
  assert.equal((await resetLicensedSite(cache, 'pr', async () => site, checks)).license, 'unconfigured');
  fs.writeFileSync(lock, String(process.pid));
  const cleaned = [];
  await clearQaLicense(cache, async (side) => {
    cleaned.push(side);
    assert.equal((await resetLicensedSite(cache, 'pr', async () => site, checks)).license, 'unconfigured');
  });
  assert.deepEqual(cleaned, ['pr', 'dev']);
  assert.equal(fs.existsSync(path.join(cache, 'qa-license-grant.json')), false);
});
