import fs from 'node:fs';

// The whole text or, after a full disk, a kill or a power cut, what was there before. Throws when it is not saved.
export function saveFile(file, text) {
  const tmp = `${file}.tmp`, fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
