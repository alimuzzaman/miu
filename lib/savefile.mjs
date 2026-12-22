import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// The whole text or, after a full disk, a kill or a power cut, what was there before. Throws when it is not saved.
export function saveFile(file, text) {
  const tmp = `${file}.tmp`, fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

// The same for a file of its own folder that only this account may use. What
// stands in its place (a pipe, a link) is never opened, only replaced; a folder
// there is an error.
export function saveOwn(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`, fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

// The text of a plain file of this account's own: one link, and nobody else may
// write it (an ACL mask that lets the agent write shows as group write). Throws
// for anything else, and never waits on a pipe.
export function readOwn(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o022) || (process.getuid && st.uid !== process.getuid())) throw new Error(`${path.basename(file)} is not a plain file of this account`);
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}
