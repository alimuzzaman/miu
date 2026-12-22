#!/usr/bin/env node
// rexenv's MCP server, for a dashboard that cleans up: its sites are the rows
// of $FAKE_REX/sites.json. $FAKE_REX/during.json ({ from, to }) moves a folder
// right after the sites were listed.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dir = process.env.FAKE_REX, file = path.join(dir, 'sites.json');
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  let out = {};
  if (method === 'tools/call' && params.name === 'list_sites') {
    out = read(file);
    const d = read(path.join(dir, 'during.json'));
    if (d) { fs.rmSync(path.join(dir, 'during.json')); fs.renameSync(d.from, d.to); }
  } else if (method === 'tools/call') { fs.writeFileSync(file, JSON.stringify(read(file).filter((s) => s.id !== params.arguments.site_id))); out = { deleted: true }; }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } }));
});
