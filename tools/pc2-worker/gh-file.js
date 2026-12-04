// Read ONE file (or list one folder) of one of Matt's GitHub repos at one commit. The only way a reviews-only worker run reads
// full source files. GET only: every argument is checked against a strict pattern and passed without a shell, so it cannot
// write to GitHub, run a command or reach another owner's repo.
// Usage: node gh-file.js <repo> <commit sha> <path>     ("." lists the top folder)
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function ghArgs([repo, sha, file, ...extra]) {
  if (extra.length) throw new Error('usage: gh-file.js <repo> <commit sha> <path>');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(repo || '')) throw new Error('bad repo name (no owner, just the name)');
  if (!/^[0-9a-f]{7,40}$/.test(sha || '')) throw new Error('bad commit sha');
  if (!/^[A-Za-z0-9._@()[\] /-]{1,300}$/.test(file || '')) throw new Error('bad path');
  const parts = file.split('/').filter((p) => p && p !== '.');
  if (parts.includes('..')) throw new Error('bad path');
  return ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github.raw+json',
    `repos/mslugga35/${repo}/contents/${parts.map(encodeURIComponent).join('/')}?ref=${sha}`];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const out = execFileSync('gh', ghArgs(process.argv.slice(2)), { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, windowsHide: true, shell: false });
    let list = null;
    try { const j = JSON.parse(out); if (Array.isArray(j) && j.every((e) => e && e.path && e.type && e.sha)) list = j; } catch { /* a file */ }
    process.stdout.write(list ? `${list.map((e) => `${e.type}\t${e.size}\t${e.path}`).join('\n')}\n` : out);
  } catch (e) { process.stderr.write(`gh-file: ${String(e.stderr || e.message).slice(0, 300)}\n`); process.exitCode = 1; }
}
