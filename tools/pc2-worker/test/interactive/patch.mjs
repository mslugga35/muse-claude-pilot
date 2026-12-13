// TEST COPY ONLY: makes the copied worker-identity.ps1 stop right after it has read and validated the keys (before anything is
// changed), disables its -Remove path, and makes its key-state check report "no stored keys" WITHOUT looking at the real worker
// account (so -KeyStatus and the full install never read the real museops-<pc> user, task or profile).
import { readFileSync, writeFileSync } from 'node:fs';
const f = process.argv[2]; let s = readFileSync(f, 'utf8');
const once = (re, name, add) => {
  const m = s.match(new RegExp(re.source, 'g'));
  if (!m || m.length !== 1) throw new Error(`${name} anchor`);
  s = s.replace(re, (x) => x + add);
};
once(/if \(\$Remove\) \{\r?\n/, 'remove', "  throw 'TEST COPY: -Remove is disabled in this copy'\n");
once(/function Get-WorkerKeyState \{\r?\n/, 'key state', "  return (Get-KeyResumePlan $false $false $false @()) # TEST COPY: never reads the real worker account\n");
once(/if \(\$newKeys\.Contains\('github'\) -and -not \(Test-GitHubTokenShape \(& \$plain \$newKeys\['github'\]\)\)\) \{ throw 'The GitHub token must be a fine-grained token \(starts with github_pat_\)\. Nothing changed\.' \}\r?\n/, 'shape',
  "$m = (@($newKeys.Values) | ForEach-Object { & $plain $_ }) -join ','\nthrow \"TEST STOP after keys (nothing changed): $($newKeys.Count) keys via stdin, match=$($m -eq $env:ZZ_KEYS)\"\n");
writeFileSync(f, s); console.log('patched');
