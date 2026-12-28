// GitHub for a spawned dashboard (node --import): pull request heads come from
// $FAKE_GITHUB/heads.json (a list: one per read, the last one stays), and every write is kept in $FAKE_GITHUB/writes.jsonl.
// $FAKE_GITHUB/refuse and $FAKE_GITHUB/hang hold a path whose writes fail, or wait.
// $FAKE_GITHUB/hang-read: the same for reads of a path.
// $FAKE_GITHUB/during.json ({ key, read, from, to }) moves a folder while that read of a head is under way.
// $FAKE_GITHUB/labels.json ({ "o/r#1": [names] }): pull requests a real qa-run can read (each changes docs/x.md), and their labels.
// $FAKE_GITHUB/die.json ({ file, after }): the process is killed when it is about to write a file of that name (once it has written after), or with { label: true } right after its first label change.
// $FAKE_GITHUB/files.json: the files each pull request changes, for docs/x.md: a list, or one per pull request.
// $FAKE_GITHUB/open.json ({ "o/r": [{ number, sha }] }): the open pull requests of a repo; ask-fails there and they cannot be listed.
// $FAKE_GITHUB/mountinfo: more lines of /proc/self/mountinfo.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_GITHUB;
const writes = () => { try { return fs.readFileSync(path.join(dir, 'writes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const json = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
const reads = {}, wrote = new Set();
// A file put in place by a rename (lib/savefile.mjs) is written then.
for (const [fn, at] of [['writeFileSync', 0], ['openSync', 0], ['renameSync', 1]]) {
  const was = fs[fn];
  fs[fn] = (...args) => {
    const f = args[at];
    const name = typeof f === 'string' ? path.basename(f) : '', die = json('die.json');
    if (name && name === die?.file && (!die.after || wrote.has(die.after))) { fs.rmSync(path.join(dir, 'die.json')); process.kill(process.pid, 'SIGKILL'); }
    const r = was(...args);
    wrote.add(name);
    return r;
  };
}
const readFile = fs.readFileSync;
fs.readFileSync = (f, ...rest) => {
  const more = path.join(dir, 'mountinfo');
  return f === '/proc/self/mountinfo' && fs.existsSync(more) ? readFile(f, ...rest) + readFile(more, 'utf8') : readFile(f, ...rest);
};
const real = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.hostname !== 'api.github.com') return real(url, opts);
  const { method = 'GET', body } = opts;
  const pr = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
  const heads = JSON.parse(fs.readFileSync(path.join(dir, 'heads.json'), 'utf8'));
  const labels = json('labels.json');
  const open = method === 'GET' && /\/pulls$/.test(u.pathname) && json('open.json')?.[u.pathname.slice(7, -6)];
  if (open) return fs.existsSync(path.join(dir, 'ask-fails')) ? Response.json({ message: 'no' }, { status: 500 }) : Response.json(open.map(({ number, sha }) => ({ number, title: 'T', user: { login: 'dev' }, head: { sha, ref: `pr-${number}` }, base: { ref: 'main' }, html_url: `https://github.com/${u.pathname.slice(7, -6)}/pull/${number}`, labels: [] })));
  if (u.pathname === '/graphql') return Response.json({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } } });
  const label = labels && u.pathname.match(/^\/repos\/(.+)\/issues\/(\d+)\/labels(?:\/(.+))?$/);
  if (label) {
    const key = `${label[1]}#${label[2]}`, have = labels[key] ?? [];
    if (method === 'GET') return Response.json(have.map((name) => ({ name })));
    labels[key] = method === 'DELETE' ? have.filter((l) => l !== decodeURIComponent(label[3])) : [...new Set([...have, ...JSON.parse(body).labels])];
    fs.writeFileSync(path.join(dir, 'labels.json'), JSON.stringify(labels));
    if (json('die.json')?.label) { fs.rmSync(path.join(dir, 'die.json')); process.kill(process.pid, 'SIGKILL'); }
  }
  const hang = path.join(dir, method === 'GET' ? 'hang-read' : 'hang');
  while (['GET', 'POST'].includes(method) && fs.existsSync(hang) && fs.readFileSync(hang, 'utf8') === u.pathname) await new Promise((r) => setTimeout(r, 100));
  if (method === 'GET') {
    if (labels && u.pathname.endsWith('/files')) return Response.json([json('files.json')].map((f) => (Array.isArray(f) ? f : f?.[u.pathname.slice(7, -6).replace('/pulls/', '#')]) ?? ['docs/x.md'])[0].map((filename) => ({ filename, additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+x' })));
    if (labels && pr && /diff/.test(opts.headers?.Accept)) return new Response('diff --git a/docs/x.md b/docs/x.md\n');
    if (pr) {
      const key = `${pr[1]}#${pr[2]}`;
      const list = [heads[key]].flat();
      const sha = list[Math.min(reads[key] ??= 0, list.length - 1)]; reads[key]++;
      const during = path.join(dir, 'during.json');
      if (fs.existsSync(during)) { const d = JSON.parse(fs.readFileSync(during, 'utf8')); if (d.key === key && d.read === reads[key]) fs.renameSync(d.from, d.to); }
      return sha ? Response.json({ number: Number(pr[2]), state: 'open', head: { sha, ref: `pr-${pr[2]}` }, base: { ref: 'main' }, title: 'T', user: { login: 'dev' }, mergeable: true, html_url: `https://github.com/${key.replace('#', '/pull/')}`, labels: [] }) : Response.json({ message: 'Not Found' }, { status: 404 });
    }
    const list = u.pathname.match(/^\/repos\/(.+)\/issues\/(\d+)\/comments$/);
    if (list) return Response.json(writes().map((w, i) => ({ ...w, id: i + 1 })).filter((w) => w.method === 'POST' && w.path === u.pathname).map((w) => ({ id: w.id, body: w.body.body, user: { login: 'miu' }, html_url: `https://github.com/${list[1]}/pull/${list[2]}#issuecomment-${w.id}` })));
    const reviews = u.pathname.match(/^\/repos\/(.+)\/pulls\/(\d+)\/reviews$/);
    if (reviews) return Response.json(writes().map((w, i) => ({ ...w, id: i + 1 })).filter((w) => w.method === 'POST' && w.path === u.pathname).map((w) => ({ id: w.id, body: w.body.body, user: { login: 'miu' }, html_url: `https://github.com/${reviews[1]}/pull/${reviews[2]}#pullrequestreview-${w.id}` })));
    return Response.json([]);
  }
  if (fs.existsSync(path.join(dir, 'refuse')) && fs.readFileSync(path.join(dir, 'refuse'), 'utf8') === u.pathname) return Response.json({ message: 'no' }, { status: 403 });
  fs.appendFileSync(path.join(dir, 'writes.jsonl'), `${JSON.stringify({ at: Date.now(), method, path: u.pathname, body: body ? JSON.parse(body) : null })}\n`);
  const comment = u.pathname.match(/^\/repos\/(.+)\/issues\/(\d+)\/comments$/);
  const review = u.pathname.match(/^\/repos\/(.+)\/pulls\/(\d+)\/reviews$/);
  if (review) return Response.json({ html_url: `https://github.com/${review[1]}/pull/${review[2]}#pullrequestreview-${writes().length}` });
  return Response.json(comment ? { html_url: `https://github.com/${comment[1]}/pull/${comment[2]}#issuecomment-${writes().length}` } : {}, { status: method === 'POST' ? 201 : 200 });
};
