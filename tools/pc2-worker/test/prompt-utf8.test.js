// The installer reads the worker prompt with `git show`. Through Windows PowerShell's console code page every non-ASCII
// character came out wrong (12-15: an em dash became three characters on PC1 and PC2). Get-GitShowUtf8 reads raw UTF-8.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';

test('Get-GitShowUtf8: an em dash and other non-ASCII text survive; LF line ends; a missing object throws', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'gitutf8-'));
  try {
    const git = (...a) => { const r = spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
    git('init', '-q'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 't');
    const text = '# PC1 WORKER INSTRUCTIONS — v2\r\nCafé → ok\r\nlast line';
    writeFileSync(join(d, 'p.md'), text, 'utf8');
    git('add', 'p.md'); git('commit', '-q', '-m', 'x');
    const script = `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB
$script:GitExeOverride = (Get-Command git).Source
$out = Get-GitShowUtf8 $env:D 'HEAD:p.md'
[IO.File]::WriteAllText((Join-Path $env:D 'out.txt'), $out)
$threw = $false; try { $null = Get-GitShowUtf8 $env:D 'HEAD:missing.md' } catch { $threw = $true }
if (-not $threw) { exit 3 }`;
    const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PROOF_LIB: lib, D: d }, encoding: 'utf8' });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.equal(readFileSync(join(d, 'out.txt'), 'utf8'), text.replace(/\r\n/g, '\n'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('worker-identity reads the prompt through Get-GitShowUtf8, not through the console', () => {
  const wi = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(wi, /\$prompt = Get-GitShowUtf8 \$cfgRepo "origin\/main:machine\/muse-worker\/worker-prompt\.\$Machine\.md"/);
  assert.match(wi, /\$cfgRepo = if \(\$ClaudeConfigRepo\) \{ \$ClaudeConfigRepo \} else \{ Join-Path \$ownerProfile '\.claude' \}/);
  assert.doesNotMatch(wi, /\$prompt = \(& git /);
});
