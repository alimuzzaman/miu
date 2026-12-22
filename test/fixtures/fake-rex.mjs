#!/usr/bin/env node
// rexenv, for a dashboard that cleans up: its sites are the rows of
// $FAKE_REX/sites.json. `rex --json site info <domain>` answers with one, and
// without arguments it is the MCP server, whose delete takes the docroot too
// and whose services are down.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const file = path.join(process.env.FAKE_REX, 'sites.json');
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
if (process.argv.includes('info')) {
  console.log(JSON.stringify({ site: { origin: 'agent', ...read().find((s) => s.domain === process.argv.at(-1)) } }));
  process.exit();
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  let out = {};
  if (method === 'tools/call' && params.name === 'list_sites') out = read();
  else if (method === 'tools/call' && params.name === 'stack_status') out = { services: [{ name: 'mysql', running: false }] };
  else if (method === 'tools/call') {
    const gone = read().find((s) => s.id === params.arguments.site_id);
    fs.writeFileSync(file, JSON.stringify(read().filter((s) => s !== gone && s.id !== gone.id)));
    if (gone.path) fs.rmSync(gone.path, { recursive: true });
    out = { deleted: true };
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } }));
});
