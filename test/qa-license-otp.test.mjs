import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareQaLicense } from '../lib/qa-license-otp.mjs';

const target = { id: 'qa-site', domain: 'qa.example.test', side: 'pr' };
const args = { site: target, side: 'pr', bin: 'fixture', env: { CODEX_HOME: '/test-codex' }, enabled: true };
const challenge = { status: 'otp_required', reference: 'fixture-abcdef012345', sender: 'license@example.test', recipient: 'qa@example.test' };

test('license activation is disabled by default and skips with missing setup', async () => {
  const deps = { helperReady: () => false, helper: () => assert.fail('must not start'), gmail: () => assert.fail('must not read mail') };
  assert.equal(await prepareQaLicense({ ...args, enabled: false }, deps), 'disabled');
  assert.equal(await prepareQaLicense(args, deps), 'unconfigured');
});

test('the optional worker submits one fresh, matched code and returns only status', async () => {
  const calls = [];
  const result = await prepareQaLicense(args, {
    helperReady: () => true,
    helper: async (request) => {
      calls.push(request);
      return request.action === 'start' ? challenge : { status: 'active' };
    },
    gmail: async (_bin, _env, use) => use(async (tool, params) => {
      if (tool === 'gmail.search_emails') {
        assert.match(params.query, /from:license@example.test to:qa@example.test after:\d+ subject:fixture-abcdef012345/);
        return { emails: [{ id: 'abcdef0123456789' }] };
      }
      assert.equal(tool, 'gmail.read_email');
      assert.deepEqual(params, { message_id: 'abcdef0123456789', format: 'full' });
      return fixtureMail();
    }),
  });
  assert.equal(result, 'active');
  assert.deepEqual(calls, [
    { action: 'start', target },
    { action: 'submit', target, reference: challenge.reference, otp: '123456' },
  ]);
});

function fixtureMail({ arrived = Date.now(), recipient = challenge.recipient, sender = challenge.sender,
  subject = challenge.reference, body = 'Verification code: 123456' } = {}) {
  return {
    internalDate: String(arrived),
    payload: {
      headers: [
        { name: 'From', value: sender }, { name: 'To', value: recipient }, { name: 'Subject', value: subject },
      ],
      mimeType: 'text/plain',
      body: { data: Buffer.from(body).toString('base64url') },
    },
  };
}

test('stale, unrelated and ambiguous messages never reach the submit step', async () => {
  for (const fields of [
    { arrived: Date.now() - 60000 }, { sender: 'other@example.test' }, { recipient: 'other@example.test' },
    { subject: 'wrong-reference' }, { body: 'OTP: 123456\nOTP: 234567' },
  ]) {
    let submits = 0;
    const result = await prepareQaLicense(args, {
      helperReady: () => true,
      helper: ({ action }) => { if (action === 'submit') submits++; return challenge; },
      gmail: (_bin, _env, use) => use(async (tool) => tool === 'gmail.search_emails'
        ? { emails: [{ id: 'abcdef0123456789' }] } : fixtureMail(fields)),
    });
    assert.equal(result, 'otp_not_available');
    assert.equal(submits, 0);
  }
});

test('failed Gmail lookup returns a non-blocking status without its private error', async () => {
  const result = await prepareQaLicense(args, {
    helperReady: () => true,
    helper: () => challenge,
    gmail: async () => { throw new Error('private tool details'); },
  });
  assert.equal(result, 'unavailable');
});
