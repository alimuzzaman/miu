// A stack provider that keeps its stacks in runs/.stacks.json, as xSpeed's does, and builds none.
// runs/.want-fails holds the number of a pull request whose stack cannot be asked for.
import fs from 'node:fs';
import path from 'node:path';
const none = () => {};
export const stack = {
  available: () => true, grantSessions: none, endSessions: () => [], keepSessions: none, rendererStub: none,
  prepareRun: async () => ({ hubs: {}, infra: [{ what: 'The pr Hub stack pr-hub-3 is not ready: the build of this commit failed', blocking: true }] }),
  createStacks: ({ runsDir }) => {
    const file = path.join(runsDir, '.stacks.json');
    const all = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
    const add = (key, s) => { const a = all(); if (!a[key]) fs.writeFileSync(file, JSON.stringify({ ...a, [key]: { key, state: 'waiting', ...s } })); };
    const fails = (n) => { let bad = null; try { bad = fs.readFileSync(path.join(runsDir, '.want-fails'), 'utf8'); } catch { return; } if (bad === String(n)) throw new Error('no such branch'); };
    return { want: (repo, n) => fails(n) ?? add(repo + '#' + n, { name: 'pr-hub-' + n }), wantBase: () => add('base', { name: 'pr-hub-base', permanent: true }),
      observe: none, scan: async () => {}, view: () => null, list: () => Object.values(all()), reload: none };
  },
};
