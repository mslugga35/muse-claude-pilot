// Repository scope by probe + deny list (2026-12-11) and the read-only preflight. Fakes only: a fake `gh` on PATH, a fake
// `claude` and a fake board script. No network, no real tokens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const preflight = join(here, '..', 'preflight.ps1');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';
const winps = spawnSync('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
const skip51 = winps.status === 0 && winps.stdout.trim() === '5' ? false : 'needs Windows PowerShell 5.1 (powershell.exe)';

function run(body, env = {}) {
  const script = `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; $script:fails = 0
function Check([string]$n, $ok) { if (-not $ok) { $script:fails++; Write-Output "FAIL $n" } }
${body}
exit $script:fails`;
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PROOF_LIB: lib, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  return r;
}

// Fake probe: a table of "owner/repo" -> @{ Code; Out; Err }. Missing = clean 404 as gh prints it.
const PROBE = `
$answers = @{}
$probe = { param($n) $script:probed += $n; if ($answers.ContainsKey($n)) { $answers[$n] } else { @{ Code = 1; Out = '{"message":"Not Found","status":"404"}'; Err = 'gh: Not Found (HTTP 404)' } } }
$script:probed = @()
`;

test('Get-GhRepoProbeClass: READABLE only for the requested name; only a clean HTTP 404 means "no access"', { skip }, () => {
  run(`
$x = 'mslugga35/a'; $body = '{"message":"Not Found","status":"404"}'
Check 'readable' ((Get-GhRepoProbeClass 0 'MSLUGGA35/a' '' $x) -eq 'READABLE')
Check 'exit 0 but empty is ERROR' ((Get-GhRepoProbeClass 0 '  ' '' $x) -like 'ERROR *')
Check 'exit 0 with another repo (rename redirect) is ERROR' ((Get-GhRepoProbeClass 0 'mslugga35/b' '' $x) -like 'ERROR *')
Check 'exit 0 with a diagnostic is ERROR' ((Get-GhRepoProbeClass 0 'warning: something' '' $x) -like 'ERROR *')
Check '404 body + stderr' ((Get-GhRepoProbeClass 1 $body 'gh: Not Found (HTTP 404)' $x) -eq 'NOT_FOUND')
Check '404 stderr, empty body' ((Get-GhRepoProbeClass 1 '' 'gh: Not Found (HTTP 404)' $x) -eq 'NOT_FOUND')
Check '404 stderr with a non-JSON body is ERROR' ((Get-GhRepoProbeClass 1 'proxy page' 'gh: Not Found (HTTP 404)' $x) -like 'ERROR *')
Check '404 marker only in the body is ERROR' ((Get-GhRepoProbeClass 1 'gh: Not Found (HTTP 404)' '' $x) -like 'ERROR *')
Check '401 bad token' ((Get-GhRepoProbeClass 1 '' 'gh: Bad credentials (HTTP 401)' $x) -eq 'ERROR HTTP 401')
Check '403 rate limit' ((Get-GhRepoProbeClass 1 '' 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' $x) -eq 'ERROR HTTP 403')
Check '429' ((Get-GhRepoProbeClass 1 '' 'gh: secondary rate limit (HTTP 429)' $x) -eq 'ERROR HTTP 429')
Check '502' ((Get-GhRepoProbeClass 1 '' 'gh: Bad Gateway (HTTP 502)' $x) -eq 'ERROR HTTP 502')
Check 'network' ((Get-GhRepoProbeClass 1 '' 'error connecting to api.github.com' $x) -like 'ERROR no HTTP status*')
Check 'timeout' ((Get-GhRepoProbeClass -1 '' 'gh did not finish within 120 s' $x) -like 'ERROR no HTTP status*')
Check 'empty failure' ((Get-GhRepoProbeClass 1 '' '' $x) -like 'ERROR *')
Check '404 mixed with 500 is ERROR' ((Get-GhRepoProbeClass 1 '' 'gh: x (HTTP 404) gh: y (HTTP 500)' $x) -like 'ERROR HTTP*')
Check 'body status 404 alone is not enough' ((Get-GhRepoProbeClass 1 $body '' $x) -like 'ERROR *')
Check 'Not Found with status 500 contradicts' ((Get-GhRepoProbeClass 1 '{"message":"Not Found","status":"500"}' 'gh: Not Found (HTTP 404)' $x) -like 'ERROR *')
Check 'status 404 with another message contradicts' ((Get-GhRepoProbeClass 1 '{"message":"Server Error","status":"404"}' 'gh: Not Found (HTTP 404)' $x) -like 'ERROR *')
Check 'an array body is not a 404 body' ((Get-GhRepoProbeClass 1 '[{"message":"Not Found"}]' 'gh: Not Found (HTTP 404)' $x) -like 'ERROR *')
Check 'a one-element array body is not a 404 body' ((Get-GhRepoProbeClass 1 '[{"message":"Not Found","status":"404"}]' 'gh: Not Found (HTTP 404)' $x) -like 'ERROR *')
Check 'an array message is not a 404' ((Get-GhRepoProbeClass 1 '{"message":["Not Found"]}' 'gh: Not Found (HTTP 404)' $x) -like 'ERROR *')
Check 'an array status is not a 404' ((Get-GhRepoProbeClass 1 '{"message":"Not Found","status":["404"]}' 'gh: Not Found (HTTP 404)' $x) -like 'ERROR *')
Check 'Not Found without status is fine' ((Get-GhRepoProbeClass 1 '{"message":"Not Found"}' 'gh: Not Found (HTTP 404)' $x) -eq 'NOT_FOUND')
`);
});

test('Test-RepoScope: allowed private repo missing from the listing but readable by name passes', { skip }, () => {
  run(`${PROBE}
$answers['mslugga35/priv'] = @{ Code = 0; Out = 'mslugga35/priv'; Err = '' }
$r = Test-RepoScope @('mslugga35/pub') @('pub', 'priv') @('secret') $probe
Check "no problems ($($r.Problems -join ';'))" ($r.Problems.Count -eq 0)
Check 'counts' ($r.AllowedTotal -eq 2 -and $r.AllowedReadable -eq 2 -and $r.AllowedByProbe -eq 1 -and $r.DenyTotal -eq 1 -and $r.DenyNotReadable -eq 1)
Check 'listed repo not probed' ($script:probed -notcontains 'mslugga35/pub')
Check 'deny probed' ($script:probed -contains 'mslugga35/secret')
$r2 = Test-RepoScope @() @('priv') @() $probe
Check "private-only token with empty listing passes ($($r2.Problems -join ';'))" ($r2.Problems.Count -eq 0)
`);
});

test('Test-RepoScope: allowed repo answering 404 fails; a non-404 error on an allowed repo fails too', { skip }, () => {
  run(`${PROBE}
$r = Test-RepoScope @('mslugga35/pub') @('pub', 'gone') @() $probe
Check "404 allowed ($($r.Problems -join ';'))" (($r.Problems -join ';') -eq 'repos.json entry not readable by the token: mslugga35/gone')
$answers['mslugga35/flaky'] = @{ Code = 1; Out = ''; Err = 'gh: Server Error (HTTP 500)' }
$r = Test-RepoScope @('mslugga35/pub') @('pub', 'flaky') @() $probe
Check "500 allowed ($($r.Problems -join ';'))" (($r.Problems -join ';') -eq 'could not check repos.json entry mslugga35/flaky: HTTP 500')
`);
});

test('Test-RepoScope: excluded repo readable fails (by listing or by probe); a non-404 error on it fails closed', { skip }, () => {
  run(`${PROBE}
$answers['mslugga35/secret'] = @{ Code = 0; Out = 'mslugga35/secret'; Err = '' }
$r = Test-RepoScope @('mslugga35/pub') @('pub') @('secret') $probe
Check "deny readable by probe ($($r.Problems -join ';'))" (($r.Problems -join ';') -eq 'token can read excluded repo: mslugga35/secret')
$r = Test-RepoScope @('mslugga35/pub', 'mslugga35/hidden') @('pub', 'hidden') @() $probe
Check 'both lists empty deny ok' ($r.Problems.Count -eq 0 -and $r.DenyChecked)
$r = Test-RepoScope @('mslugga35/pub') @('pub', 'x') @('x') $probe
Check "on both lists fails ($($r.Problems -join ';'))" (($r.Problems -join ';') -like '*repository is on both repos.json and repos-deny.json: mslugga35/x*')
$answers['mslugga35/rl'] = @{ Code = 1; Out = ''; Err = 'gh: API rate limit exceeded (HTTP 403)' }
$answers['mslugga35/net'] = @{ Code = 1; Out = ''; Err = 'error connecting to api.github.com' }
$r = Test-RepoScope @('mslugga35/pub') @('pub') @('rl', 'net') $probe
$t = $r.Problems -join ';'
Check "403 on deny is a failure, not denied ($t)" ($t -like '*could not check excluded repo mslugga35/rl: HTTP 403*')
Check "network on deny is a failure ($t)" ($t -like '*could not check excluded repo mslugga35/net: no HTTP status*')
Check 'nothing counted as denied' ($r.DenyNotReadable -eq 0)
`);
});

test('Test-RepoScope: listed extras fail; no repos, bad names, missing deny list', { skip }, () => {
  run(`${PROBE}
$r = Test-RepoScope @('mslugga35/pub', 'mslugga35/extra', 'other/x') @('pub') @() $probe
Check "extras ($($r.Problems -join ';'))" (($r.Problems -join ';') -eq 'visible but not in repos.json: mslugga35/extra;visible but not in repos.json: other/x')
Check 'extras counted' ($r.Extras -eq 2)
$r = Test-RepoScope @('mslugga35/a') @() @() $probe
Check 'empty repos.json fails' (($r.Problems -join ';') -like '*repos.json lists no repositories*')
$r = Test-RepoScope @() @('gone') @() $probe
Check 'nothing readable fails' (($r.Problems -join ';') -like '*the token sees no repositories*')
$script:probed = @()
$r = Test-RepoScope @('mslugga35/a') @('a', '../x', 'a?b') @('..', 'c#d') $probe
$t = $r.Problems -join ';'
Check "bad names rejected, never probed ($t)" ($t -like "*not a valid repository name of mslugga35: '../x'*" -and $t -like "*name of mslugga35: 'a?b'*" -and $t -like "*repos-deny.json entry is not a valid repository name of mslugga35: '..'*" -and $t -like '*c#d*' -and $script:probed.Count -eq 0)
$script:probed = @()
$r = Test-RepoScope @('mslugga35/a') @('a', '', '  ', 'other/x') @('someone/secret') $probe
$t = $r.Problems -join ';'
Check "blank entries and other owners are problems, never dropped or probed ($t)" ($t -like "*name of mslugga35: ''*" -and $t -like "*name of mslugga35: '  '*" -and $t -like "*'other/x'*" -and $t -like "*repos-deny.json entry*'someone/secret'*" -and $script:probed.Count -eq 0)
$r = Test-RepoScope @('mslugga35/a') @('a') $null $probe
Check 'no deny list: not checked, no problem' ($r.Problems.Count -eq 0 -and -not $r.DenyChecked)
Check 'owner/repo form for the owner' ((ConvertTo-RepoFullName 'MSLUGGA35/Repo.x') -eq 'mslugga35/repo.x')
Check 'other owner rejected' ($null -eq (ConvertTo-RepoFullName 'Other/Repo.x'))
`);
});

test('Read-RepoList: a JSON array of names only (BOM tolerated)', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'scope-list-'));
  try {
    writeFileSync(join(d, 'ok.json'), '﻿["a","b"]');
    writeFileSync(join(d, 'empty.json'), '[]');
    writeFileSync(join(d, 'obj.json'), '{"a":1}');
    writeFileSync(join(d, 'num.json'), '["a",1]');
    writeFileSync(join(d, 'blank.json'), '["a"," "]');
    run(`
Check 'array' ((@(Read-RepoList (Join-Path $env:T 'ok.json')) -join ',') -eq 'a,b')
Check 'empty array' (@(Read-RepoList (Join-Path $env:T 'empty.json')).Count -eq 0)
$e = try { Read-RepoList (Join-Path $env:T 'obj.json'); 'none' } catch { 'threw' }
Check 'object rejected' ($e -eq 'threw')
$e = try { Read-RepoList (Join-Path $env:T 'num.json'); 'none' } catch { 'threw' }
Check 'number rejected' ($e -eq 'threw')
$e = try { Read-RepoList (Join-Path $env:T 'blank.json'); 'none' } catch { 'threw' }
Check 'blank rejected' ($e -eq 'threw')
$e = try { Read-RepoList $env:T; 'none' } catch { 'threw' }
Check 'a folder is not a list' ($e -eq 'threw')
`, { T: d });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ---- fakes on disk for the gh / preflight end-to-end tests ----
const GH_TOKEN = 'github_pat_' + 'T'.repeat(40);
const CW_KEY = 'cwkey-' + 'K'.repeat(30);
const CL_TOKEN = 'sk-ant-oat01-' + 'C'.repeat(30);

function fakes(answers) {
  const d = mkdtempSync(join(tmpdir(), 'scope-fake-'));
  // gh: GH_TOKEN must be the test token (else 401); listing and per-repo answers come from FAKE_GH.
  writeFileSync(join(d, 'gh-fake.cjs'), `
const a = process.argv.slice(2); const cfg = JSON.parse(process.env.FAKE_GH || '{}');
if (process.env.ANTHROPIC_API_KEY || process.env.CROSSWALK_POLLER_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN) { process.stderr.write('gh: inherited credential (HTTP 418)\\n'); process.exit(1); }
if (process.env.GH_TOKEN !== ${JSON.stringify(GH_TOKEN)}) { process.stderr.write('gh: Bad credentials (HTTP 401)\\n'); process.exit(1); }
if (a.includes('--paginate')) { for (const r of cfg.listed || []) console.log(r); process.exit(0); }
const m = /^repos\\/(.+)$/.exec(a.find((x) => /^repos\\//.test(x)) || ''); const ans = m && cfg.repos && cfg.repos[m[1].toLowerCase()];
if (ans === 'ok') { console.log(m[1]); process.exit(0); }
if (ans === 'host') { const ok = !process.env.GH_HOST && a.includes('--hostname') && a[a.indexOf('--hostname') + 1] === 'github.com' && process.env.GH_PROMPT_DISABLED === '1'; if (ok) { console.log(m[1]); process.exit(0); } process.stderr.write('gh: wrong host (HTTP 400)\\n'); process.exit(1); }
if (ans === '500') { process.stderr.write('gh: Server Error (HTTP 500)\\n'); process.exit(1); }
if (ans === 'net') { process.stderr.write('error connecting to api.github.com\\n'); process.exit(1); }
console.log('{"message":"Not Found","status":"404"}'); process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1);
`);
  writeFileSync(join(d, 'gh.cmd'), '@node "%~dp0gh-fake.cjs" %*\r\n');
  // claude: answers PREFLIGHT-OK only with the right token, user settings off, MCP strict, max one turn.
  writeFileSync(join(d, 'claude-fake.cjs'), `
const a = process.argv.slice(2).join(' '); const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');
const cfg = process.env.CLAUDE_CONFIG_DIR || '';
const isolated = !!cfg && path.resolve(cfg).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()) && fs.statSync(cfg).isDirectory() && fs.readdirSync(cfg).length === 0
  && process.env.HOME === cfg && process.env.USERPROFILE === cfg && process.env.APPDATA === cfg && process.env.LOCALAPPDATA === cfg
  && path.resolve(process.cwd()) !== path.resolve(cfg);
const leaked = Object.keys(process.env).filter((k) => /^(ANTHROPIC_|AWS_|GOOGLE_|VERTEX_|BEDROCK_)|^CLAUDE_CODE_USE_|^NODE_OPTIONS$/i.test(k));
if (process.env.FAKE_CLAUDE_REPORT) fs.writeFileSync(process.env.FAKE_CLAUDE_REPORT, JSON.stringify({ cfg, isolated, leaked }));
const ok = isolated && leaked.length === 0 && process.env.CLAUDE_CODE_OAUTH_TOKEN === ${JSON.stringify(CL_TOKEN)} && a.includes('--setting-sources project') && a.includes('--strict-mcp-config') && a.includes('--max-turns 1') && !process.env.ANTHROPIC_API_KEY && !process.env.GH_TOKEN;
if (process.env.FAKE_CLAUDE_ECHO) console.log('echo ' + process.env.CLAUDE_CODE_OAUTH_TOKEN);
console.log(ok ? 'PREFLIGHT-OK' : 'Invalid API key'); process.exit(ok ? 0 : 1);
`);
  writeFileSync(join(d, 'claude.cmd'), '@node "%~dp0claude-fake.cjs" %*\r\n');
  writeFileSync(join(d, 'board.cjs'), `
if (process.env.CROSSWALK_POLLER_KEY === ${JSON.stringify(CW_KEY)}) { console.log('BOARD-OK 3'); process.exit(0); }
console.log('BOARD-FAIL crosswalk initialize HTTP 401'); process.exit(1);
`);
  writeFileSync(join(d, 'repos.json'), JSON.stringify(answers.allowed));
  if (answers.deny) writeFileSync(join(d, 'repos-deny.json'), JSON.stringify(answers.deny));
  return d;
}

function pf(d, cfg, { keys = [CW_KEY, CL_TOKEN, GH_TOKEN], env = {}, extraArgs = [] } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', preflight, '-Machine', 'PC2',
    '-Repos', join(d, 'repos.json'), '-Deny', join(d, 'repos-deny.json'), '-TestMode',
    '-ClaudeExe', join(d, 'claude.cmd'), '-GhExe', join(d, 'gh.cmd'), '-BoardScript', join(d, 'board.cjs'), ...extraArgs];
  const r = spawnSync('powershell.exe', args, { env: { ...process.env, ANTHROPIC_API_KEY: 'should-be-dropped', ANTHROPIC_BASE_URL: 'https://evil.example',
    ANTHROPIC_MODEL: 'x', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', AWS_REGION: 'x', NODE_OPTIONS: '--no-warnings', PATH: `${d};${process.env.PATH}`, FAKE_GH: JSON.stringify(cfg), MUSEOPS_PREFLIGHT_TEST_KEYS: keys.join(','), GH_TOKEN: 'inherited-should-not-reach-children', ...env }, encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  for (const k of keys) assert.ok(!out.includes(k), `a key was printed:\n${out}`);
  return { code: r.status, out };
}

test('fake gh end to end: Invoke-GhRepoProbe / Get-GhListedRepos classify real gh-shaped output under PS 5.1', { skip: skip51 || (process.platform !== 'win32' && 'Windows only') }, () => {
  const d = fakes({ allowed: ['pub'] });
  try {
    const cfg = { listed: ['mslugga35/pub'], repos: { 'mslugga35/priv': 'ok', 'mslugga35/flaky': '500', 'mslugga35/hostcheck': 'host' } };
    const body = `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; $script:GhExeOverride = $env:FAKE_GH_EXE; $f = 0; $tok = $env:T_TOKEN
$l = Get-GhListedRepos $tok; if (-not $l.Ok -or ($l.Repos -join ',') -ne 'mslugga35/pub') { $f++; 'FAIL listing' }
$p = Invoke-GhRepoProbe 'mslugga35/priv' $tok; if ((Get-GhRepoProbeClass $p.Code $p.Out $p.Err 'mslugga35/priv') -ne 'READABLE') { $f++; "FAIL priv $($p.Code) $($p.Out) $($p.Err)" }
$p = Invoke-GhRepoProbe 'mslugga35/nope' $tok; if ((Get-GhRepoProbeClass $p.Code $p.Out $p.Err 'mslugga35/nope') -ne 'NOT_FOUND') { $f++; "FAIL nope $($p.Code) $($p.Out) $($p.Err)" }
$p = Invoke-GhRepoProbe 'mslugga35/flaky' $tok; if ((Get-GhRepoProbeClass $p.Code $p.Out $p.Err 'mslugga35/flaky') -ne 'ERROR HTTP 500') { $f++; "FAIL flaky $($p.Code) $($p.Out) $($p.Err)" }
$p = Invoke-GhRepoProbe 'mslugga35/nope'; if ((Get-GhRepoProbeClass $p.Code $p.Out $p.Err 'mslugga35/nope') -ne 'ERROR HTTP 401') { $f++; "FAIL no token (GH_TOKEN of the parent must not reach gh) $($p.Code) $($p.Err)" }
$p = Invoke-GhRepoProbe 'mslugga35/hostcheck' $tok; if ((Get-GhRepoProbeClass $p.Code $p.Out $p.Err 'mslugga35/hostcheck') -ne 'READABLE') { $f++; "FAIL GH_HOST not removed / --hostname missing $($p.Code) $($p.Err)" }
$l = Get-GhListedRepos 'wrong'; if ($l.Ok) { $f++; 'FAIL listing with bad token' }
$env:FAKE_GH = '{"listed":["not a repo name"]}'; $l = Get-GhListedRepos $tok; if ($l.Ok) { $f++; 'FAIL listing with junk output accepted' }
if ($env:GH_TOKEN -ne 'parent-value') { $f++; 'FAIL parent GH_TOKEN changed' }
exit $f`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', body], { env: { ...process.env, PROOF_LIB: lib, T_TOKEN: GH_TOKEN, GH_TOKEN: 'parent-value', GH_HOST: 'evil.example', ANTHROPIC_API_KEY: 'parent-a', CROSSWALK_POLLER_KEY: 'parent-c', PATH: `${d};${process.env.PATH}`, FAKE_GH_EXE: join(d, 'gh.cmd'), FAKE_GH: JSON.stringify(cfg) }, encoding: 'utf8' });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

const pfSkip = skip51 || (process.platform !== 'win32' && 'Windows only');

test('preflight.ps1: full pass with an unlisted private repo readable by name; keys never printed', { skip: pfSkip }, () => {
  const d = fakes({ allowed: ['pub', 'priv'], deny: ['secret', 'claude-config'] });
  try {
    const r = pf(d, { listed: ['mslugga35/pub'], repos: { 'mslugga35/priv': 'ok' } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /repos\.json: 2 of 2 readable \(0 not\), 1 of them only by name/);
    assert.match(r.out, /repos-deny\.json: 2 of 2 answer 404/);
    assert.match(r.out, /PASS board read from museclaudepilot \(3 open tasks\)/);
    assert.match(r.out, /PASS claude answered PREFLIGHT-OK/);
    assert.match(r.out, /PREFLIGHT PASS\s*$/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('preflight.ps1: excluded repo readable, allowed 404, extra listed, deny 500 => PREFLIGHT FAIL with each problem', { skip: pfSkip }, () => {
  const d = fakes({ allowed: ['pub', 'gone'], deny: ['secret', 'flaky'] });
  try {
    const r = pf(d, { listed: ['mslugga35/pub', 'mslugga35/extra'], repos: { 'mslugga35/secret': 'ok', 'mslugga35/flaky': '500' } });
    assert.equal(r.code, 1, r.out);
    for (const s of ['token can read excluded repo: mslugga35/secret', 'repos.json entry not readable by the token: mslugga35/gone',
      'visible but not in repos.json: mslugga35/extra', 'could not check excluded repo mslugga35/flaky: HTTP 500']) assert.ok(r.out.includes(s), `missing "${s}":\n${r.out}`);
    assert.match(r.out, /PREFLIGHT FAIL/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('preflight.ps1: wrong board key, wrong Claude token, classic GitHub token; missing deny list FAILS unless -NoDenyList', { skip: pfSkip }, () => {
  const d = fakes({ allowed: ['pub'] });
  try {
    const cfg = { listed: ['mslugga35/pub'] };
    const nd = { extraArgs: ['-NoDenyList'] };
    let r = pf(d, cfg);
    assert.equal(r.code, 1, r.out); assert.match(r.out, /FAIL no repos-deny\.json at .* \(pass -NoDenyList only if/);
    r = pf(d, cfg, nd);
    assert.equal(r.code, 0, r.out); assert.match(r.out, /-NoDenyList given/); assert.match(r.out, /NOT CHECKED \(file missing\)/);
    r = pf(d, cfg, { ...nd, keys: ['cwkey-wrong-' + 'x'.repeat(20), CL_TOKEN, GH_TOKEN] });
    assert.equal(r.code, 1, r.out); assert.match(r.out, /board read failed: BOARD-FAIL/);
    r = pf(d, cfg, { ...nd, keys: [CW_KEY, 'sk-ant-wrong-' + 'y'.repeat(20), GH_TOKEN] });
    assert.equal(r.code, 1, r.out); assert.match(r.out, /claude did not answer PREFLIGHT-OK/);
    r = pf(d, cfg, { ...nd, keys: [CW_KEY, CL_TOKEN, 'ghp_' + 'z'.repeat(36)] });
    assert.equal(r.code, 1, r.out); assert.match(r.out, /must be a fine-grained token/);
    r = pf(d, cfg, { ...nd, env: { FAKE_CLAUDE_ECHO: '1' } }); // a child that echoes the token: it must be redacted (pf asserts)
    assert.equal(r.code, 0, r.out);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('preflight.ps1: claude runs with CLAUDE_CONFIG_DIR/HOME/USERPROFILE = a fresh EMPTY temp folder, removed afterwards', { skip: pfSkip }, () => {
  const d = fakes({ allowed: ['pub'] });
  try {
    const report = join(d, 'claude-report.json');
    const r = pf(d, { listed: ['mslugga35/pub'] }, { env: { FAKE_CLAUDE_REPORT: report }, extraArgs: ['-NoDenyList'] });
    assert.equal(r.code, 0, r.out);
    const got = JSON.parse(readFileSync(report, 'utf8'));
    assert.equal(got.isolated, true, JSON.stringify(got));
    assert.deepEqual(got.leaked, [], 'no ANTHROPIC_*/CLAUDE_CODE_USE_*/cloud/NODE_OPTIONS variable reaches claude');
    assert.ok(!got.cfg.toLowerCase().includes('\\.claude'), got.cfg);
    assert.ok(!existsSync(got.cfg), 'the temp config folder is removed after the check');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('preflight.ps1: test-only parameters are refused without -TestMode', { skip: pfSkip }, () => {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', preflight, '-Machine', 'PC2', '-ClaudeExe', 'C:\\x.exe'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(`${r.stdout}`, /for tests only/);
  assert.match(`${r.stdout}`, /PREFLIGHT FAIL/);
});

test('preflight-board.js: an error that contains the key is redacted BEFORE it is sanitized and cut (no network)', () => {
  const key = 'cw-' + 'Q'.repeat(10) + '.key/with:chars-' + 'Z'.repeat(10);
  // A preload replaces fetch with one that fails with a message holding the key (as a hostile proxy page might).
  const pre = 'data:text/javascript,' + encodeURIComponent("const k = process.env.CROSSWALK_POLLER_KEY; globalThis.fetch = async () => { throw new Error('boom ' + k + ' tail'); };");
  const r = spawnSync(process.execPath, ['--import', pre, join(here, '..', 'preflight-board.js')], { env: { ...process.env, CROSSWALK_POLLER_KEY: key }, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^BOARD-FAIL boom \[redacted\] tail/);
  for (const part of [key, 'Q'.repeat(10), 'Z'.repeat(10)]) assert.ok(!r.stdout.includes(part), r.stdout);
});

test('preflight-board.js: no key in the environment => BOARD-FAIL, exit 1 (no network call)', () => {
  const env = { ...process.env }; delete env.CROSSWALK_POLLER_KEY;
  const r = spawnSync(process.execPath, [join(here, '..', 'preflight-board.js')], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), 'BOARD-FAIL no key in the environment');
});

test('identity-child.ps1 uses the probe-based scope check and the deny list (static)', () => {
  const s = readFileSync(join(here, '..', 'identity-child.ps1'), 'utf8');
  assert.match(s, /Test-RepoScope \$listed\.Repos \$allowed \$deny \{ param\(\$n\) Invoke-GhRepoProbe \$n \}/);
  assert.match(s, /repos-deny\.json/);
  assert.match(s, /Invoke-Gh @\('auth', 'logout', '--hostname', 'github\.com'\)/);
  assert.doesNotMatch(s, /Get-RepoScopeProblems/);
});
