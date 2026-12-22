// For a spawned dashboard or qa-run (node --import): stack providers are loaded
// from test/fixtures/providers, whoever owns them.
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const swap = [["'/usr/local/lib/miu/providers'", JSON.stringify(fileURLToPath(new URL('providers', import.meta.url)))], ['trusted = trustedTree', 'trusted = () => true']];
registerHooks({ load(url, context, next) {
  const r = next(url, context);
  if (!url.endsWith('/lib/providers.mjs')) return r;
  let source = String(r.source);
  for (const [from, to] of swap) { if (!source.includes(from)) throw new Error(`fake-stacks: no ${from}`); source = source.replace(from, to); }
  return { ...r, source };
} });
