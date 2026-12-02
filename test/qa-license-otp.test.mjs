import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareQaLicense } from '../lib/qa-license-otp.mjs';

const target = { id: 'qa-site', domain: 'qa.example.test', side: 'pr', url: 'https://qa.example.test' };
const args = { site: target, side: 'pr', bin: 'fixture', env: { CODEX_HOME: '/test-codex' }, enabled: true };
const challenge = { status: 'otp_required', reference: 'fixture-abcdef012345', recipient: 'qa@example.test' };
const subject = 'License Verification Code from xSpeed Cache Pro';
const codeLine = (url = target.url, otp = '123456') => `Your license verification code for ${url} is: ${otp}`;

test('license activation is disabled by default and skips with missing setup', async () => {
  const deps = { helperReady: () => false, helper: () => assert.fail('must not start'), gmail: () => assert.fail('must not read mail') };
  assert.equal(await prepareQaLicense({ ...args, enabled: false }, deps), 'disabled');
  assert.equal(await prepareQaLicense(args, deps), 'unconfigured');
});

test('the optional worker submits one fresh, matched code and returns only status', async () => {
  const calls = [], stages = [];
  const result = await prepareQaLicense(args, {
    onStage: (stage) => stages.push(stage),
    helperReady: () => true,
    helper: async (request) => {
      calls.push(request);
      return request.action === 'start' ? challenge : { status: 'active' };
    },
    gmail: async (_bin, _env, use) => use(async (tool, params) => {
      if (tool === 'gmail.search_emails') {
        assert.match(params.query, /from:info@wpdeveloper\.com to:qa@example\.test after:\d+ subject:"License Verification Code from xSpeed Cache Pro"/);
        return { emails: [{ id: 'abcdef0123456789' }] };
      }
      assert.equal(tool, 'gmail.read_email');
      assert.deepEqual(params, { message_id: 'abcdef0123456789', format: 'full' });
      return fixtureMail();
    }),
  });
  assert.equal(result, 'active');
  assert.deepEqual(stages, ['activation_request', 'mailbox_lookup', 'otp_submission']);
  assert.deepEqual(calls, [
    { action: 'start', target },
    { action: 'submit', target, reference: challenge.reference, otp: '123456' },
  ]);
});

function fixtureMail({ arrived = Date.now(), recipient = challenge.recipient, sender = 'WPDeveloper <info@wpdeveloper.com>',
  title = subject, body = `Hi QA,\r\n\r\nYour license verification code for\r\n${target.url}/ is: 123456\r\n\r\nThis code is valid for 24 hours.` } = {}) {
  return {
    internalDate: String(arrived),
    payload: {
      headers: [
        { name: 'From', value: sender }, { name: 'To', value: recipient }, { name: 'Subject', value: title },
      ],
      mimeType: 'text/plain',
      body: { data: Buffer.from(body).toString('base64url') },
    },
  };
}

test('stale, unrelated and ambiguous messages never reach the submit step', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const fields of [
    { arrived: now - 60000 }, { sender: 'other@example.test' }, { recipient: 'other@example.test' },
    { title: 'wrong subject' }, { body: codeLine('https://qa.example.test.evil.example') },
    { body: codeLine('https://qa.example.test/another-site') }, { body: codeLine('https://qa.example.test/?next=1') },
    { body: `${codeLine()}\n${codeLine(target.url, '234567')}` },
  ]) {
    let submits = 0;
    const result = await prepareQaLicense(args, {
      helperReady: () => true,
      helper: ({ action }) => { if (action === 'submit') submits++; return challenge; },
      gmail: (_bin, _env, use) => use(async (tool) => tool === 'gmail.search_emails'
        ? { emails: [{ id: 'abcdef0123456789' }] } : fixtureMail(fields)),
      sleep: async () => { now += 31000; },
    });
    assert.equal(result, 'otp_not_available');
    assert.equal(submits, 0);
  }
});

test('code lookup distinguishes multiple QA sites and refuses two messages for the same site', async () => {
  const oldId = 'abcdef0123456788';
  const newId = 'abcdef0123456789';
  for (const secondSite of ['https://other.example.test', target.url]) {
    const result = await prepareQaLicense(args, {
      helperReady: () => true,
      helper: ({ action, otp }) => {
        if (action === 'start') return challenge;
        assert.equal(otp, '123456');
        return { status: 'active' };
      },
      gmail: (_bin, _env, use) => use(async (tool, params) => {
        if (tool === 'gmail.search_emails') return { emails: [{ id: oldId }, { id: newId }] };
        const url = params.message_id === newId ? target.url : secondSite;
        const mail = fixtureMail();
        const headers = mail.payload.headers;
        mail.payload = { headers, mime_type: 'multipart/alternative', parts: [
          { mime_type: 'text/plain', body: { content: `Your license verification code for \r\n<https://tracking.example.test/>\r\n${url} is: 123456` } },
          { mime_type: 'text/html', parts: [], body: { content: `<p>Your license verification code for <a href="https://tracking.example.test/">${url}</a> is: <b>123456</b></p>` } },
        ] };
        return { email: mail };
      }),
    });
    assert.equal(result, secondSite === target.url ? 'otp_not_available' : 'active');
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
