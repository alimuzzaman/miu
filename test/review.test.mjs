import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// GitHub and the collaborator are stand-ins: calls are recorded, the PR
// author is set per test.
const calls = [];
let author = 'someone-else';
let prior = { comments: [], reviews: [] };
const real = await import(new URL('../lib/github.mjs?real', import.meta.url).href);
mock.module(new URL('../lib/github.mjs', import.meta.url).href, {
  exports: {
    ...real,
    restAll: async (p) => (p.endsWith('/reviews') ? prior.reviews : prior.comments),
    rest: async (method, p, opts = {}) => {
      calls.push({ method, p, body: opts.body, token: opts.token ?? null });
      if (method === 'GET' && /\/pulls\/\d+$/.test(p)) return { user: { login: author } };
      if (p.endsWith('/reviews')) return { html_url: 'https://github.com/acme/shop/pull/7#pullrequestreview-99' };
      return { html_url: 'https://github.com/acme/shop/pull/7#issuecomment-55' };
    },
  },
});
mock.module(new URL('../lib/ghuser.mjs', import.meta.url).href, {
  exports: { collaborator: () => ({ token: 'user-token', login: 'akash' }) },
});
const { postComment, reportRef } = await import('../lib/publish.mjs');
const { qaFrom } = await import('../lib/prsignals.mjs');
const { project } = await import('../lib/project.mjs');
const M = project().marker;

const post = () => postComment({ repo: 'acme/shop', pr: 7, sha: 'abc1234', round: 1, body: '## FOUND OK' });

test("someone else's PR gets a review that neither approves nor blocks", async () => {
  calls.length = 0; author = 'someone-else'; prior = { comments: [], reviews: [] };
  assert.equal(await post(), 'https://github.com/acme/shop/pull/7#pullrequestreview-99');
  const c = calls.find((x) => x.method === 'POST');
  assert.equal(c.p, 'repos/acme/shop/pulls/7/reviews');
  assert.equal(c.body.event, 'COMMENT');
  assert.equal(c.body.commit_id, 'abc1234');
  assert.equal(c.token, 'user-token');
});

test('the poster\'s own PR keeps a comment', async () => {
  calls.length = 0; author = 'Akash'; prior = { comments: [], reviews: [] };
  assert.match(await post(), /issuecomment-55$/);
  assert.equal(calls.find((x) => x.method === 'POST').p, 'repos/acme/shop/issues/7/comments');
});

test('a rerun at the same commit edits the review; a new commit folds it', async () => {
  const review = { id: 99, user: { login: 'akash' }, html_url: 'https://github.com/acme/shop/pull/7#pullrequestreview-99', body: `## FOUND OK\n<!-- ${M} pr=7 -->\n<!-- ${M}-sha=abc1234 -->\n<!-- ${M}-round=1 -->` };
  calls.length = 0; author = 'someone-else'; prior = { comments: [], reviews: [review] };
  await post();
  assert.deepEqual(calls.map((x) => `${x.method} ${x.p}`), ['PUT repos/acme/shop/pulls/7/reviews/99']);
  calls.length = 0;
  await postComment({ repo: 'acme/shop', pr: 7, sha: 'def5678', round: 2, body: '## FOUND NOT OK' });
  assert.equal(calls[0].method, 'PUT');
  assert.match(calls[0].body.body, /superseded by round 2/);
  assert.equal(calls.at(-1).p, 'repos/acme/shop/pulls/7/reviews');
});

test('report URLs', () => {
  assert.deepEqual(reportRef('https://github.com/acme/shop/pull/7#pullrequestreview-99'), { repo: 'acme/shop', pr: 7, kind: 'review', id: 99 });
  assert.deepEqual(reportRef('https://github.com/acme/shop/pull/7#issuecomment-55'), { repo: 'acme/shop', pr: 7, kind: 'comment', id: 55 });
  assert.equal(reportRef('https://example.com/x'), null);
});

test('a report in a review counts for the PR status', () => {
  const q = qaFrom({
    comments: { nodes: [] },
    reviews: { nodes: [{ author: { login: 'shahrear' }, createdAt: '2026-11-18T05:00:00Z', url: 'u', body: '## FOUND NOT OK\nbroken' }] },
    commits: { nodes: [{ commit: { oid: 'aaa', committedDate: '2026-11-18T04:00:00Z' } }] },
    timelineItems: { nodes: [] },
  });
  assert.equal(q.lastPerson?.verdict, 'not_ok');
});
