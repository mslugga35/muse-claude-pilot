// TEST COPY ONLY: makes the copied worker-identity.ps1 stop right after it has read and validated the keys (before anything is
// changed), and disables its -Remove path, so the real-console test can never touch the real worker.
import { readFileSync, writeFileSync } from 'node:fs';
const f = process.argv[2]; let s = readFileSync(f, 'utf8');
const a = "if ($Remove) {\n"; if (s.split(a).length !== 2) throw new Error('remove anchor');
s = s.replace(a, a + "  throw 'TEST COPY: -Remove is disabled in this copy'\n");
const b = "if (-not $ghShape) { throw 'The GitHub token must be a fine-grained token (starts with github_pat_). Nothing changed.' }\n";
if (s.split(b).length !== 2) throw new Error('shape anchor');
s = s.replace(b, b + "$m = (@($k1, $k2, $k3) | ForEach-Object { & $plain $_ }) -join ','\nthrow \"TEST STOP after keys (nothing changed): 3 keys via stdin, match=$($m -eq $env:ZZ_KEYS)\"\n");
writeFileSync(f, s); console.log('patched');
