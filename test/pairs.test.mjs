import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
const roles = {
  free: { repo: 'WPDevelopers/xspeed', word: 'Free' },
  pro: { repo: 'WPDevelopers/xspeed-pro', word: 'Pro' },
  hub: { repo: 'WPDevelopers/xspeed-hub', word: 'Hub' },
};
const repos = {
  [roles.free.repo]: [
    { number: 896, head: { ref: 'shared' }, author: { login: 'kim' } },
    { number: 897, head: { ref: 'explicit' } },
  ],
  [roles.pro.repo]: [{ number: 366, head: { ref: 'shared' }, author: { login: 'sam' } }],
};
mock.module('../lib/project.mjs', { namedExports: { roles: () => roles } });
mock.module('../lib/github.mjs', {
  namedExports: {
    validRepo: (repo) => Object.values(roles).some((role) => role.repo === repo),
    pullsForPairing: async (repo) => (repos[repo] ?? []).map((p) => ({ ...p, headRefName: p.head.ref })),
  },
});
const { findPartners, testTogether } = await import('../lib/pairs.mjs');
const { leaves } = await import('../lib/prrules.mjs');
const hub = { number: 711, headRefName: 'shared' };

test('a body without a "Test together" heading keeps the old pairing', () => {
  assert.equal(testTogether('Fixes #1\n\n## Related PRs\n\n| xspeed | #896 |'), null);
  assert.equal(testTogether(''), null);
  assert.equal(testTogether(undefined), null);
});

test('the "Test together" section ends at the next heading of its level or higher', () => {
  const body = ['Intro names Pro #9.', '', '## Test together', '', '- WPDevelopers/xspeed#896', '### Why', 'Free first.', '', '## Related PRs', '', '| WPDevelopers/xspeed-pro | #366 |'].join('\n');
  const s = testTogether(body);
  assert.match(s, /xspeed#896/);
  assert.match(s, /Free first/);
  assert.doesNotMatch(s, /#366/);
  assert.doesNotMatch(s, /Pro #9/);
});

test('an empty "Test together" section is an empty list, not a missing one', () => {
  assert.equal(testTogether('## Test together\n\nNone.\n\n## Related PRs\n\n| xspeed | #896 |').trim(), 'None.');
});

test('an explicit None prevents pairing even when branches match', async () => {
  const body = '## Test together\nNone.\n## Stack\nHub #710\n## Related PRs\nFree #896, Pro #366';
  assert.deepEqual(await findPartners(roles.hub.repo, { ...hub, body }), {});
});

test('an explicit list wins over matching branches and related links', async () => {
  const body = '## Test together\nFree #897\n## Stack\nHub #710\n## Related PRs\nFree #896, Pro #366';
  const partners = await findPartners(roles.hub.repo, { ...hub, body });
  assert.deepEqual(Object.keys(partners), ['free']);
  assert.equal(partners.free.number, 897);
});

test('a PR without an explicit list still pairs by matching branch', async () => {
  const partners = await findPartners(roles.hub.repo, { ...hub, body: '' });
  assert.equal(partners.free.number, 896);
  assert.equal(partners.pro.number, 366);
});

test('a PR the rules leave out comes along only from a "Test together" list, or when they leave this one out too', async () => {
  const cfg = { rulesForAll: true, ruleDefault: 'skip', rules: [{ field: 'author', op: 'is', value: 'sam', action: 'test' }] };
  const pair = async (cfg, author, body = '') => Object.keys(await findPartners(roles.hub.repo, { ...hub, author: { login: author }, body }, { leaves: leaves(cfg) }));
  assert.deepEqual(await pair(cfg, 'sam'), ['pro'], 'the same branch');
  assert.deepEqual(await pair(cfg, 'sam', 'Goes with Free #896 and Pro #366'), ['pro'], 'named in the body');
  assert.deepEqual(await pair(cfg, 'sam', '## Test together\nFree #896'), ['free']);
  assert.deepEqual(await pair(cfg, 'kim'), ['free', 'pro'], 'a person started it');
  assert.deepEqual(await pair({ ...cfg, rulesForAll: false }, 'sam'), ['free', 'pro']);
});
