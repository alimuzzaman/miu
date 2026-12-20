// GitHub for a spawned dashboard (node --import): pull request heads come from
// $FAKE_GITHUB/heads.json, and every write is kept in $FAKE_GITHUB/writes.jsonl.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_GITHUB;
const writes = () => { try { return fs.readFileSync(path.join(dir, 'writes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const real = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.hostname !== 'api.github.com') return real(url, opts);
  const { method = 'GET', body } = opts;
  const pr = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
  const heads = JSON.parse(fs.readFileSync(path.join(dir, 'heads.json'), 'utf8'));
  if (method === 'GET') {
    if (pr) {
      const sha = heads[`${pr[1]}#${pr[2]}`];
      return sha ? Response.json({ number: Number(pr[2]), state: 'open', head: { sha, ref: 'x' }, labels: [] }) : Response.json({ message: 'Not Found' }, { status: 404 });
    }
    const list = u.pathname.match(/^\/repos\/(.+)\/issues\/(\d+)\/comments$/);
    if (list) return Response.json(writes().map((w, i) => ({ ...w, id: i + 1 })).filter((w) => w.method === 'POST' && w.path === u.pathname).map((w) => ({ id: w.id, body: w.body.body, user: { login: 'miu' }, html_url: `https://github.com/${list[1]}/pull/${list[2]}#issuecomment-${w.id}` })));
    return Response.json([]);
  }
  fs.appendFileSync(path.join(dir, 'writes.jsonl'), `${JSON.stringify({ method, path: u.pathname, body: body ? JSON.parse(body) : null })}\n`);
  const comment = u.pathname.match(/^\/repos\/(.+)\/issues\/(\d+)\/comments$/);
  return Response.json(comment ? { html_url: `https://github.com/${comment[1]}/pull/${comment[2]}#issuecomment-${writes().length}` } : {}, { status: method === 'POST' ? 201 : 200 });
};
