import path from 'node:path';

export function runReportUrl(publicUrl, runsDir, runDir) {
  const directory = path.resolve(runDir);
  const name = path.basename(directory);
  if (path.dirname(directory) !== path.resolve(runsDir)
      || !/^[\w-][\w.-]{0,179}$/.test(name)
      || name === 'settings' || name === 'stats') return null;
  try {
    const url = new URL(publicUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || url.pathname !== '/') return null;
    url.hash = name;
    return url.href;
  } catch {
    return null;
  }
}
