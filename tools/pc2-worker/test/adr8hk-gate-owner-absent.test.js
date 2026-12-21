// ORCH-1221: the worker start gate accepts a STALE owner status (verdict OK) only while the owner has no Windows session, has not
// logged on since checkedAt, and the status is at most 72 h old; the worker-side probes still run. Everything else stays as in
// adr8hk-gate.test.js. quser and the Winlogon 7001 query are replaced through $script:GateQueryUser / $script:GateOwnerLogons (the
// harness runs under $ErrorActionPreference = 'Stop', like run-worker.ps1). Real Windows PowerShell, temp folders only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..');
const gate = join(dir, 'worker-gate.ps1');
const win = process.platform === 'win32' && spawnSync('powershell', ['-NoProfile', '-Command', 'exit 0']).status === 0;
const skip = win ? false : 'needs Windows PowerShell';
const ps = (cmd, env = {}) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', env: { ...process.env, ...env } });
const ME = win ? ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value').stdout.trim() : '';
const GUEST = win ? ps("(Get-LocalUser | Where-Object { $_.SID.Value -like '*-501' }).SID.Value").stdout.trim() : '';
const NAME = win ? ps("$f = [Security.Principal.SecurityIdentifier]::new($env:S).Translate([Security.Principal.NTAccount]).Value; $f.Substring($f.LastIndexOf('\\') + 1)", { S: ME }).stdout.trim() : '';
const OTHER_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1234'; // a well-formed SID that is not the owner
const iso = (h) => new Date(Date.now() + h * 3600e3).toISOString();

const root = mkdtempSync(join(tmpdir(), 'orch1221-'));
after(() => rmSync(root, { recursive: true, force: true }));
const gone = join(root, 'gone.bin');
const open = join(root, 'open.bin'); writeFileSync(open, 'x');
let n = 0;
const st = (o) => { const p = join(root, `st-${n++}.json`); writeFileSync(p, typeof o === 'string' ? o : JSON.stringify(o)); return p; };
// A status the worker's own probes pass (every listed path is GONE for it), so only the age rule decides.
const okStatus = (hours, extra = {}) => ({ verdict: 'OK', checkedAt: iso(hours), cacheFiles: [gone], guards: [gone], ...extra });

// The harness: dot-source the gate, optionally replace the two lookups, call the verdict. Each replaced lookup first drops a marker
// line into $env:MARK, so a test can prove a lookup was (not) called. Params come in through the environment.
const harness = join(root, 'h.ps1');
writeFileSync(harness, [
  "$ErrorActionPreference = 'Stop'",
  '. $env:GATE',
  "$mark = 'if ($env:MARK) { Add-Content -LiteralPath $env:MARK -Value x }'",
  "if ($env:QUSER_BLOCK) { $script:GateQueryUser = [scriptblock]::Create($mark + \"`n\" + $env:QUSER_BLOCK) }",
  "if ($env:EVENTS_BLOCK) { $script:GateOwnerLogons = [scriptblock]::Create('param($Since)' + \"`n\" + $mark + \"`n\" + $env:EVENTS_BLOCK) }",
  "if ($env:HIVE_BLOCK -eq 'REAL') { } elseif ($env:HIVE_BLOCK) { $script:GateOwnerHive = [scriptblock]::Create($env:HIVE_BLOCK) } else { $script:GateOwnerHive = { @('.DEFAULT') } }",
  "if ($env:LOG_OLDEST -eq 'REAL') { } elseif ($env:LOG_OLDEST) { $script:GateLogOldest = [scriptblock]::Create($env:LOG_OLDEST) } else { $script:GateLogOldest = { [datetime]::UtcNow.AddYears(-1) } }",
  '$p = @{}',
  "if ($env:OWNER_SID) { $p.OwnerSid = $env:OWNER_SID }",
  "if ($env:MAX_ABS) { $p.MaxAbsentHours = [double]$env:MAX_ABS }",
  'Get-WorkerGateVerdict $env:ST @p',
  'if ($env:SHOW_PATH) { "PATH=$script:GateLastPath" }',
].join('\r\n'));

const HDR = ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME';
const quser = (code, ...lines) => `[pscustomobject]@{ ExitCode = ${code}; Output = @(${lines.map((l) => `'${l}'`).join(', ')}) }`;
const NOBODY = quser(1, 'No User exists for *');
const OTHERS = quser(0, HDR, '>someoneelse           rdp-tcp#3           2  Active          .  12/21/2026 8:00 AM', ' guestuser                                3  Disc         1:05  12/21/2026 7:00 AM');
const NO_EVENTS = '@()';
const NO_MATCH = "$er = New-Object Management.Automation.ErrorRecord ([Exception]'No events were found that match the specified selection criteria.'), 'NoMatchingEventsFound,Microsoft.PowerShell.Commands.GetWinEventCommand', 'ObjectNotFound', $null; throw $er";
const run = (status, { sid = ME, q, e, maxAbs, mark = '', oldest = '', env = {} } = {}) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harness], {
  encoding: 'utf8', env: { ...process.env, GATE: gate, ST: status, OWNER_SID: sid, QUSER_BLOCK: q || '', EVENTS_BLOCK: e || '', MAX_ABS: maxAbs ? String(maxAbs) : '', MARK: mark, LOG_OLDEST: oldest, ...env },
}).stdout.trim();

test('orch1221-A1: a stale OK status is accepted while the owner is absent (no session, no logon since checkedAt), and the 7001 query starts 30 seconds before checkedAt', { skip }, () => {
  const s = okStatus(-5);
  assert.equal(run(st(s), { q: NOBODY, e: NO_EVENTS }), 'OK', 'quser: "No User exists" (nobody signed in)');
  assert.equal(run(st(s), { q: OTHERS, e: NO_EVENTS }), 'OK', 'other users listed, not the owner');
  assert.equal(run(st(s), { q: NOBODY, e: `'${OTHER_SID}'` }), 'OK', 'a 7001 logon of ANOTHER sid does not count');
  assert.equal(run(st(s), { q: NOBODY, e: NO_MATCH }), 'OK', 'NoMatchingEventsFound means no events');
  assert.equal(run(st(okStatus(-71.5)), { q: NOBODY, e: NO_EVENTS }), 'OK', 'inside the 72 h absent limit');
  const sinceFile = join(root, 'since.txt'); const checkedAt = iso(-5);
  assert.equal(run(st(okStatus(-5, { checkedAt })), { q: NOBODY, e: "Set-Content -LiteralPath $env:SINCE_FILE -Value ($Since.Kind.ToString() + '|' + $Since.ToString('o'))", env: { SINCE_FILE: sinceFile } }), 'OK');
  const [kind, stamp] = readFileSync(sinceFile, 'utf8').trim().split('|');
  assert.equal(kind, 'Local', 'Get-WinEvent gets a local time');
  const since = Date.parse(stamp);
  assert.ok(Math.abs(since - (Date.parse(checkedAt) - 30e3)) < 1500, `since = checkedAt - 30 s (got ${new Date(since).toISOString()} for ${checkedAt})`);
  assert.ok(Number.isFinite(since));
});

test('orch1221-A2: a stale status is BLOCKED while the owner has a session (connected or disconnected, any letter case)', { skip }, () => {
  const s = st(okStatus(-5));
  const a = run(s, { q: quser(0, HDR, `>${NAME}                console             1  Active          .  12/21/2026 8:00 AM`), e: NO_EVENTS });
  assert.match(a, /^BLOCKED status is stale and the owner is signed in \(checked .*, limit 3 h\)$/);
  assert.match(run(s, { q: quser(0, HDR, ` ${NAME.toUpperCase()}                                  2  Disc         1:05  12/21/2026 7:00 AM`), e: NO_EVENTS }), /^BLOCKED status is stale and the owner is signed in/, 'disconnected, upper case, no session name');
  assert.match(run(s, { q: quser(0, HDR, '>someoneelse   console   1  Active  .  12/21/2026 8:00 AM', ` ${NAME}   rdp-tcp#4   5  Active  .  12/21/2026 8:30 AM`), e: NO_EVENTS }), /^BLOCKED status is stale and the owner is signed in/, 'owner on a later line');
});

test('orch1221-A3: quser results that are not a clear "no session" are UNKNOWN and BLOCK (other exit codes, no text, no result, an exception)', { skip }, () => {
  const s = st(okStatus(-5));
  const unknown = /^BLOCKED status is stale and owner presence unknown: .*\(checked /;
  assert.match(run(s, { q: quser(1, 'Some other failure'), e: NO_EVENTS }), unknown, 'exit 1 without "No User exists"');
  assert.match(run(s, { q: quser(1), e: NO_EVENTS }), unknown, 'exit 1, no output');
  assert.match(run(s, { q: quser(5, 'Access is denied'), e: NO_EVENTS }), unknown, 'exit 5');
  assert.match(run(s, { q: quser(0), e: NO_EVENTS }), unknown, 'exit 0 with nothing printed');
  assert.match(run(s, { q: "throw 'boom'", e: NO_EVENTS }), unknown, 'quser throws');
  assert.match(run(s, { q: '$null', e: NO_EVENTS }), unknown, 'no result object');
  assert.match(run(s, { q: "[pscustomobject]@{ ExitCode = 'x'; Output = @('a') }", e: NO_EVENTS }), unknown, 'exit code that is not a number');
});

test('orch1221-A4: an owner logon (Winlogon 7001) since checkedAt BLOCKS, even though the owner has no session now; an unreadable event log BLOCKS', { skip }, () => {
  const s = st(okStatus(-5));
  assert.match(run(s, { q: NOBODY, e: `'${OTHER_SID}', '${ME}'` }), /^BLOCKED status is stale and there was an owner logon since checkedAt \(checked /);
  assert.match(run(s, { q: NOBODY, e: `'${ME.toLowerCase()}'` }), /^BLOCKED status is stale and there was an owner logon since checkedAt/, 'SID compare ignores case');
  const unknown = /^BLOCKED status is stale and owner presence unknown: /;
  assert.match(run(s, { q: NOBODY, e: "throw 'Attempted to perform an unauthorized operation.'" }), unknown, 'any other error from the query');
  assert.match(run(s, { q: NOBODY, e: "$er = New-Object Management.Automation.ErrorRecord ([Exception]'x'), 'SomethingElse,Microsoft.PowerShell.Commands.GetWinEventCommand', 'NotSpecified', $null; throw $er" }), unknown, 'an error id that is not NoMatchingEventsFound');
  assert.match(run(s, { q: NOBODY, e: "'?'" }), unknown, 'an event with no readable SID');
  assert.match(run(s, { q: NOBODY, e: "'not a sid'" }), unknown, 'a value that is not a SID');
});

test('orch1221-A5: older than -MaxAbsentHours (default 72) BLOCKS even when the owner is absent; the limit is a parameter', { skip }, () => {
  assert.match(run(st(okStatus(-73)), { q: NOBODY, e: NO_EVENTS }), /^BLOCKED status is stale and older than the 72 h owner-absent limit \(checked .*, limit 3 h\)$/);
  assert.match(run(st(okStatus(-5)), { q: NOBODY, e: NO_EVENTS, maxAbs: 4 }), /^BLOCKED status is stale and older than the 4 h owner-absent limit/);
  assert.equal(run(st(okStatus(-5)), { q: NOBODY, e: NO_EVENTS, maxAbs: 6 }), 'OK');
});

test('orch1221-A6: without an owner SID the gate is exactly as before: stale BLOCKS and neither lookup is called', { skip }, () => {
  const mark = join(root, 'mark-nosid.txt');
  const r = run(st(okStatus(-5)), { sid: '', q: NOBODY, e: NO_EVENTS, mark });
  assert.match(r, /^BLOCKED status is stale \(checked \S+, limit 3 h\)$/);
  assert.ok(!existsSync(mark), 'quser and the event query were not called');
  assert.match(run(st(okStatus(-5)), { sid: '   ', q: NOBODY, e: NO_EVENTS }), /^BLOCKED status is stale \(checked/, 'a blank SID counts as none');
});

test('orch1221-A7: a fresh status takes the same path as before (no lookups at all), and its probes still decide', { skip }, () => {
  const mark = join(root, 'mark-fresh.txt');
  assert.equal(run(st(okStatus(-1)), { q: "throw 'must not run'", e: "throw 'must not run'", mark }), 'OK');
  assert.equal(run(st(okStatus(-2.9)), { q: "throw 'must not run'", e: "throw 'must not run'", mark }), 'OK');
  assert.ok(!existsSync(mark), 'no lookup for a fresh status');
  assert.match(run(st(okStatus(-1, { guards: [root] })), { q: "throw 'must not run'", mark }), /^BLOCKED worker can list /);
  assert.ok(!existsSync(mark));
});

test('orch1221-A8: on the absent path the worker-side probes still run: a listable guard, a readable cache file, or a missing list BLOCKS', { skip }, () => {
  const set = (o) => st(okStatus(-5, o));
  assert.equal(run(set(), { q: NOBODY, e: NO_EVENTS }), 'OK', 'control');
  assert.match(run(set({ guards: [root] }), { q: NOBODY, e: NO_EVENTS }), /^BLOCKED worker can list /);
  assert.match(run(set({ cacheFiles: [open] }), { q: NOBODY, e: NO_EVENTS }), /^BLOCKED worker can read cache file open\.bin/);
  assert.match(run(st({ verdict: 'OK', checkedAt: iso(-5) }), { q: NOBODY, e: NO_EVENTS }), /^BLOCKED status lists no cacheFiles\/guards/);
});

test('orch1221-A9: absence never rescues a status that is not OK, is future-dated or has no valid time; a bad or unknown owner SID BLOCKS', { skip }, () => {
  const lookups = { q: NOBODY, e: NO_EVENTS };
  assert.match(run(st(okStatus(-5, { verdict: 'DRIFT', exposed: ['a'] })), lookups), /^BLOCKED owner check verdict DRIFT/);
  assert.match(run(st(okStatus(-5, { verdict: 'ok' })), lookups), /^BLOCKED owner check verdict ok/);
  assert.match(run(st(okStatus(2)), lookups), /^BLOCKED status is dated in the future/);
  assert.match(run(st(okStatus(-5, { checkedAt: 'yesterday' })), lookups), /^BLOCKED status has no valid checkedAt/);
  assert.match(run(st(okStatus(-5)), { ...lookups, sid: 'not-a-sid' }), /^BLOCKED status is stale and the configured owner SID is not valid/);
  assert.match(run(st(okStatus(-5)), { ...lookups, sid: 'S-1-5-21-111-222-333-4444' }), /^BLOCKED status is stale and owner presence unknown: the owner SID does not resolve/);
});

test('orch1221-A10: the real lookups work under $ErrorActionPreference = Stop (quser stderr must not throw) and the real query tells "no events" apart', { skip }, () => {
  const cmd = [
    "$ErrorActionPreference = 'Stop'", '. $env:GATE',
    '$r = & $script:GateQueryUser', 'Write-Output ("Q|" + $r.ExitCode.GetType().Name + "|" + @($r.Output).Count)',
    // The same call with an account no session has: exit 1 + "No User exists" on stderr, which `& quser 2>&1` turns into a throw under Stop.
    "$psi = New-Object Diagnostics.ProcessStartInfo; $psi.FileName = Join-Path $env:WINDIR 'System32\\quser.exe'; $psi.Arguments = 'orch1221-nobody'; $psi.UseShellExecute = $false; $psi.RedirectStandardError = $true; $psi.RedirectStandardOutput = $true; $pp = [Diagnostics.Process]::Start($psi); $err = $pp.StandardError.ReadToEnd(); $pp.WaitForExit()",
    'Write-Output ("N|" + $pp.ExitCode + "|" + ($err -match "No User exists"))',
    'try { Write-Output ("O|" + (([datetime](& $script:GateLogOldest)) -lt [datetime]::UtcNow.AddDays(-1))) } catch { Write-Output ("O|err|" + $_.Exception.Message) }',
    'try { $e = @(& $script:GateOwnerLogons (Get-Date).AddMinutes(-1)); Write-Output ("E|ok|" + $e.Count) } catch { Write-Output ("E|err|" + $_.FullyQualifiedErrorId) }',
    'try { $e = @(& $script:GateOwnerLogons (Get-Date).AddDays(-60)); Write-Output ("L|ok|" + (@($e | Where-Object { $_ -notmatch "^S-1-" }).Count)) } catch { Write-Output ("L|err|" + $_.FullyQualifiedErrorId) }',
  ].join('\n');
  const f = join(root, 'real.ps1'); writeFileSync(f, cmd);
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { encoding: 'utf8', env: { ...process.env, GATE: gate } });
  const out = r.stdout.trim().split(/\r?\n/);
  assert.match(out[0], /^Q\|Int32\|\d+$/, r.stdout + r.stderr);
  assert.match(out[1], /^N\|1\|True$/, 'quser exits 1 and says "No User exists" on stderr when nobody matches');
  assert.equal(out[2], 'O|True', 'the real oldest-record lookup returns a time');
  assert.match(out[3], /^E\|(ok\|\d+|err\|NoMatchingEventsFound.*)$/, 'a clean answer or exactly the no-events error');
  assert.match(out[4], /^L\|(ok\|0|err\|NoMatchingEventsFound.*)$/, 'every 7001 event yields a SID string');
});

test('orch1221-A11: run-worker.ps1 passes config.json "ownerSid" to the gate; without the key a stale status blocks as before', { skip }, () => {
  const base = join(root, 'base'); const app = join(base, 'app'); mkdirSync(app, { recursive: true });
  copyFileSync(join(dir, 'run-worker.ps1'), join(app, 'run-worker.ps1')); copyFileSync(gate, join(app, 'worker-gate.ps1'));
  const la = join(root, 'la'); mkdirSync(la);
  const go = (cfg) => {
    writeFileSync(join(base, 'config.json'), JSON.stringify({ claudePath: 'x', driftStatus: st(okStatus(-5)), ...cfg }));
    rmSync(join(la, 'muse-ops-worker'), { recursive: true, force: true });
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(app, 'run-worker.ps1')], { encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: la } });
    const log = join(la, 'muse-ops-worker', 'worker.log');
    return { code: r.status, log: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  };
  const without = go({});
  assert.equal(without.code, 3); assert.match(without.log, /"event":"GATE_BLOCKED"/); assert.match(without.log, /status is stale \(checked/); assert.doesNotMatch(without.log, /owner/i);
  // A SID the gate must reject proves the value reached Get-WorkerGateVerdict without a real quser call.
  const bad = go({ ownerSid: 'not-a-sid' });
  assert.equal(bad.code, 3); assert.match(bad.log, /"event":"GATE_BLOCKED"/); assert.match(bad.log, /status is stale and the configured owner SID is not valid/);
  const empty = go({ ownerSid: '' });
  assert.equal(empty.code, 3); assert.match(empty.log, /status is stale \(checked/);
});

test('orch1221-A12: the installer records the owner SID in config.json next to driftStatus (only where the gate is on)', { skip }, () => {
  const wi = readFileSync(join(dir, 'worker-identity.ps1'), 'utf8');
  // ownerSid only when no owner task with an S4U/Password logon and no owner service exists (review 12-21 F1); else the exception stays off.
  assert.match(wi, /\$noHiveTasks = @\(Get-ScheduledTask \| Where-Object \{ \(& \$isOwner \$_\.Principal\.UserId\) -and \(\[string\]\$_\.Principal\.LogonType -in 'S4U', 'Password'\) \}\)/);
  assert.match(wi, /\$ownerSvcs = @\(Get-CimInstance Win32_Service \| Where-Object \{ & \$isOwner \$_\.StartName \}\)/);
  assert.match(wi, /if \(\$noHiveTasks\.Count -or \$ownerSvcs\.Count\) \{\r?\n[^\r\n]*exception OFF[^\r\n]*\r?\n\s*\} else \{\r?\n\s*\$cfgOut\.ownerSid = \$gateOwner\r?\n\s*\}/);
  assert.equal((wi.match(/\$cfgOut\.ownerSid =/g) || []).length, 1);
  assert.ok(wi.indexOf('$cfgOut.driftStatus = $statusFile') < wi.indexOf('$cfgOut.ownerSid = $gateOwner'));
  assert.match(wi, /\$gateOwner = @\(Get-CimInstance Win32_UserProfile \| Where-Object \{ \$_\.LocalPath -ieq \$ownerProfile\.TrimEnd\('\\'\) \}/);
});

test('orch1221-A13: Get-GateLineNamesOwner: whole-name match only, case-insensitive, names with spaces, long names cut by quser', { skip }, () => {
  const cases = [
    ['>mpmmo                 rdp-tcp#8           1  Active          3  12/17/2026 10:45 PM', 'mpmmo', true],
    [' MPMMO                                      2  Disc         1:05  12/17/2026 7:00 AM', 'mpmmo', true],
    ['mpmmo', 'mpmmo', true],
    [' mpmmo2                console             1  Active', 'mpmmo', false],
    [' xmpmmo                console             1  Active', 'mpmmo', false],
    [' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME', 'mpmmo', false],
    ['>Matt Morales          console             1  Active', 'Matt Morales', true],
    ['>Matt Morales          console             1  Active', 'Matt', true],
    ['>Mattias               console             1  Active', 'Matt', false],
    ['>averyveryverylongname console             1  Active', 'averyveryverylongnameindeed', true],
    ['>averyveryverylongnam  console             1  Active', 'averyveryverylongnameindeed', true],
    ['>averyveryverylongnam  console             1  Active', 'averyveryverylongnam', true],
    ['>short                 console             1  Active', 'shortername', false],
  ];
  const script = ['. $env:GATE', ...cases.map(([l, nm], i) => `Write-Output (Get-GateLineNamesOwner $env:L${i} $env:N${i})`)].join('\n');
  const f = join(root, 'lines.ps1'); writeFileSync(f, script);
  const env = {}; cases.forEach(([l, nm], i) => { env[`L${i}`] = l; env[`N${i}`] = nm; });
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { encoding: 'utf8', env: { ...process.env, GATE: gate, ...env } });
  const got = r.stdout.trim().split(/\r?\n/).map((x) => x === 'True');
  cases.forEach(([l, nm, want], i) => assert.equal(got[i], want, `${JSON.stringify(nm)} in ${JSON.stringify(l)}`));
});

test('orch1221-A14: end to end with the REAL quser and event log: a stale status is accepted for an account with no session and no logon (the built-in Guest)', { skip: skip || (GUEST ? false : 'no built-in Guest account') }, () => {
  const g = run(st(okStatus(-5)), { sid: GUEST, env: { HIVE_BLOCK: 'REAL', LOG_OLDEST: 'REAL' } });
  assert.equal(g, 'OK', `real lookups, owner = Guest: ${g}`);
});

// ORCH-1221 follow-up: the owner's user hive must not be loaded (HKEY_USERS\<sid>, <sid>_Classes), and the path taken is exposed.
const runH = (status, { hive, ...o } = {}) => run(status, { ...o, env: { ...(o.env || {}), HIVE_BLOCK: hive || '', SHOW_PATH: '1' } });
const pathOf = (out) => out.split(/\r?\n/).map((s) => s.trim());

test('orch1221-A15: a loaded owner hive (HKEY_USERS\\<sid> or <sid>_Classes) BLOCKS even when quser and the event log say absent; other hives do not', { skip }, () => {
  const s = st(okStatus(-5)); const base = { q: NOBODY, e: NO_EVENTS };
  assert.deepEqual(pathOf(runH(s, { ...base, hive: "'.DEFAULT','S-1-5-18','" + OTHER_SID + "'" })), ['OK', 'PATH=owner-absent']);
  assert.deepEqual(pathOf(runH(s, { ...base, hive: "'.DEFAULT'" })), ['OK', 'PATH=owner-absent']);
  assert.match(runH(s, { ...base, hive: `'${ME}'` }), /^BLOCKED status is stale and the owner profile is loaded \(checked /);
  assert.match(runH(s, { ...base, hive: `'${ME.toLowerCase()}_Classes'` }), /^BLOCKED status is stale and the owner profile is loaded/);
  assert.match(runH(s, { ...base, hive: `'${ME}_Classes'` }), /^BLOCKED status is stale and the owner profile is loaded/);
  assert.match(runH(s, { ...base, hive: "throw 'denied'" }), /^BLOCKED status is stale and owner presence unknown: /);
});

test('orch1221-A16: GateLastPath is fresh for a fresh status, owner-absent only when the exception was used, and the real HKEY_USERS lookup lists names', { skip }, () => {
  assert.deepEqual(pathOf(runH(st(okStatus(-1)), { q: "throw 'x'", e: "throw 'x'", hive: "throw 'x'" })), ['OK', 'PATH=fresh']);
  assert.ok(pathOf(runH(st(okStatus(-5)), { q: NOBODY, e: NO_EVENTS, hive: "'.DEFAULT'" }))[1] === 'PATH=owner-absent');
  assert.ok(!pathOf(runH(st(okStatus(-5)), { sid: '', q: NOBODY, e: NO_EVENTS })).includes('PATH=owner-absent'), 'no SID, no exception');
  const f = join(root, 'hive.ps1'); writeFileSync(f, ". $env:GATE\r\n$n = @(& $script:GateOwnerHive)\r\n'N=' + $n.Count + ' sys=' + ($n -contains 'S-1-5-18')");
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { encoding: 'utf8', env: { ...process.env, GATE: gate } });
  assert.match(r.stdout, /N=\d+ sys=True/, r.stdout + r.stderr);
});

test('orch1221-A17: run-worker.ps1 logs GATE_OWNER_ABSENT when it passes the gate on the owner-absent path (and not otherwise)', { skip }, () => {
  const t = readFileSync(join(dir, 'run-worker.ps1'), 'utf8');
  assert.match(t, /GateLastPath -eq 'owner-absent'[\s\S]{0,300}GATE_OWNER_ABSENT/);
});

// ORCH-1221 security review fixes (F1-F5, F7).
const stripComments = (t) => t.split(/\r?\n/).map((l) => l.replace(/^\s*#.*$/, '')).join('\n');
const gateText = readFileSync(gate, 'utf8');

test('orch1221-A18: F3 a System log that no longer reaches back to checkedAt BLOCKS (even with no events); an unreadable or empty log start BLOCKS', { skip }, () => {
  const checkedAt = iso(-5); const s = st(okStatus(-5, { checkedAt })); const base = { q: NOBODY, e: NO_MATCH };
  const at = (secAfter) => `[datetime]'${new Date(Date.parse(checkedAt) + secAfter * 1000).toISOString()}'`;
  assert.match(run(s, { ...base, oldest: at(0) }), /^BLOCKED status is stale and the System log no longer reaches back to checkedAt \(checked /);
  assert.match(run(s, { ...base, oldest: at(-29) }), /^BLOCKED status is stale and the System log no longer reaches back/, 'the log must reach back 30 s before checkedAt');
  assert.equal(run(s, { ...base, oldest: at(-31) }), 'OK');
  assert.match(run(s, { ...base, oldest: "throw 'denied'" }), /^BLOCKED status is stale and owner presence unknown: /);
  assert.match(run(s, { ...base, oldest: '$null' }), /^BLOCKED status is stale and owner presence unknown: /);
});

test('orch1221-A19: F4/F5/F7 the gate does not use $env:WINDIR or Get-WinEvent (EventLogReader + XPath, system folder from .NET); header carries the residual and why the hive covers every logon type', { skip }, () => {
  const code = stripComments(gateText);
  assert.doesNotMatch(code, /\$env:WINDIR|Get-WinEvent|\$env:SystemRoot/i);
  assert.match(code, /GetFolderPath\('System'\)/);
  assert.match(code, /Diagnostics\.Eventing\.Reader\.EventLogReader/);
  assert.match(code, /EventID=7001/); assert.match(code, /Provider\[@Name='Microsoft-Windows-Winlogon'\]/); assert.match(code, /TimeCreated\[@SystemTime>=/);
  assert.match(code, /AddSeconds\(-30\)/); assert.doesNotMatch(code, /AddMinutes\(-2\)/);
  assert.match(gateText, /moment the\s+# owner's processes stop/); assert.match(gateText, /installer sets ownerSid only when no\s+# owner scheduled task uses an S4U or Password logon/); assert.match(gateText, /runas \/noprofile/);
});

test('orch1221-A20: Get-GateLookupCheck reports yes/no for quser seeing the owner, the System log and HKEY_USERS', { skip }, () => {
  const f = join(root, 'lc.ps1');
  writeFileSync(f, ['. $env:GATE', "$script:GateQueryUser = [scriptblock]::Create($env:QB)", "$script:GateLogOldest = { [datetime]::UtcNow.AddDays(-9) }", "$script:GateOwnerLogons = { param($s) @() }", "$script:GateOwnerHive = [scriptblock]::Create($env:HB)", '(Get-GateLookupCheck $env:SID) -join " "'].join('\r\n'));
  const go = (QB, HB) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { encoding: 'utf8', env: { ...process.env, GATE: gate, SID: ME, QB, HB } }).stdout.trim();
  assert.equal(go(quser(0, HDR, `>${NAME}  console  1  Active`), `'${ME}'`), 'OWNER_SEEN_BY_QUSER=yes SYSTEM_LOG_READABLE=yes HKU_READABLE=yes');
  assert.equal(go(OTHERS, `'${ME}'`), 'OWNER_SEEN_BY_QUSER=no SYSTEM_LOG_READABLE=yes HKU_READABLE=yes');
  assert.equal(go(NOBODY, "'.DEFAULT'"), 'OWNER_SEEN_BY_QUSER=no SYSTEM_LOG_READABLE=yes HKU_READABLE=no');
  assert.equal(go("throw 'x'", "throw 'x'"), 'OWNER_SEEN_BY_QUSER=no SYSTEM_LOG_READABLE=yes HKU_READABLE=no');
});

test('orch1221-A21: verify-gate-lookups.ps1 prints the three yes/no lines and FAILS when quser does not list the owner', { skip: skip || (GUEST ? false : 'no built-in Guest account') }, () => {
  const v = (sid) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'verify-gate-lookups.ps1'), '-OwnerSid', sid, '-OutFile', join(root, 'vout.txt')], { encoding: 'utf8' });
  const g = v(GUEST); // Guest has no session: quser cannot list it, which is exactly the failing positive control
  assert.equal(g.status, 1, g.stdout + g.stderr);
  assert.match(g.stdout, /^OWNER_SEEN_BY_QUSER=no\r?\nSYSTEM_LOG_READABLE=(yes|no)\r?\nHKU_READABLE=no\r?\n?$/);
  assert.match(readFileSync(join(root, 'vout.txt'), 'utf8'), /OWNER_SEEN_BY_QUSER=no/);
  const noSid = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'verify-gate-lookups.ps1')], { encoding: 'utf8' });
  assert.equal(noSid.status, 2); assert.match(noSid.stdout, /^NO_OWNER_SID/);
});

test('orch1221-A22: F1 the owner-side check also runs on lock, remote disconnect and console disconnect (SessionStateChange triggers), only where a gate status is written', { skip }, () => {
  const lib = join(dir, 'drift-task.ps1');
  const r = spawnSync('powershell', ['-NoProfile', '-Command', `. '${lib}'; $d = New-DriftTaskDefinition 'C:\\x\\d' 'PC1' 'C:\\x\\l.json' 'PC\\o' 'C:\\s.json'; $d.Triggers.Count; $d.Triggers | ForEach-Object { $_.CimClass.CimClassName + ':' + $_.StateChange + ':' + $_.UserId }; '---'; (New-DriftTaskDefinition 'C:\\x\\d' 'PC1' 'C:\\x\\l.json' 'PC\\o').Triggers.Count`], { encoding: 'utf8' });
  const lines = r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  assert.equal(lines[0], '5', r.stdout + r.stderr);
  assert.deepEqual(lines.slice(1, 3), ['MSFT_TaskTimeTrigger::', 'MSFT_TaskLogonTrigger::PC\\o'], 'hourly and logon triggers are kept');
  assert.deepEqual(lines.slice(3, 6), ['MSFT_TaskSessionStateChangeTrigger:7:PC\\o', 'MSFT_TaskSessionStateChangeTrigger:4:PC\\o', 'MSFT_TaskSessionStateChangeTrigger:2:PC\\o']);
  assert.equal(lines[7], '2', 'no gate status, no extra triggers');
});

test('orch1221-A23: F2 the installer proof runs the gate lookups AS THE WORKER (both the password run and the -Update task run) and fails unless all three are yes', { skip }, () => {
  const wi = readFileSync(join(dir, 'worker-identity.ps1'), 'utf8'); const ip = readFileSync(join(dir, 'identity-proof.ps1'), 'utf8');
  assert.match(wi, /\+ @\(if \(\$gateNeeded\) \{ "gate\|\$gateOwner" \}\)/);
  assert.match(wi, /SYSTEM_LOG_READABLE=yes\( \|\$\)'/); assert.match(wi, /HKU_READABLE=yes\( \|\$\)'/);
  assert.doesNotMatch(wi, /-ne 'GATE-LOOKUPS OWNER_SEEN_BY_QUSER=yes/, 'quser is informational, not a pass condition');
  assert.match(wi, /required worker line missing: GATE-LOOKUPS/);
  assert.match(ip, /like 'gate\|\*'[\s\S]*Get-GateLookupCheck/);
  assert.match(ip, /\$_ -notlike 'gate\|\*'/, 'the gate line is not probed as an owner path');
});

// ORCH-1221 presence fix (measured on PC1, 2026-12-21): quser run by the batch-logon worker does not list other users' sessions.
test('orch1221-A24: quser not listing the owner is no evidence of absence: a loaded hive BLOCKS in every quser answer that is not an error; only quser errors and listings also block', { skip }, () => {
  const s = st(okStatus(-5)); const loaded = `'${ME}'`;
  for (const q of [NOBODY, OTHERS]) assert.match(runH(s, { q, e: NO_EVENTS, hive: loaded }), /^BLOCKED status is stale and the owner profile is loaded/);
  assert.equal(runH(s, { q: NOBODY, e: NO_EVENTS, hive: "'.DEFAULT'" }).split(/\r?\n/)[0], 'OK');
  assert.match(runH(s, { q: quser(1, 'Some other failure'), e: NO_EVENTS, hive: "'.DEFAULT'" }), /^BLOCKED status is stale and owner presence unknown/, 'a quser error still blocks');
  // The hive check also covers a logon type quser never shows (S4U, batch, RunAs): nothing in quser, hive loaded.
  assert.match(runH(s, { q: NOBODY, e: NO_EVENTS, hive: `'${ME}_Classes'` }), /^BLOCKED status is stale and the owner profile is loaded/);
});

test('orch1221-A25: the positive control passes on the log and the hive; quser is informational. Header states the measured limit', { skip }, () => {
  const f = join(root, 'lc2.ps1');
  writeFileSync(f, ['. $env:GATE', "$script:GateQueryUser = { [pscustomobject]@{ ExitCode = 1; Output = @('No User exists for *') } }", "$script:GateLogOldest = { [datetime]::UtcNow.AddDays(-9) }", "$script:GateOwnerLogons = { param($s) @() }", "$script:GateOwnerHive = { @($env:SID) }", '(Get-GateLookupCheck $env:SID) -join " "'].join('\r\n'));
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { encoding: 'utf8', env: { ...process.env, GATE: gate, SID: ME } });
  assert.equal(r.stdout.trim(), 'OWNER_SEEN_BY_QUSER=no SYSTEM_LOG_READABLE=yes HKU_READABLE=yes', 'the batch-logon worker case: quser blind, hive seen');
  const v = readFileSync(join(dir, 'verify-gate-lookups.ps1'), 'utf8');
  assert.match(v, /-in 'SYSTEM_LOG_READABLE=no', 'HKU_READABLE=no'/); assert.doesNotMatch(v, /\*=no/);
  assert.match(gateText, /cannot enumerate other users' sessions: quser run\s+# as the worker did not list the owner's active RDP session \(measured on PC1, 2026-12-21\)/);
  assert.doesNotMatch(gateText, /quser shows the owner has no session now/);
});
