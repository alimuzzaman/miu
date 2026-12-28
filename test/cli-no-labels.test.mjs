import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const slug = 'miu-test';
const actor = `${slug}[bot]`;
const repo = 'owner/plugin';
const sha = 'a'.repeat(40);
const moved = 'b'.repeat(40);
const commentUrl = 'https://github.com/owner/plugin/pull/12#issuecomment-43';
let installed = true;
mock.module('../lib/ghapp.mjs', { namedExports: {
  async verifyAppSlug(input) {
    assert.equal(input, slug);
    return 42;
  },
  async installationToken(owner, { requiredAppId } = {}) {
    assert.equal(owner, 'owner');
    assert.equal(requiredAppId, 42);
    return installed ? 'test-app-token' : null;
  },
  withAppToken() { assert.fail('The dashboard publisher ran'); },
} });
mock.module('../lib/ghuser.mjs', { namedExports: {
  collaborator() { assert.fail('A collaborator token was requested'); },
} });
const gh = await import('../lib/github.mjs');
const { markSettledPartners, postMember } = await import('../lib/publish.mjs');
const { postRun } = await import('../lib/postrun.mjs');

test('CLI reads PR metadata and posts as the App without requesting label data', async (t) => {
  const calls = [];
  const key = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'unused-fallback';
  t.after(() => {
    if (key === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = key;
  });
  const graphPr = { number: 12, title: 'Test', headRefOid: moved, headRepository: { nameWithOwner: repo }, closingIssuesReferences: { nodes: [] } };
  t.mock.method(globalThis, 'fetch', async (url, { method, headers, body }) => {
    const endpoint = new URL(url).pathname;
    assert.equal(headers.Authorization, 'Bearer test-app-token');
    calls.push([method, endpoint]);
    if (endpoint === '/graphql') {
      const { query } = JSON.parse(body);
      assert.doesNotMatch(query, /\blabels\b/);
      if (query.includes('pullRequests(')) return Response.json({ data: { repository: { pullRequests: {
        nodes: [graphPr], pageInfo: { hasNextPage: false },
      } } } });
      if (query.includes('issue(number:')) return Response.json({ data: { repository: { issue: {
        number: 9, comments: { nodes: [] }, closedByPullRequestsReferences: { nodes: [] },
      } } } });
      return Response.json({ data: { repository: { pullRequest: graphPr } } });
    }
    if (endpoint.endsWith('/pulls/12/files')) return Response.json([]);
    if (method === 'GET' && endpoint.endsWith('/pulls/12/reviews')) return Response.json([]);
    if (method === 'GET' && endpoint.endsWith('/issues/12/comments')) return Response.json([{
      id: 41, user: { login: 'person' }, body: `<!-- miu pr=12 -->\n<!-- miu-sha=${sha} -->`,
    }]);
    if (method === 'POST' && endpoint.endsWith('/issues/12/comments')) {
      assert.match(JSON.parse(body).body, /has newer commits/);
      return Response.json({ html_url: commentUrl, user: { login: actor } }, { status: 201 });
    }
    if (method === 'POST' && endpoint.endsWith(`/statuses/${sha}`)) return Response.json({});
    if (endpoint === '/repos/owner/plugin') return Response.json({}, { status: 403 });
    assert.fail(`Unexpected request: ${method} ${endpoint}`);
  });

  await gh.requireGitHubApp(slug);
  assert.equal((await gh.getPr(repo, 12)).headRepo, repo);
  assert.equal((await gh.pullsForPairing(repo))[0].headRefOid, moved);
  assert.equal((await gh.getIssue(repo, 9)).labels, undefined);
  const result = await postMember({ repo, pr: 12, sha, round: 2, comment: '## Verdict\nOK', fullMd: 'Report', verdict: 'ok', appAuthor: actor });
  assert.deepEqual(result, { url: commentUrl, stale: true, now: moved, failed: false });
  assert.equal(calls.filter(([method]) => method === 'PATCH').length, 0);

  await assert.rejects(gh.rest('GET', `repos/${repo}`), /HTTP 403/);
  assert.equal(calls.filter(([, p]) => p === `/repos/${repo}`).length, 1);
  await assert.rejects(gh.rest('GET', `repos/${repo}`, { token: 'other' }), /verified GitHub App/);
  await assert.rejects(gh.tokenFor(repo, { fallback: true }), /fallback is disabled/);
  installed = false;
  await assert.rejects(gh.tokenFor(repo), /required GitHub App is not installed/);
});

test('dashboard post rejects a label-free CLI run before it opens a GitHub connection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-cli-publish-'));
  try {
    fs.writeFileSync(path.join(dir, 'qa-run.json'), JSON.stringify({ githubApp: slug }));
    await assert.rejects(postRun(dir), /can only publish through its GitHub App/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a label-free pair posts each partner comment through the App and edits a same-head comment', async (t) => {
  installed = true;
  const members = [
    { repo, pr: 12, sha },
    { repo: 'owner/plugin-pro', pr: 13, sha: 'c'.repeat(40) },
    { repo: 'owner/hub', pr: 14, sha: 'd'.repeat(40) },
  ].map((member) => ({ ...member, key: `${member.repo}#${member.pr}`, body: `## Result for #${member.pr}\nFixture` }));
  const existing = 'https://github.com/owner/plugin-pro/pull/13#issuecomment-91';
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, { method, headers, body }) => {
    const endpoint = new URL(url).pathname;
    assert.equal(headers.Authorization, 'Bearer test-app-token');
    assert.doesNotMatch(endpoint, /\/labels\b/);
    if (endpoint === '/graphql') {
      const { query, variables } = JSON.parse(body);
      assert.doesNotMatch(query, /\blabels\b/);
      const member = members.find((m) => m.pr === variables.n);
      assert.ok(member);
      return Response.json({ data: { repository: { pullRequest: { headRefOid: member.sha } } } });
    }
    for (const m of members) {
      if (method === 'GET' && endpoint === `/repos/${m.repo}/pulls/${m.pr}/reviews`) return Response.json([]);
      const comments = `/repos/${m.repo}/issues/${m.pr}/comments`;
      if (endpoint === comments && method === 'GET') {
        if (m.pr !== 13) return Response.json([]);
        const body = `<!-- miu pr=13 -->\n<!-- miu-sha=${m.sha} -->`;
        return Response.json([
          { id: 90, user: { login: 'person' }, body },
          { id: 91, user: { login: actor }, body, html_url: existing },
        ]);
      }
      if ((endpoint === comments && method === 'POST') ||
        (m.pr === 13 && endpoint === `/repos/${m.repo}/issues/comments/91` && method === 'PATCH')) {
        if (m.pr === 13) assert.equal(method, 'PATCH');
        const comment = JSON.parse(body).body;
        assert.ok(comment.startsWith(m.body));
        assert.ok(comment.includes(`<!-- miu-sha=${m.sha} -->`));
        writes.push([m.pr, method]);
        return Response.json({ html_url: `https://github.com/${m.repo}/pull/${m.pr}#issuecomment-${m.pr}`, user: { login: actor } });
      }
      if (endpoint === `/repos/${m.repo}/statuses/${m.sha}` && method === 'POST') return Response.json({});
    }
    assert.fail(`Unexpected request: ${method} ${endpoint}`);
  });

  await gh.requireGitHubApp(slug);
  await markSettledPartners(members, { noLabels: true, log: assert.fail });
  const posted = [];
  for (const member of members.filter((m) => !m.readOnly)) {
    posted.push(await postMember({ ...member, round: 1, comment: member.body, fullMd: 'Fixture report', verdict: 'ok', appAuthor: actor, log: assert.fail }));
  }
  assert.deepEqual(writes, [[12, 'POST'], [13, 'PATCH'], [14, 'POST']]);
  assert.equal(posted[1].url, existing);
  assert.ok(posted.every((r) => r.url && !r.failed && r.labels === undefined));
});
