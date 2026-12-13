// Regression (b4jss2): setup-machine.ps1 @762f1e8 shipped with a parse error ("$stamp:" read as a scope-qualified
// variable), so the owner's one command would have failed before step 1. Every .ps1 under tools/ must parse.
// Uses pwsh (on ubuntu-latest CI runners) or Windows PowerShell; skips only when neither exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const toolsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const files = readdirSync(toolsDir, { recursive: true })
  .filter((f) => String(f).endsWith('.ps1'))
  .map((f) => join(toolsDir, String(f)));

const shell = ['pwsh', 'powershell'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);

test('every tools/**/*.ps1 parses', { skip: shell ? false : 'no PowerShell on this runner' }, () => {
  assert.ok(files.length > 0, 'found no .ps1 files');
  const script =
    '$bad = 0; foreach ($f in $env:PS1_FILES.Split([char]10)) { $e = $null; ' +
    '[void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$e); ' +
    'foreach ($x in $e) { $bad++; Write-Output ("{0}:{1}: {2}" -f $f, $x.Extent.StartLineNumber, $x.Message) } }; exit $bad';
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, PS1_FILES: files.join('\n') },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `PowerShell parse errors:\n${r.stdout}${r.stderr}`);
});

// The installers run under Windows PowerShell 5.1 only (worker-identity.ps1 refuses pwsh), so parse with THAT parser too.
const winps = spawnSync('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
const has51 = winps.status === 0 && winps.stdout.trim() === '5';
test('every tools/**/*.ps1 parses under Windows PowerShell 5.1', { skip: has51 ? false : 'powershell.exe (Windows PowerShell 5.1) not present on this runner' }, () => {
  assert.ok(files.length > 0, 'found no .ps1 files');
  const script =
    '$bad = 0; foreach ($f in $env:PS1_FILES.Split([char]10)) { $e = $null; ' +
    '[void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$e); ' +
    'foreach ($x in $e) { $bad++; Write-Output ("{0}:{1}: {2}" -f $f, $x.Extent.StartLineNumber, $x.Message) } }; exit $bad';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PS1_FILES: files.join('\n') }, encoding: 'utf8' });
  assert.equal(r.status, 0, `Windows PowerShell 5.1 parse errors:\n${r.stdout}${r.stderr}`);
});
