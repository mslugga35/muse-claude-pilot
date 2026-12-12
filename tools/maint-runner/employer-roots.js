// Lists the folders directly under a profile whose NAMES match the worker's employer guard (pc2-worker/isolation.js), so
// setup can put an explicit DENY for the job account on each. Prints one absolute path per line. Read-only.
//   node employer-roots.js <profile-dir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mentionsEmployer } from '../pc2-worker/isolation.js';

export function employerRoots(profile) {
  let names = [];
  try { names = fs.readdirSync(profile, { withFileTypes: true }); } catch { return []; }
  return names.filter((d) => d.isDirectory() && !d.isSymbolicLink() && mentionsEmployer(d.name)).map((d) => path.join(profile, d.name));
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  for (const p of employerRoots(process.argv[2])) console.log(p);
}
