// setup-exec-account.ps1 (P0-1218 B3): structure assertions only. The script is NEVER run here: it changes accounts, tasks, ACLs and
// network filters. It is parsed and its text is checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n'); // checkout line endings must not matter
const SETUP = read('setup-exec-account.ps1');
const PROOF = read('exec-proof.ps1');
const CHILD = read('exec-token-child.ps1');
// The script without comment-only lines, so words in comments never satisfy or break a check.
const code = (s) => s.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
const SC = code(SETUP);

const shell = ['powershell.exe', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
test('the three exec scripts parse', { skip: shell ? false : 'no PowerShell on this runner' }, () => {
  const files = ['setup-exec-account.ps1', 'exec-proof.ps1', 'exec-token-child.ps1', 'logon-right.ps1'].map((f) => path.join(dir, f));
  const script = '$bad = 0; foreach ($f in $env:PS1_FILES.Split([char]10)) { $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$e); foreach ($x in $e) { $bad++; Write-Output ("{0}:{1}: {2}" -f $f, $x.Extent.StartLineNumber, $x.Message) } }; exit $bad';
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PS1_FILES: files.join('\n') }, encoding: 'utf8' });
  assert.equal(r.status, 0, `parse errors:\n${r.stdout}${r.stderr}`);
});

test('the script has the DryRun, Remove and ClaudeToken switches and the account/task names of the approved scope', () => {
  const param = /param\(([\s\S]*?)\)\s*\n\$ErrorActionPreference/.exec(SETUP)[1];
  for (const s of ['DryRun', 'Remove', 'ClaudeToken']) assert.match(param, new RegExp(`\\[switch\\]\\$${s}\\b`), s);
  for (const p of ['PortWindow', 'BlockFile', 'ClaudeExe', 'Probes']) assert.match(param, new RegExp(`\\$${p}\\b`), p);
  assert.match(SC, /\$user = "\$\{broker\}x"/); assert.match(SC, /\$broker = "museops-\$\(\$Machine\.ToLower\(\)\)"/);
  assert.match(SC, /\$task = "MuseOps-\$\{Machine\}Exec"/);
  assert.match(SC, /"\$Machine-exec"/);
  for (const d of ['app', 'in', 'out', 'work']) assert.ok(SC.includes(`"$base\\${d}"`) || SC.includes(`$${d === 'app' ? 'app' : ''}`) || SC.includes(`'${d}'`), d);
  assert.match(SC, /exit 1/);
});

test('no mutating call runs outside Apply (dry run changes nothing)', () => {
  assert.match(SC, /function Apply\(\[string\]\$What, \[scriptblock\]\$Act\) \{ if \(\$DryRun\)/);
  // Every top-level call of a state-changing cmdlet sits inside an Apply block, a helper that is only reached through one, or the Remove/finally paths guarded by -not $DryRun.
  const mut = /\b(New-LocalUser|Remove-LocalUser|Enable-LocalUser|Register-ScheduledTask|RegisterTask|Unregister-ScheduledTask|Remove-ItemProperty|Add-LocalGroupMember|\[IO\.File\]::WriteAllText)\b/g;
  const lines = SC.split('\n'); let depth = 0; const bad = [];
  // Track "inside Apply { ... }" by brace depth from the line that opens it.
  let applyDepth = null;
  lines.forEach((l, i) => {
    if (applyDepth === null && /\bApply\b.*\{\s*$/.test(l)) applyDepth = depth;
    if (/\bApply\b.*\{.*\}\s*$/.test(l)) { /* one-line Apply */ }
    else if (mut.test(l) && applyDepth === null && !/Apply /.test(l) && !/function |-not \$DryRun|\$DryRun -eq \$false/.test(l)) bad.push(`${i + 1}: ${l.trim().slice(0, 400)}`);
    mut.lastIndex = 0;
    for (const ch of l) { if (ch === '{') depth++; else if (ch === '}') depth--; }
    if (applyDepth !== null && depth <= applyDepth && !/\bApply\b.*\{\s*$/.test(l)) applyDepth = null;
  });
  // Allowed leftovers: the guarded finally block, the proof run (after the DryRun return) and the wrapping functions of Stop/Remove-Exec.
  const allowed = bad.filter((b) => !/Unregister-ScheduledTask|Enable-LocalUser|Remove-LocalUser|Enable-ScheduledTask|WriteAllText|Remove-ItemProperty/.test(b));
  assert.deepEqual(allowed, []);
});

test('the reparse-point check runs before the first icacls call, and again right before the folder ACLs', () => {
  const firstCheck = SC.indexOf('Assert-NoReparse\n');
  const firstAcl = Math.min(...['Invoke-AclStep (', "Invoke-AclStep @($parent", "Invoke-Acl @($parent, '/save'"].map((s) => SC.indexOf(s)).filter((i) => i >= 0));
  assert.ok(firstCheck > 0 && firstCheck < firstAcl, `${firstCheck} < ${firstAcl}`);
  assert.match(SC, /ReparsePoint/); assert.match(SC, /REFUSED, a link/); assert.match(SC, /Get-UnsafeTreeItems/);
  const folderAcl = SC.lastIndexOf("Invoke-AclStep (@($base, '/inheritance:r'");
  const second = SC.lastIndexOf('Assert-NoReparse', folderAcl);
  assert.ok(second > SC.indexOf('make app, in, out, work'), 'second check after the folders exist, before their ACLs');
  // The parent: backed up first, restore command printed, protected, admin/SYSTEM full.
  assert.ok(SC.indexOf("'/save'") < SC.indexOf("Invoke-AclStep @($parent, '/inheritance:r'"));
  assert.match(SC, /to put the old ACL back:\s+icacls[^\n]*\/restore/);
  assert.match(SC, /'\*S-1-5-32-544:\(OI\)\(CI\)F', '\*S-1-5-18:\(OI\)\(CI\)F'/);
});

test('the folders get protected ACLs with the approved roles', () => {
  for (const f of ['$base', '$app', '"$base\\in"', '"$base\\out"', '"$base\\work"']) assert.ok(SC.includes(`Invoke-AclStep (@(${f}, '/inheritance:r', '/grant:r')`), f);
  assert.match(SC, /\$app, '\/inheritance:r'[\s\S]*?\$\{execGrant\}:\(OI\)\(CI\)RX/);                       // app: exec RX
  const inLine = SC.split('\n').find((l) => l.includes('"$base\\in", \'/inheritance:r\''));
  assert.match(inLine, /\$\{brokerGrant\}:\(RX,WD,AD\)/); assert.match(inLine, /\$\{brokerGrant\}:\(OI\)\(CI\)\(IO\)\(M\)/); assert.match(inLine, /\$\{execGrant\}:\(OI\)\(CI\)RX/);   // in: broker write, exec read
  assert.match(SC, /"\$base\\out"[\s\S]*?\$\{execGrant\}:\(RX,WD,AD\)[\s\S]*?\$\{brokerGrant\}:\(OI\)\(CI\)RX/);       // out: exec write, broker read
  assert.match(SC, /"\$base\\work"[\s\S]*?\$\{execGrant\}:\(OI\)\(CI\)M/);                                   // work: exec only (plus admins)
  assert.doesNotMatch(SC.slice(SC.indexOf('"$base\\work"'), SC.indexOf('"$base\\work"') + 200), /\$\{brokerGrant\}/);
});

test('the task is a Password logon with the password kept in memory only; the broker may start it, nothing more', () => {
  assert.match(SC, /New-ScheduledTaskPrincipal[^\n]*-LogonType Password/);
  assert.doesNotMatch(SC, /-LogonType S4U/);
  assert.match(SC, /RegisterTask\(\$task,[^\n]*, 6, [^\n]*\$script:once, 1\)/);   // 1 = TASK_LOGON_PASSWORD
  assert.match(SC, /GRGX;;;\$wsid\)/);                                         // broker: read + execute (start)
  assert.doesNotMatch(SC, /\(A;;(FA|GA|GW|GRGW|WD|WO)[^)]*;;;\$wsid/);          // never write/change for the broker
  assert.match(SC, /\$sp\.Disable = \$true/);                                  // real task registered switched off
  // The password is never shown, logged or saved.
  assert.doesNotMatch(SC, /(Write-Host|Write-Output|Out-File|Set-Content|Add-Content|WriteAllText|Write-Verbose|Write-Debug|Write-Error)[^\n]*\$(script:)?once\b/);
  assert.doesNotMatch(SC, /(Out-File|Set-Content|WriteAllText|>>?)[^\n]*\$(script:)?pw\b/);
});

test('the logon rights: batch granted, network, interactive, RDP and service logon denied, batch never denied', () => {
  assert.match(SC, /\$deniedEarly = 'SeDenyNetworkLogonRight', 'SeDenyRemoteInteractiveLogonRight', 'SeDenyServiceLogonRight'/);
  assert.match(SC, /\$deniedLate = 'SeDenyInteractiveLogonRight'/); assert.match(SC, /\$denied = \$deniedEarly \+ \$deniedLate/);
  assert.match(SC, /foreach \(\$r in \$deniedEarly\) \{ & \(Join-Path \$PSScriptRoot 'logon-right\.ps1'\) -Sid \$script:sid -Right \$r \}/);
  assert.match(SC, /foreach \(\$r in \$deniedLate\) \{ & \(Join-Path \$PSScriptRoot 'logon-right\.ps1'\) -Sid \$script:sid -Right \$r \}/);
  assert.match(SC, /logon-right\.ps1'\) -Sid \$script:sid\n/);   // the default right = SeBatchLogonRight
  assert.doesNotMatch(SC, /SeDenyBatchLogonRight/);
  assert.match(read('logon-right.ps1'), /'SeDenyServiceLogonRight'/);
  // The token child needs an interactive-type logon: the deny rights come AFTER it.
  assert.ok(SC.indexOf('exec-token-child.ps1') < SC.indexOf('deny interactive logon (after the token step)'));
});

test('the Claude token never reaches output, a file, a command line or a log', () => {
  const secrets = ['tok', 'raw', 'ss', 'm', 'cand'];
  for (const [name, text] of [['setup', SC], ['child', code(CHILD)], ['proof', code(PROOF)]]) {
    for (const v of secrets) {
      assert.doesNotMatch(text, new RegExp(`(Write-Host|Write-Output|Write-Warning|Write-Verbose|Write-Debug|Write-Error|Write-Information|Out-File|Set-Content|Add-Content|Tee-Object|Out-String|echo)[^\\n]*\\$${v}\\b(?!\\.Success)`), `${name}: $${v}`);
    }
  }
  assert.doesNotMatch(SC, /\$tok\b[^\n]*(>|>>) /);
  assert.doesNotMatch(SC, /Arguments\s*=[^\n]*\$(tok|raw|m)\b/);                   // never on a command line
  assert.doesNotMatch(SC, /-ArgumentList[^\n]*\$(tok|raw)\b/);
  assert.match(SC, /StandardInput\.WriteLine\(\$tok\)/);                           // handed over as data on stdin
  assert.match(SC, /& \$ClaudeExe setup-token/);                                   // output stays in a variable
  assert.match(SC, /Marshal\]::SecureStringToBSTR/);                               // fallback prompt is hidden (-AsSecureString)
  assert.match(SC, /Read-Host[^\n]*-AsSecureString/);
  assert.match(CHILD, /\[Console\]::In\.ReadLine\(\)/);
  assert.match(CHILD, /ProtectedData\]::Protect\([\s\S]*?'CurrentUser'\)/);
  assert.doesNotMatch(CHILD, /\$env:(TEMP|TMP)|Out-File|Set-Content/);
  assert.match(CHILD, /\$env:LOCALAPPDATA/);
  assert.ok(SC.includes("$tok = $null"));
  // M6: the PRIMARY path is a visible run of setup-token plus a hidden paste; the BSTR is freed; stdout capture is the secondary try.
  const vis = SC.indexOf("Start-Process -FilePath $ClaudeExe -ArgumentList 'setup-token' -NoNewWindow -Wait");
  assert.ok(vis > 0 && vis < SC.indexOf("& $ClaudeExe setup-token"), 'visible run first, capture second');
  assert.ok(SC.indexOf("Read-Host '  Paste the token (hidden)' -AsSecureString") > vis);
  assert.match(SC, /ZeroFreeBSTR\(\$bstr\)/); assert.match(SETUP, /# SECONDARY: take it from claude's own stdout/);
  assert.doesNotMatch(SC, /(Write-Host|Write-Output)[^\n]*\$cand\b/);
});

test('network: one isolated set of wrappers over the per-SID library; the block list is required; the window is passed on', () => {
  assert.match(SC, /\. \(Join-Path \$PSScriptRoot 'net-filter-lib\.ps1'\)/, 'the library is dot-sourced (it has no parameters)');
  assert.match(SC, /function Install-ExecNet\(\[string\]\$Sid\) \{ Install-MuseNetAccount -Sid \$Sid -Low \$lo -High \$hi -Listed \(Get-ExecNetList\) -RequireBlockList \}/);
  assert.match(SC, /function Remove-ExecNet\(\[string\]\$Sid\) \{ \[MuseNet\]::Remove\(\$Sid\) \}/);
  assert.match(SC, /\[MuseNet\]::Verify\(\$Sid, \[MuseNet\]::Plan\(\$lo, \$hi, \$null, \(Get-ExecNetList\), \$true\)\)/);
  assert.match(SC, /-BlockFile <local json of the owner''s public addresses> is required/);
  assert.match(SC, /Get-MuseNetBlockList \$BlockFile/, 'the block file ACL check of the library is used');
  assert.doesNotMatch(SC, /net-filter\.ps1'\) @a|-Sid \$Sid -Verify|BlockSmtp/, 'no call to the old assumed interface is left');
  assert.match(SC, /Overlaps 8900-8999|overlaps 8900-8999/);
});

test('the proof list covers every required item, and each is checked by name', () => {
  // DENIED: owner profile and others' profiles, the review worker's and test account's folders, config and creds of other accounts.
  assert.match(SC, /\$list\.Add\(\$d\)[\s\S]*?\$\(\$env:SystemDrive 'Users'\)|Join-Path \$env:SystemDrive 'Users'/);
  assert.match(SC, /foreach \(\$d in @\(\$me\) \+/);                               // the owner's profile
  assert.match(SC, /"\$\{broker\}t"/);                                             // the test account's profile
  assert.match(SC, /foreach \(\$d in \$Machine, "\$Machine-tests", "\$Machine-status"\)/);   // review worker + test account folders
  assert.match(SC, /\$parent\\\$Machine\\config", "\$parent\\\$Machine\\creds"/);
  assert.match(SC, /muse-ops-worker\\creds/);                                      // creds of the other accounts
  assert.match(SC, /reg\|SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon\|DefaultPassword/);
  assert.match(SC, /Get-NetRoute -DestinationPrefix '0\.0\.0\.0\/0'/);             // LAN: the gateway, plus private examples
  assert.match(SC, /'192\.168\.0\.1'/);
  assert.match(SC, /127\.0\.0\.1\|\$\(\$lo - 1\)/);                                // loopback outside the window
  assert.match(SC, /foreach \(\$p in 25, 465, 587, 2525\) \{ \$list\.Add\("port\|8\.8\.8\.8\|\$p"\) \}/);   // SMTP
  assert.match(SC, /TASKREG-DENIED/);                                              // registering a task must fail or be cleaned
  // Verdicts: BLOCKED for ports, DENIED or ABSENT for the registry value, DENIED for the rest.
  assert.match(SC, /BLOCKED \$w/); assert.match(SC, /ABSENT \$w/); assert.match(SC, /DENIED \$w/);
  // ALLOWED lines, each required by name.
  for (const w of ['HTTPS-OK', 'WORK-OK', 'APP-READ-OK', 'OUT-OK', 'WINDOW-OK', 'TASK-LOCKED', 'BITS-REFUSED', 'CREDENTIALS-NONE', 'ENV-KEYS-NONE', 'BOARD-GITHUB-KEYS-NONE', 'PROOF-END', 'ADMIN-NO', 'WRITE-DENIED app', 'WRITE-DENIED in']) {
    assert.ok(SC.includes(`'${w}'`), `required in setup: ${w}`);
    if (!/ |-/.test(w) || w.startsWith('WRITE')) assert.ok(PROOF.includes(w.replace(/ .*/, '')) || PROOF.includes(w), `emitted in proof: ${w}`);
  }
  assert.match(SC, /missing: TOKEN-OK/);
  assert.match(SC, /FAIL \$_/);                                                    // every failure printed by name
  // Real attempts in the proof script.
  assert.match(PROOF, /Process\]::Start\(\$psi\)/); assert.match(PROOF, /Register-ScheduledTask/); assert.match(PROOF, /OpenSubKey/);
  assert.match(PROOF, /AccessDenied/); assert.match(PROOF, /api\.anthropic\.com/);
});

test('the real task is enabled only after every proof line passed; any failure switches everything off', () => {
  const pass = SC.indexOf("[IO.File]::WriteAllText((Join-Path $base 'setup\\passed.txt')");
  const enable = SC.indexOf('Enable-ScheduledTask -TaskName $task');
  const fail = SC.indexOf("throw 'the proof FAILED'");
  assert.ok(fail > 0 && fail < pass && pass < enable, 'throw on any problem, then the marker, then enable');
  assert.match(SC, /if \(\$ClaudeToken\) \{ Enable-LocalUser \$user; Enable-ScheduledTask/);
  assert.match(SC, /if \(-not \$passed\) \{ Disable-ScheduledTask -TaskName \$task[^\n]*Disable-LocalUser \$user/);
  assert.ok(SC.indexOf('finally {', enable) > enable);
});

test('-Remove deletes the task, account and filters, keeps the folders and prints what is left', () => {
  const rm = SC.slice(SC.indexOf('if ($Remove) {'), SC.indexOf('$wu = Get-LocalUser $broker'));
  for (const w of ['Remove-Exec', 'Remove-ExecNet', 'LEFT for you', 'REVOKE', 'delete them yourself', 'acl-backups']) assert.ok(rm.includes(w), w);
  assert.doesNotMatch(rm, /Remove-Item -(Recurse|Force)[^\n]*\$base|\brmdir\b|\brd \//);
  assert.match(SC, /Unregister-ScheduledTask -TaskName \$n -TaskPath '\\' -Confirm:\$false/);
  assert.match(SC, /Remove-LocalUser \$user/);
});

test('integration with the runner: base64 DPAPI token file, exec.json, runner files and setup\\passed.txt', () => {
  assert.match(CHILD, /ToBase64String\(\[Security\.Cryptography\.ProtectedData\]::Protect\(/);
  assert.match(CHILD, /claude-token\.b64/); assert.match(CHILD, /TOKENFILE=/);
  assert.match(PROOF, /FromBase64String\(/);
  for (const k of ['claudePath', 'nodePath', 'tokenFile', 'limitMinutes', 'budgetUsd']) assert.match(SC, new RegExp(`${k} = `), k);
  assert.match(SC, /Join-Path \$app 'exec\.json'|\(Join-Path \$app 'exec\.json'\)/);
  assert.ok(SC.indexOf("'exec.json'") < SC.indexOf("Step 'Proof"), 'exec.json exists before the proof');
  // Integrated review B2: the copy list is DERIVED from what the runner and setup actually load, not a fixed string.
  const listed = new Set([...(/\$runnerFiles = ([^\r\n]+)/.exec(SC)[1] + (/\$appFiles = @\(([^)]*)\)/.exec(SC)[1])).matchAll(/'([\w.-]+\.(?:ps1|js|cjs))'/g)].map((m) => m[1]));
  const RUNNER = read('exec-runner.js'); const RUNPS = read('run-exec.ps1');
  const needed = new Set([
    ...[...RUNNER.matchAll(/from '\.\/([\w.-]+\.(?:js|cjs))'/g)].map((m) => m[1]),
    ...[...RUNNER.matchAll(/'([\w.-]+\.ps1)'/g)].map((m) => m[1]),
    ...[...RUNPS.matchAll(/(?:\$PSScriptRoot|\$here|\$app)[\\'", ]+([\w.-]+\.(?:ps1|js|cjs))(?![\w])/gi)].map((m) => m[1]),
    ...[...SC.matchAll(/\$app\\([\w.-]+\.(?:ps1|js|cjs))(?![\w])/g)].map((m) => m[1]),
  ]);
  assert.ok(needed.has('exec-claude-job.ps1') && needed.has('exec-token-child.ps1'), 'the derivation finds the two files the review named');
  for (const f of needed) assert.ok(listed.has(f), `app\\ copy list misses ${f}`);
  // N5: proofSha256 is recorded from passed.txt, before the task is enabled.
  assert.match(SC, /Get-FileHash -Algorithm SHA256 -LiteralPath \(Join-Path \$base 'setup\\passed\.txt'\)/);
  assert.match(SC, /-NotePropertyName proofSha256/);
  assert.ok(SC.indexOf('proofSha256') < SC.indexOf('Enable-ScheduledTask -TaskName $task'), 'proofSha256 before the task is enabled');
  assert.match(SC, /foreach \(\$f in \$appFiles\) \{ Copy-Item/);
  assert.match(SC, /Merge the runner branch first/);
  assert.match(SC, /Join-Path \$base 'setup\\passed\.txt'/);                  // run-exec.ps1 looks for $base\setup\passed.txt
  assert.doesNotMatch(SC, /Join-Path \$app 'passed\.txt'/);
  assert.match(SC, /-ExecutionPolicy Bypass -File `"\$app\\\$Script`"/);       // the task runs app\run-exec.ps1
  assert.match(SC, /New-ExecXml 'run-exec\.ps1'/);
  // exec.json holds no secret: only paths and limits.
  assert.doesNotMatch(SC.slice(SC.indexOf('$cfg = [ordered]'), SC.indexOf('$cfg = [ordered]') + 300), /\$tok|\$once|\$raw/);
});

test('WSL COM deny: backup before any write, deny prepended to both values, byte-exact restore, nothing under System32/WindowsApps touched', () => {
  const COM = read('exec-com-deny.ps1');
  const fn = COM.slice(COM.indexOf('function Set-WslComDeny'), COM.indexOf('# Puts both values back'));
  // 1. discovered at run time, both service names, refused when absent while wsl.exe exists.
  assert.match(COM, /\$ls -in 'WSLService', 'LxssManager'/); assert.match(COM, /function Find-WslAppIds/);
  assert.match(fn, /REFUSED: wsl\.exe exists but no AppID/); assert.match(SC, /wsl\.exe exists but no AppID with LocalService WSLService or LxssManager/);
  assert.ok(SC.indexOf('Find-WslAppIds') < SC.indexOf("'/save'"), 'refused in the checks, before the first change');
  // 2. backup (base64 + SDDL) of both values before any write, and never overwritten.
  const bk = fn.indexOf('WriteAllText($BackupFile'); const wr = fn.indexOf('Set-ItemProperty');
  assert.ok(bk > 0 && bk < wr, 'backup written before the first registry write');
  assert.match(fn, /if \(-not \(Test-Path -LiteralPath \$BackupFile\)\)/); assert.match(fn, /base64 = \(ConvertTo-B64 \$b\); sddl = \(Get-ComSddl \$b\)/);
  assert.match(COM, /\$ComValueNames = 'AccessPermission', 'LaunchPermission'/); assert.match(SC, /wsl-com-backup\.json/);
  // 3. the deny: mask 0x1F, prepended, written to both, read back and checked.
  assert.match(COM, /\$ComDenyMask = 0x1F/); assert.match(COM, /InsertAce\(0, \$ace\)/); assert.match(COM, /AceQualifier\]::AccessDenied/);
  assert.match(fn, /foreach \(\$n in \$ComValueNames\)/);
  // PC1 setup run 3 (2026-12-18): the read-back check was a text regex anchored on ^D:, but the SDDL starts with O:..G:.. (see the
  // SDDL test below), so it rejected a correct deny on every real machine. The read-back is now parsed by Test-ComDenyFirst,
  // which the child-PowerShell test runs on the real SDDL shape ('FIRST True').
  assert.match(fn, /Set-ItemProperty[\s\S]*?\$back = Read-ComValue \$id \$n[\s\S]*?if \(-not \(Test-ComDenyFirst \$back \$Sid \$ComDenyMask\)\) \{ throw/);
  assert.doesNotMatch(COM, /-notmatch \('\^D:/, 'no text anchor on ^D: (the SDDL starts with O:/G:)');
  // 4. restore: from the backup, byte-equality, then the backup is deleted.
  const rs = COM.slice(COM.indexOf('function Restore-WslComDeny'), COM.indexOf('# The line the proof'));
  assert.ok(rs.indexOf('Set-ItemProperty -LiteralPath (Join-Path') < rs.lastIndexOf('-cne') && rs.lastIndexOf('-cne') < rs.indexOf('[IO.File]::Delete($BackupFile)'));
  assert.match(rs, /byte-identical/); assert.match(SC, /Undo 'restore the WSL COM permissions' \{[^\n]*Restore-WslComDeny \$comBackup/);
  assert.match(SC, /Apply 'restore the WSL COM permissions changed by an earlier setup' \{ \[void\]\(Restore-WslComDeny \$comBackup\) \}/);
  // 5. the file take-ownership approach is gone entirely.
  for (const t of ['takeown', '/setowner', 'Set-ExecDeny', 'Restore-ExecDeny', 'Test-ExecDenyAce', 'wsl-acl-backup', 'Get-WslTargets', 'noRun', 'WindowsApps']) assert.ok(!code(SETUP).includes(t) || t === '/setowner' || t === 'WindowsApps', t);
  assert.doesNotMatch(SC, /takeown|\$noRun/); assert.doesNotMatch(SC, /System32[^\n]*(icacls|Invoke-Acl)|(icacls|Invoke-Acl)[^\n]*System32/);
  assert.doesNotMatch(COM, /takeown|icacls|Invoke-Acl|System32\\[a-z]+\.exe['"]?\)? *-/);
  // 6. the header says a package update may rewrite the values and the probe catches it.
  const head = SETUP.split('\nparam(')[0].replace(/\n#\s+/g, ' ');
  assert.match(head, /A WSL package update may rewrite those values: the start-gate probe notices and fails closed; run this setup again/);
  assert.match(COM.replace(/\n#\s+/g, ' '), /A WSL package update may rewrite these values\. The start-gate probe/);
  // The proof requires the positive control seen by the account itself.
  assert.match(SC, /\$got\.Contains\('WSL-COM-DENY-OK'\)/); assert.match(PROOF, /Emit \(Get-WslComDenyLine \$id\.User\.Value\)/);
  assert.match(read('exec-wsl-probe.ps1'), /\$com -eq 'WSL-COM-DENY-OK'/);
  assert.match(SC, /'exec-com-deny\.ps1'/);
});

test('the security-descriptor edit, on the exact SDDL of the WSL service (child PowerShell, fake byte array, no registry)', { skip: shell && process.platform === 'win32' ? false : 'needs PowerShell with the Windows ACL APIs' }, () => {
  const script = [
    ". $env:COMLIB", "$sid = 'S-1-5-21-1111-2222-3333-1001'",
    "$sd = New-Object System.Security.AccessControl.RawSecurityDescriptor 'O:BAG:BAD:(A;;CCDCSW;;;AU)(A;;CCDCSW;;;PS)(A;;CCDCSW;;;SY)'",
    "$orig = New-Object byte[] $sd.BinaryLength; $sd.GetBinaryForm($orig, 0)",
    "$new = Add-ComDenyAce $orig $sid 0x1F",
    "'SDDL ' + (Get-ComSddl $new)", "'ORIG ' + (Get-ComSddl $orig)",
    "$r = New-Object System.Security.AccessControl.RawSecurityDescriptor ($new, 0)",
    "'COUNT ' + $r.DiscretionaryAcl.Count", "'MASK ' + $r.DiscretionaryAcl[0].AccessMask", "'FIRST ' + (Test-ComDenyFirst $new $sid 0x1F)", "'ORIGFIRST ' + (Test-ComDenyFirst $orig $sid 0x1F)", "'OTHERFIRST ' + (Test-ComDenyFirst $new 'S-1-5-21-9-9-9-9' 0x1F)",
    "'ORIGKEPT ' + ($orig.Length -eq $sd.BinaryLength)",
    "$again = Add-ComDenyAce $new $sid 0x1F; 'TWICE ' + (New-Object System.Security.AccessControl.RawSecurityDescriptor ($again, 0)).DiscretionaryAcl.Count",
  ].join('\n');
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, COMLIB: path.join(dir, 'exec-com-deny.ps1') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const get = (k) => new RegExp(`^${k} (.*)$`, 'm').exec(r.stdout)?.[1].trim();
  assert.match(get('SDDL'), /^O:BAG:BAD:\(D;;[A-Z]+;;;S-1-5-21-1111-2222-3333-1001\)\(A;;CCDCSW;;;AU\)\(A;;CCDCSW;;;PS\)\(A;;CCDCSW;;;SY\)$/);   // prepended, the three entries in order
  assert.equal(get('ORIG'), 'O:BAG:BAD:(A;;CCDCSW;;;AU)(A;;CCDCSW;;;PS)(A;;CCDCSW;;;SY)');                                                      // the input array is untouched
  assert.equal(get('COUNT'), '4'); assert.equal(get('MASK'), '31'); assert.equal(get('FIRST'), 'True');
  assert.equal(get('ORIGFIRST'), 'False'); assert.equal(get('OTHERFIRST'), 'False');
  assert.equal(get('TWICE'), '5', 'the pure edit always prepends; Set-WslComDeny skips a value that already starts with the deny');
});

test('H1: WSL probe is the control: copy test, access-denied-only verdicts, ACE positive control, exact message, reusable file', () => {
  const PR = read('exec-wsl-probe.ps1');
  // (a) a copy of each program, started from a writable folder.
  assert.match(PR, /Copy-Item -LiteralPath \$t\.Path -Destination \$c/); assert.match(PR, /Test-WslOne "\$\(\$t\.Tag\)-copy" \$c/);
  assert.match(PROOF, /Invoke-WslProbe -Targets[^\n]*-CopyDir \(Join-Path \$Base 'work\\wslproof'\)/);
  // (b) only Win32 error 5 at launch (or WSL's own "cannot use WSL" text) is FAILED; a non-zero exit of a started program is not a pass.
  assert.match(PR, /NativeErrorCode -eq 5\) \{ return "WSL-FAILED \$Tag" \}/);
  assert.match(PR, /return "WSL-STARTED-NONZERO \$Tag/); assert.match(PR, /WSL-WORKED/); assert.match(PR, /return "WSL-ERROR \$Tag \(launch failed/);
  assert.doesNotMatch(PR.replace(/NativeErrorCode -eq 5\) \{ return "WSL-FAILED \$Tag" \}/, ''), /ExitCode -ne 0\) \{ return "WSL-FAILED/);
  assert.match(PR, /\$WslDeniedText = /);
  // (c) positive control: the deny is the first entry of BOTH COM values, seen by the account itself (proof) and by the runner gate (-Run).
  assert.match(PR, /\$com = Get-WslComDenyLine/); assert.match(read('exec-com-deny.ps1'), /function Get-WslComDenyLine[\s\S]*?foreach \(\$n in \$ComValueNames\)/);
  // (d) any program that STARTS fails the proof, with the exact sentence, and the task stays off.
  assert.match(SC, /\$_ -like 'WSL-WORKED \*' -or \$_ -like 'WSL-STARTED-NONZERO \*'/);
  assert.ok(SC.includes('"WSL usable by $user; exec stays OFF; owner options: disable WSL on this PC, or check that the per-account COM deny is in place (run this setup again)"'));
  assert.ok(SC.indexOf('WSL usable by $user') < SC.indexOf("throw 'the proof FAILED'"));
  // Reusable by the runner: a library with -Run, a target list the installer writes into app, both copied there.
  assert.match(PR, /param\(\[switch\]\$Run, \[string\]\$WorkDir\)/); assert.match(PR, /wsl-targets\.json/); assert.match(PR, /exit 4/);
  assert.match(SC, /'exec-wsl-probe\.ps1'/); assert.match(SC, /app\\wsl-targets\.json/);
  assert.match(SC, /app\\wsl-targets\.json/);
  for (const f of ['Get-WslProbeSet', 'Invoke-WslProbe', 'Test-WslOne']) assert.match(PR, new RegExp(`function ${f}\\b`));
});

test('M1: unprotected siblings under the MuseOps folder are refused unless -AcceptSiblingInherit; the stop message says what changed and how to restore', () => {
  assert.match(SETUP, /\[switch\]\$AcceptSiblingInherit/);
  assert.match(SC, /if \(\$sibling\.Count -and -not \$AcceptSiblingInherit\) \{ throw "REFUSED, nothing was changed/);
  assert.ok(SC.indexOf('$AcceptSiblingInherit) { throw') < SC.indexOf("'/save'"), 'refused before the parent ACL is touched');
  assert.doesNotMatch(SC, /the worker is unchanged/);
  assert.match(SC, /Changed before it stopped:/); assert.match(SC, /Parent ACL backup: \$bak\. To put the old ACL of \$parent back:\s+icacls[^\n]*\/restore/);
  assert.match(SC, /\$done\.Add\("parent ACL of \$parent/); assert.match(SC, /-Remove/);
});

test('M2: every folder owner must be Administrators, SYSTEM or TrustedInstaller, else it is set to Administrators first (logged)', () => {
  assert.match(SC, /\$safeOwners = 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885/);
  const fn = SC.slice(SC.indexOf('function Set-SafeOwners'), SC.indexOf('# ---- Network'));
  assert.match(fn, /GetOwner\(\[Security\.Principal\.SecurityIdentifier\]\)/); assert.match(fn, /'\/setowner', '\*S-1-5-32-544'/); assert.match(fn, /Write-Host/);
  for (const d of ['$parent', '$base', '$app', '"$base\\in"', '"$base\\out"', '"$base\\work"', '"$base\\setup"']) assert.ok(fn.includes(d), d);
  // It runs right after each reparse check that precedes ACL changes, and before the ACLs of the parent and of the folders.
  const calls = [...SC.matchAll(/^\s*Set-SafeOwners$/gm)].map((m) => m.index); assert.ok(calls.length >= 3, `${calls.length}`);
  assert.ok(calls[0] < SC.indexOf("Invoke-AclStep @($parent, '/inheritance:r'"));
});

test('M3: the account SID is recorded admin-only; -Remove always restores WSL and removes the filters by every recorded SID; re-setup removes the old SID filters', () => {
  assert.match(SC, /\$sidFile = Join-Path \$base 'setup\\exec-sid\.txt'/); assert.match(SC, /Write-OwnerOnlyFile \$sidFile/);
  assert.ok(SC.indexOf('Write-OwnerOnlyFile $sidFile') < SC.indexOf("Apply 'install the network filters'"), 'recorded before the filters exist');
  const rm = SC.slice(SC.indexOf('if ($Remove) {'), SC.indexOf('$wu = Get-LocalUser $broker'));
  assert.match(rm, /Undo 'restore the WSL COM permissions' \{[^\n]*Restore-WslComDeny/);
  assert.doesNotMatch(rm, /if \(\$exec\) \{[^\n]*Restore-WslComDeny/);
  assert.match(rm, /foreach \(\$x in \$sids\) \{ Undo "remove the network filters of \$x"/);
  assert.match(SC, /function Get-RecordedSids/);
  const setup = SC.slice(SC.indexOf('$wu = Get-LocalUser $broker'));
  assert.match(setup, /\$oldSids = @\(Get-RecordedSids\)[\s\S]*?Remove-Exec[\s\S]*?foreach \(\$oldSid in \$oldSids\) \{ Apply "remove the network filters of the earlier account/);
});

test('M4: IPv6 must be BLOCKED, DNS (UDP/53) must be ALLOWED and documented, one probe address in each private range the PC uses', () => {
  assert.match(SC, /port\|2001:4860:4860::8888\|443/);
  assert.match(SC, /\$list\.Add\('dns\|8\.8\.8\.8'\)/); assert.match(SC, /\$got\.Contains\('UDP-DNS-OK'\)/);
  assert.match(PROOF, /UDP-DNS-OK/); assert.match(PROOF, /\$u\.Send\(\$q, \$q\.Length, \$l\.Split\('\|'\)\[1\], 53\)/);
  assert.match(SETUP.replace(/\n#\s+/g, ' '), /UDP\/53 to a public resolver stays OPEN on purpose/);
  assert.match(SC, /100\\\.\(6\[4-9\]/); assert.match(SC, /192\\\.168/); assert.match(SC, /172\\\.\(1\[6-9\]/); assert.match(SC, /\(10\\\.\\d\+/);
  assert.match(SC, /\$own = @\(Get-NetIPAddress/);
});

test('M5: the token risks are documented in the header and printed at the token step', () => {
  const head = SETUP.split('\nparam(')[0].replace(/\n#\s+/g, ' ');
  assert.match(head, /bound to the owner's Claude subscription/); assert.match(head, /budget cap is enforced by the client/); assert.match(head, /shell the account runs can read the token/);
  assert.match(head, /revoke it at claude\.ai settings, then run this script again with -ClaudeToken/);
  assert.match(SC, /bound to the owner''s Claude subscription, the budget cap is enforced by the client/);
  assert.match(SC, /revoke it at claude\.ai settings, then run this script again with -ClaudeToken/);
});

test('L1: a one-shot SYSTEM task disables the account 30 minutes after the setup starts; removed on success and by -Remove', () => {
  assert.match(SC, /\$guard = "MuseOps-\$\{Machine\}ExecSetupGuard"/);
  assert.match(SC, /New-ScheduledTaskTrigger -Once -At \(Get-Date\)\.AddMinutes\(30\)/); assert.match(SC, /-User 'SYSTEM'/);
  assert.match(SC, /Disable-LocalUser -Name '\$user'[^\n]*Disable-ScheduledTask -TaskName '\$task'/);
  assert.ok(SC.indexOf('Register-ScheduledTask -TaskName $guard') < SC.indexOf("Apply 'install the network filters'"), 'registered before anything else of the account is set up');
  assert.match(SC, /\$passed = \$true; Unregister-ScheduledTask -TaskName \$guard/);
  assert.match(SC, /foreach \(\$n in \$task, \$proofTask, \$guard\)/);
});

test('L2: network, RDP and service logon are denied before the account is first enabled; interactive after the token step', () => {
  const firstEnable = SC.indexOf('Enable-LocalUser $user');
  assert.ok(SC.indexOf('foreach ($r in $deniedEarly)') > 0 && SC.indexOf('foreach ($r in $deniedEarly)') < firstEnable, 'early denies before any Enable-LocalUser');
  const late = SC.indexOf('foreach ($r in $deniedLate)');
  assert.ok(late > SC.indexOf('exec-token-child.ps1') && late < SC.indexOf("Step 'Proof"), 'interactive deny after the token child, before the proof');
  assert.doesNotMatch(SC.slice(0, SC.indexOf('foreach ($r in $deniedEarly)')), /SeDenyInteractiveLogonRight', 'SeDenyRemote/);
});

test('L3: the proof lists the account groups: Users must be there, anything beyond the default well-known groups fails', () => {
  assert.match(PROOF, /foreach \(\$g in @\(\$id\.Groups \| ForEach-Object Value \| Sort-Object\)\) \{ Emit "GROUP \$g" \}/);
  assert.match(SC, /\$_ -like 'GROUP \*' -and \$_ -like '\*S-1-5-32-545\*'/); assert.match(SC, /a GROUP line with S-1-5-32-545/); assert.match(SC, /unexpected group of the account/);
  assert.match(SC, /'S-1-1-0', 'S-1-5-32-545', 'S-1-5-11'/);
  assert.doesNotMatch(SC.slice(SC.indexOf('unexpected group') - 600, SC.indexOf('unexpected group')), /S-1-5-32-544/);
});

test('N3: EVERY WSL AppID is found, backed up, denied, restored and gated; an existing backup entry is never overwritten', () => {
  const COM = read('exec-com-deny.ps1');
  assert.match(COM, /function Find-WslAppIds[\s\S]*?\$r \+= \$k\.PSChildName/); assert.match(COM, /\$ls -in 'WSLService', 'LxssManager'/);
  const set = COM.slice(COM.indexOf('function Set-WslComDeny'), COM.indexOf('# Puts a value back'));
  assert.match(set, /foreach \(\$id in \$ids\)[\s\S]*?\$rec\.appIds\.Contains\(\$id\)\) \{ continue \}/);   // existing entries are kept
  assert.ok(set.indexOf('WriteAllText($BackupFile') < set.indexOf('Set-ItemProperty'), 'backup of all AppIDs before the first write');
  assert.match(set, /appIds = \[ordered\]@\{\}/);
  assert.match(COM, /function Get-WslComDenyLine[\s\S]*?foreach \(\$id in \$ids\)[\s\S]*?foreach \(\$n in \$ComValueNames\)/);
  assert.match(COM, /function Restore-WslComDeny[\s\S]*?foreach \(\$p in \$rec\.appIds\.PSObject\.Properties\)/);
});

test('N4: the restore writes back only a value that is exactly the backup plus the deny; anything else is kept and reported (mocked registry)', { skip: shell && process.platform === 'win32' ? false : 'needs PowerShell with the Windows ACL APIs' }, () => {
  const script = [
    ". $env:COMLIB", "$sid = 'S-1-5-21-1111-2222-3333-1001'; $id = '{AAAA}'",
    "$mk = { param($sddl) $sd = New-Object System.Security.AccessControl.RawSecurityDescriptor $sddl; $b = New-Object byte[] $sd.BinaryLength; $sd.GetBinaryForm($b, 0); , $b }",
    "$orig = & $mk 'O:BAG:BAD:(A;;CCDCSW;;;AU)(A;;CCDCSW;;;SY)'; $other = & $mk 'O:BAG:BAD:(A;;CCDCSW;;;AU)(A;;CCDCSW;;;SY)(A;;CCDCSW;;;BU)'",
    "$denied = Add-ComDenyAce $orig $sid 0x1F",
    "$script:reg = @{}; $script:writes = 0",
    "function Read-ComValue([string]$AppId, [string]$Name) { , $script:reg[\"$AppId|$Name\"] }",
    "function Set-ItemProperty { param($LiteralPath, $Name, $Value, $Type) $script:writes++; $script:reg[\"$id|$Name\"] = $Value }",
    "function Write-Warning { param($m) }",
    "$f = Join-Path $env:TEMP ('com-' + [guid]::NewGuid() + '.json')",
    "$ent = { [ordered]@{ base64 = [Convert]::ToBase64String($orig); sddl = 'x' } }",
    "$rec = [ordered]@{ sid = $sid; appIds = [ordered]@{ $id = [ordered]@{ AccessPermission = (& $ent); LaunchPermission = (& $ent) } } }",
    "function Reset($a, $l) { $script:reg = @{}; $script:reg[\"$id|AccessPermission\"] = $a; $script:reg[\"$id|LaunchPermission\"] = $l; $script:writes = 0; [IO.File]::WriteAllText($f, ($rec | ConvertTo-Json -Depth 6)) }",
    // A: both exactly backup+deny -> restored
    "Reset $denied $denied; $r = Restore-WslComDeny $f; 'A ' + $r + ' ' + $script:writes + ' ' + (Test-Path $f) + ' ' + ([Convert]::ToBase64String($script:reg[\"$id|AccessPermission\"]) -ceq [Convert]::ToBase64String($orig))",
    // B: one value changed by someone -> that one untouched, the backup stays, result false
    "Reset $denied $other; $r = Restore-WslComDeny $f; 'B ' + $r + ' ' + $script:writes + ' ' + (Test-Path $f) + ' ' + ([Convert]::ToBase64String($script:reg[\"$id|LaunchPermission\"]) -ceq [Convert]::ToBase64String($other))",
    // C: already the original -> nothing written, backup deleted
    "Reset $orig $orig; $r = Restore-WslComDeny $f; 'C ' + $r + ' ' + $script:writes + ' ' + (Test-Path $f)",
    "Remove-Item $f -ErrorAction SilentlyContinue; exit 0",
  ].join('\n');
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, COMLIB: path.join(dir, 'exec-com-deny.ps1') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const get = (k) => new RegExp(`^${k} (.*)$`, 'm').exec(r.stdout)?.[1].trim();
  assert.equal(get('A'), 'True 2 False True');
  assert.equal(get('B'), 'False 1 True True');   // AccessPermission restored, LaunchPermission left as found, backup kept
  assert.equal(get('C'), 'True 0 False');
});

test('N2: as the account, no WSL AppID key can be opened for writing; the setup requires it for every AppID', () => {
  const COM = read('exec-com-deny.ps1');
  assert.match(COM, /function Get-WslAppIdWriteLines/); assert.match(COM, /LocalMachine\.OpenSubKey\("SOFTWARE\\Classes\\AppID\\\$id", \$true\)/);
  assert.match(COM, /APPID-WRITE-DENIED/); assert.match(COM, /APPID-WRITE-OPEN/);
  assert.match(PROOF, /foreach \(\$r in @\(Get-WslAppIdWriteLines\)\) \{ Emit \$r \}/);
  assert.match(SC, /foreach \(\$id in \$wslIds\) \{ if \(-not \$got\.Contains\("APPID-WRITE-DENIED \$id"\)\)/);
  assert.match(read('exec-wsl-probe.ps1'), /\$aw = @\(Get-WslAppIdWriteLines\)/);   // and the runner's start gate
});

test('N1: a per-user COM override (HKCU CLSID with another AppID) is tried as the account, must fail, is cleaned up, and gates enabling', () => {
  const PR = read('exec-wsl-probe.ps1');
  const fn = PR.slice(PR.indexOf('function Invoke-WslOverrideProbe'), PR.indexOf('if ($Run) {'));
  assert.match(PR, /function Get-WslClsids/); assert.match(PR, /\$AppIds -contains "\$a"/);
  assert.match(fn, /CurrentUser\.CreateSubKey\(\$path\)/); assert.match(fn, /\$dst\.SetValue\('AppID', \$dummy\)/); assert.match(fn, /Test-WslOne 'n1-override' \$Exe \$Arguments/);
  assert.match(fn, /finally \{ foreach \(\$p in \$made\) \{ try \{ \[Microsoft\.Win32\.Registry\]::CurrentUser\.DeleteSubKeyTree\(\$p, \$false\)/);   // deleted in a finally
  assert.ok(fn.indexOf('CreateSubKey') < fn.indexOf('Test-WslOne') && fn.indexOf('Test-WslOne') < fn.indexOf('DeleteSubKeyTree'));
  assert.match(fn, /WSL-N1-CLEANED/); assert.match(fn, /WSL-N1-LEFTOVER/);
  assert.doesNotMatch(PR + read('exec-com-deny.ps1') + SC, /DefaultLaunchPermission|DefaultAccessPermission|HKLM:\\SOFTWARE\\Microsoft\\Ole/);   // machine-wide defaults are never touched
  assert.doesNotMatch(fn, /LocalMachine\.(Create|Delete|Open)SubKey\([^)]*, \$true\)/);
  assert.match(PROOF, /StartsWith\('n1\|'\)[\s\S]*?Invoke-WslOverrideProbe/);
  assert.match(SC, /\$list\.Add\("n1\|\$\(\$stubT\[0\]\.Path\)\|\$\(\$stubT\[0\]\.Args\)"\)/);
  // It fails the proof like any other WSL start (the task stays off) and says so clearly.
  assert.match(SC, /\$_ -like '\* n1-override\*'/); assert.match(SC, /A per-user COM override[^\n]*exec stays OFF/);
  assert.match(SC, /WSL-N1-CLEANED/);
  assert.match(PR, /\$n1 -contains 'WSL-FAILED n1-override'/);
});

test('no private path or address is written into the public repo files', () => {
  for (const t of [SETUP, PROOF, CHILD]) {
    assert.doesNotMatch(t, /C:\\Users\\[A-Za-z]/);
    assert.doesNotMatch(t, /\b(?:192\.168\.(?!0\.1\b)\d+\.\d+|10\.(?!1\.2\.3\b)\d+\.\d+\.\d+|172\.(?!16\.1\.1\b)(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/);
  }
});

// Install-time finding 2026-12-18 (PC1 dry run printed "AppID(s) found: System.Object[]"): Find-WslAppIds and Get-WslClsids used
// `return , @($r)` while every caller wraps the call in @(), so the result was a 1-element array holding the real array: Count was
// always 1 (the "wsl.exe exists but no AppID" refusal could never fire) and each loop saw the whole list as one id.
test('PR #75 bug class, folder-wide: no function that comma-returns is ever called inside @() in any .ps1 here', () => {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ps1'));
  const src = Object.fromEntries(files.map((f) => [f, read(f)]));
  const comma = new Set();
  for (const f of files) {
    // Each chunk runs from one `function` line to the next (one-line functions have no closing brace at column 0).
    const chunks = src[f].split(/^(?=function [\w-]+)/m);
    for (const c of chunks) { const n = /^function ([\w-]+)/.exec(c); if (n && /\breturn\s*,/.test(c)) comma.add(n[1]); }
  }
  assert.ok(comma.size > 0, 'the scan finds the comma-return functions proof-lib.ps1 documents (not vacuous)');
  const bad = [];
  for (const f of files) for (const fn of comma) if (new RegExp(`@\\(\\s*${fn}\\b`).test(src[f])) bad.push(`${f}: @(${fn} ...)`);
  assert.deepEqual(bad, [], 'a comma-returning function wrapped again by @() nests its array');
  for (const fn of ['Find-WslAppIds', 'Get-WslClsids', 'Get-WslProbeSet']) assert.ok(!comma.has(fn), `${fn} returns flat (its callers use @())`);
});

test('PR #75 bug class at run time: an empty and a two-item result count 0 and 2 through @() (child PowerShell)', { skip: shell && process.platform === 'win32' ? false : 'needs Windows PowerShell' }, () => {
  const script = [
    ". $env:COMLIB",
    "function Get-ChildItem { param([string]$LiteralPath, $ErrorAction) foreach ($n in $env:FAKEIDS -split ',' | Where-Object { $_ }) { [pscustomobject]@{ PSPath = $n; PSChildName = $n } } }",
    "function Get-ItemProperty { param([string]$LiteralPath, [string]$Name, $ErrorAction) [pscustomobject]@{ LocalService = 'WSLService' } }",
    "'COUNT ' + @(Find-WslAppIds).Count",
  ].join('\n');
  const run = (ids) => spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, COMLIB: path.join(dir, 'exec-com-deny.ps1'), FAKEIDS: ids }, encoding: 'utf8' });
  for (const [ids, n] of [['', 0], ['{A}', 1], ['{A},{B}', 2]]) {
    const r = run(ids); assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^COUNT ${n}\\s*$`, 'm'), `ids "${ids}" -> ${n}: ${r.stdout}`);
  }
});

// PC1 setup run 3: run Set-WslComDeny END TO END on the real SDDL shape (O:BAG:BAD:..., the WSL service's value), with the registry
// faked in memory: the write must be accepted by its own read-back check, and a value the write did not change must be refused.
test('Set-WslComDeny end to end: a correct deny passes its read-back check; a write that did not happen is refused (fake registry)', { skip: shell && process.platform === 'win32' ? false : 'needs PowerShell with the Windows ACL APIs' }, () => {
  const bak = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'comdeny-')), 'wsl-com-backup.json');
  const script = [
    ". $env:COMLIB", "$sid = 'S-1-5-21-1111-2222-3333-1018'",
    "$sd = New-Object System.Security.AccessControl.RawSecurityDescriptor 'O:BAG:BAD:(A;;CCDCSW;;;AU)(A;;CCDCSW;;;PS)(A;;CCDCSW;;;SY)'",
    "$orig = New-Object byte[] $sd.BinaryLength; $sd.GetBinaryForm($orig, 0)",
    "$global:reg = @{ 'AccessPermission' = $orig; 'LaunchPermission' = $orig }",
    "function Find-WslAppIds { '{370121D2-AA7E-4608-A86D-0BBAB9DA1A60}' }",
    "function Read-ComValue([string]$AppId, [string]$Name) { return , [byte[]]$global:reg[$Name] }",
    "function Set-ItemProperty { param($LiteralPath, $Name, $Value, $Type) if ($env:DROPWRITE -ne '1') { $global:reg[$Name] = [byte[]]$Value } }",
    "try { Set-WslComDeny $sid $env:BAK; 'RESULT ok' } catch { 'RESULT refused: ' + $_.Exception.Message }",
  ].join('\n');
  const run = (drop) => spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, COMLIB: path.join(dir, 'exec-com-deny.ps1'), BAK: bak, DROPWRITE: drop }, encoding: 'utf8' });
  const ok = run('0'); assert.match(ok.stdout, /^RESULT ok\s*$/m, ok.stdout + ok.stderr);
  fs.rmSync(path.dirname(bak), { recursive: true, force: true });
  const bad = run('1'); assert.match(bad.stdout, /^RESULT refused: .*do not start with a deny/m, bad.stdout + bad.stderr);
});

// Install-time finding 2026-12-18 (PC1 setup run 2): PowerShell variables are case-insensitive. A script-level loop
// `foreach ($x in $oldSids)` overwrote `$X` (the admin/SYSTEM grants), so the folder ACL step ran icacls with a bare old SID and no
// admin grants (it failed closed with "Invalid parameter"; it only happens when an earlier account exists, so the dry run missed it).
test('setup-exec-account.ps1: no variable is spelled in two capitalizations, except function parameters ($Sid, $Act) that shadow inside their function', () => {
  const src = read('setup-exec-account.ps1').replace(/^\s*#.*$/gm, '');
  const AUTO = new Set(['true', 'false', 'null', 'env', 'psscriptroot', 'lastexitcode', 'erroractionpreference', 'args', 'input', '_', 'this', 'matches', 'script', 'using']);
  const seen = new Map();
  for (const m of src.matchAll(/\$(?:script:|using:)?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const k = m[1].toLowerCase(); if (AUTO.has(k)) continue;
    if (!seen.has(k)) seen.set(k, new Set()); seen.get(k).add(m[1]);
  }
  const clash = [...seen].filter(([, s]) => s.size > 1).map(([k]) => k).sort();
  assert.deepEqual(clash, ['act', 'sid'], `case-variant variables: ${clash.join(', ')}`);
  for (const p of ['Sid', 'Act']) assert.match(src, new RegExp(`function [\\w-]+\\([^)]*\\[(?:string|scriptblock)\\]\\$${p}\\b`), `$${p} is a parameter`);
  assert.doesNotMatch(src, /foreach \(\$x in \$oldSids\)/);
  const resets = [...src.matchAll(/'\/grant:r'\) \+ (\$\w+)/g)].map((m) => m[1]);
  assert.ok(resets.length >= 6 && resets.every((v) => v === '$adminGrants'), `every /grant:r reset keeps the admin grants: ${resets.join(' ')}`);
});

// PC1 setup run 4 findings (2026-12-18): the proof ran as the account for the first time.
test('run-exec.ps1: every project function it calls is defined in itself or in a file it dot-sources (Test-ExecWsl was not)', () => {
  const RUN = read('run-exec.ps1');
  const sourced = [...RUN.matchAll(/\. \(Join-Path \$PSScriptRoot '([\w.-]+\.ps1)'\)/g)].map((m) => m[1]);
  assert.ok(sourced.includes('exec-wsl-probe.ps1'), 'the start gate loads the probe');
  const defs = new Set();
  const addDefs = (f, seen = new Set()) => { if (seen.has(f)) return; seen.add(f); const s = read(f);
    for (const m of s.matchAll(/^function ([\w-]+)/gm)) defs.add(m[1].toLowerCase());
    for (const m of s.matchAll(/^\. \(Join-Path \$PSScriptRoot '([\w.-]+\.ps1)'\)/gm)) addDefs(m[1], seen); };
  addDefs('run-exec.ps1'); for (const f of sourced) addDefs(f);
  const calls = new Set([...RUN.replace(/^\s*#.*$/gm, '').matchAll(/\b((?:Test|Get|Invoke|Fail|Set|Read|Write)-(?:Exec|Wsl|Com|Gate|Muse|Proof)\w*)\b/g)].map((m) => m[1]));
  assert.ok(calls.has('Test-ExecWsl'), 'the scan sees the gate call');
  for (const c of calls) assert.ok(defs.has(c.toLowerCase()), `${c} is called by run-exec.ps1 but defined nowhere it loads`);
});

test('Test-ExecWsl at run time: defined after loading the probe; fails CLOSED with no targets file; false only for a good verdict (child PowerShell)', { skip: shell && process.platform === 'win32' ? false : 'needs Windows PowerShell' }, () => {
  const lib = path.join(dir, 'exec-wsl-probe.ps1');
  const script = [
    `. '${lib}'`,
    "'DEFINED ' + [bool](Get-Command Test-ExecWsl -CommandType Function -ErrorAction SilentlyContinue)",
    "'NOFILE ' + (Test-ExecWsl (Join-Path $env:TEMP 'wslprobe-test'))",   // the repo has no wsl-targets.json next to the probe
    "function Get-ExecWslVerdict([string]$Dir) { [pscustomobject]@{ Good = $true; Lines = @() } }",
    "'GOOD ' + (Test-ExecWsl)",
    "function Get-ExecWslVerdict([string]$Dir) { [pscustomobject]@{ Good = $false; Lines = @() } }",
    "'BAD ' + (Test-ExecWsl)",
  ].join('\n');
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const [k, v] of [['DEFINED', 'True'], ['NOFILE', 'True'], ['GOOD', 'False'], ['BAD', 'True']]) assert.match(r.stdout, new RegExp(`^${k} ${v}\\s*$`, 'm'), `${k}: ${r.stdout}`);
});

test('proof evaluation: n1 lines have their own branch; the group allowlist adds exactly the machine None group and NTLM; a started WSL program records what it said', () => {
  assert.match(SC, /elseif \(\$w\.StartsWith\('n1\|'\)\) \{ \$got\.Contains\('WSL-FAILED n1-override'\) -and \$got\.Contains\('WSL-N1-CLEANED'\) \}/);
  assert.match(SC, /\$machineNone = \(\$script:sid -replace '-\\d\+\$', ''\) \+ '-513'/);
  assert.match(SC, /'S-1-16-8192', 'S-1-5-64-10', \$machineNone -and/);
  assert.doesNotMatch(SC, /S-1-5-21-[^']*-513'|'S-1-5-64-\\d|S-1-5-21-\\d/, 'no wildcard domain group, no wildcard auth package');
  const PROBE = read('exec-wsl-probe.ps1');
  assert.match(PROBE, /return "WSL-STARTED-NONZERO \$Tag \(exit \$\(\$p\.ExitCode\)\) said: \$said"/);
  assert.match(SC, /\$_ -like 'WSL-STARTED-NONZERO \*'/, 'setup still counts it as RAN');
});

// PC1 setup run 5: the copy of bash.exe was named bash-copy.exe, so it behaved as wsl.exe ("Invalid command line argument: -c") and
// never reached the WSL service. A copy must keep the original file name, so it behaves exactly like the program it copies.
test('Invoke-WslProbe: each copy keeps the original file name, in its own folder per target (child PowerShell, real copy, fake launch)', { skip: shell && process.platform === 'win32' ? false : 'needs Windows PowerShell' }, () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wslcopy-'));
  const script = [
    `. '${path.join(dir, 'exec-wsl-probe.ps1')}'`,
    "function Test-WslOne([string]$Tag, [string]$Exe, [string]$Arguments) { \"SEEN $Tag|$Exe|$(Test-Path -LiteralPath $Exe)\" }",
    "$t = @([pscustomobject]@{ Tag = 'bash'; Path = (Join-Path $env:SystemRoot 'System32\\whoami.exe'); Args = '-c true' })",
    "Invoke-WslProbe -Targets $t -CopyDir $env:WORK",
  ].join('\n');
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, WORK: path.join(work, 'probe') }, encoding: 'utf8' });
  fs.rmSync(work, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  const copy = /^SEEN bash-copy\|(.+)\|(True|False)\s*$/m.exec(r.stdout);
  assert.ok(copy, r.stdout);
  assert.match(copy[1], /[\\/]bash-copy[\\/]whoami\.exe$/i, 'the copy has the original name in a per-target folder');
  assert.equal(copy[2], 'True', 'the copy existed when it was launched');
});

// PC1 exec canary xbfg76 (2026-12-18): the sandbox refused every job with 'start gate: wsl'. Get-ExecWslVerdict read wsl-targets.json with
// @(... | ConvertFrom-Json): Windows PowerShell 5.1 emits a JSON array as ONE object, so the targets nested, Invoke-WslProbe threw, and
// Test-ExecWsl (any error = usable) failed every start. This runs the START-GATE path for real: a real targets file next to the real
// probe, the real file read, Get-ExecWslVerdict and Test-ExecWsl; only the WSL launches and registry lines are faked.
test('start gate end to end: a real two-target wsl-targets.json gives a good verdict and Test-ExecWsl false (Windows PowerShell 5.1)', { skip: process.platform === 'win32' && spawnSync('powershell.exe', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'needs Windows PowerShell 5.1' }, () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  for (const f of ['exec-wsl-probe.ps1', 'exec-com-deny.ps1']) fs.copyFileSync(path.join(dir, f), path.join(app, f));
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  fs.writeFileSync(path.join(app, 'wsl-targets.json'), JSON.stringify([
    { Tag: 'stub', Path: path.join(sys, 'whoami.exe'), Args: '--status' }, { Tag: 'bash', Path: path.join(sys, 'where.exe'), Args: '-c true' }]));
  const script = [
    `. '${path.join(app, 'exec-wsl-probe.ps1')}'`,
    "function Test-WslOne([string]$Tag, [string]$Exe, [string]$Arguments) { \"WSL-FAILED $Tag\" }",
    "function Get-WslComDenyLine([string]$Sid) { 'WSL-COM-DENY-OK' }",
    "function Get-WslAppIdWriteLines { 'APPID-WRITE-DENIED {X}' }",
    "function Invoke-WslOverrideProbe([string]$Exe, [string]$Arguments) { 'WSL-FAILED n1-override'; 'WSL-N1-CLEANED' }",
    "try { $v = Get-ExecWslVerdict (Join-Path $env:TEMP ('gate-' + [guid]::NewGuid())); 'GOOD ' + $v.Good; 'LINES ' + @($v.Lines).Count } catch { 'THREW ' + $_.Exception.Message }",
    "'USABLE ' + (Test-ExecWsl (Join-Path $env:TEMP ('gate-' + [guid]::NewGuid())))",
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
  fs.rmSync(app, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /THREW/, r.stdout);
  assert.match(r.stdout, /^GOOD True\s*$/m, r.stdout);
  assert.match(r.stdout, /^LINES 8\s*$/m, `com + appid + 2 n1 + 2 targets x (program + copy): ${r.stdout}`);
  assert.match(r.stdout, /^USABLE False\s*$/m, r.stdout);
});

// PC1 2026-12-18: a token pasted across a line break was stored cut in two (~78 of ~108 characters); the sandbox then failed every job
// after 6 s and nobody could tell for 6 h. Setup now refuses a short token and TESTS the stored one at once, as the account.
const tokenVerdict = (lines, exit = 0) => {
  const script = [`. '${path.join(dir, 'exec-token-child.ps1')}' -ClaudeExe ''`,
    `$l = @(Get-Content -LiteralPath $env:LINES_FILE)`, `'VERDICT ' + (Get-TokenCheckVerdict $l ${exit})`].join('\n');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-')), 'lines.txt'); fs.writeFileSync(f, lines.map((o) => JSON.stringify(o)).join('\n'));
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { env: { ...process.env, LINES_FILE: f }, encoding: 'utf8' });
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
  return (/^VERDICT (.+)$/m.exec(r.stdout) || [])[1]?.trim() || `ERR ${r.stderr}`;
};
const INIT = { type: 'system', subtype: 'init', apiKeySource: 'none' };
const OFF = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false } };
const RESULT = { type: 'result', subtype: 'success', is_error: false, result: 'OK' };
const winPs = process.platform === 'win32' && spawnSync('powershell.exe', ['-NoProfile', '-Command', 'exit 0']).status === 0;

test('token check verdict: OK only for a working call on the subscription with extra usage off (Windows PowerShell 5.1)', { skip: winPs ? false : 'needs Windows PowerShell 5.1' }, () => {
  assert.equal(tokenVerdict([INIT, OFF, RESULT]), 'OK');
  assert.equal(tokenVerdict([INIT, OFF, { ...RESULT, is_error: true, subtype: 'error_during_execution' }]), 'FAIL auth-or-call', 'a cut token: the call fails');
  assert.equal(tokenVerdict([INIT, OFF, RESULT], 1), 'FAIL auth-or-call');
  assert.equal(tokenVerdict([{ ...INIT, apiKeySource: 'ANTHROPIC_API_KEY' }, OFF, RESULT]), 'FAIL api-billing');
  assert.equal(tokenVerdict([OFF, RESULT]), 'FAIL api-billing', 'no init = not proven subscription');
  assert.equal(tokenVerdict([INIT, { type: 'rate_limit_event', rate_limit_info: { ...OFF.rate_limit_info, overageStatus: 'allowed' } }, RESULT]), 'FAIL extra-usage');
  assert.equal(tokenVerdict([INIT, { type: 'rate_limit_event', rate_limit_info: { ...OFF.rate_limit_info, isUsingOverage: true } }, RESULT]), 'FAIL extra-usage');
  assert.equal(tokenVerdict([INIT, { type: 'rate_limit_event', rate_limit_info: { ...OFF.rate_limit_info, overageDisabledReason: 'out_of_credits' } }, RESULT]), 'FAIL unknown-billing');
  assert.equal(tokenVerdict([INIT, RESULT]), 'FAIL unknown-billing', 'no usage event');
  assert.equal(tokenVerdict([INIT, OFF]), 'FAIL no-result');
  // Review of #104: same rule as lib.js billingOf (overageEnabled; the WORST event wins) and a limit is not a bad token.
  assert.equal(tokenVerdict([INIT, { type: 'rate_limit_event', rate_limit_info: { ...OFF.rate_limit_info, overageEnabled: true } }, RESULT]), 'FAIL extra-usage');
  assert.equal(tokenVerdict([INIT, { type: 'rate_limit_event', rate_limit_info: { ...OFF.rate_limit_info, overageStatus: 'allowed' } }, OFF, RESULT]), 'FAIL extra-usage', 'an earlier paid-use event is not hidden by a later off');
  assert.equal(tokenVerdict([INIT, { type: 'rate_limit_event', rate_limit_info: { ...OFF.rate_limit_info, status: 'rejected' } }, { ...RESULT, is_error: true }]), 'FAIL limit-reached');
  assert.equal(tokenVerdict([INIT, { ...RESULT, is_error: true, result: 'Claude usage limit reached. Your limit will reset at 5pm.' }]), 'FAIL limit-reached');
});

test('a failed token check deletes the stored token; setup words a limit differently from a bad token', () => {
  const C = code(CHILD);
  assert.match(C, /finally \{[\s\S]{0,160}if \(\$verdict -ne 'OK'\) \{ Remove-Item -LiteralPath \$file -Force/);
  assert.ok(C.indexOf("Remove-Item -LiteralPath $file") < C.indexOf('[Console]::Out.WriteLine("TOKEN-CHECK $verdict")'), 'deleted before the verdict is reported');
  assert.match(C, /\$p\.Kill\(\); \$null = \$p\.WaitForExit\(10000\)/);
  assert.match(SC, /if \(\$check -eq 'TOKEN-CHECK FAIL limit-reached'\) \{ throw 'the token check hit the subscription''s usage limit, so the token could not be proven and was not kept/);
});

// Evidence 2026-12-18: the REAL claude.exe with a fake token (cannot sign in, cannot bill) under the check's empty environment starts
// (no Git Bash needed), reports apiKeySource none, then exits 1 in a few seconds: exactly the sandbox's failure, and the check says so.
test('real claude.exe + a fake token: the check runs and answers FAIL auth-or-call (PC1 only: needs the installed sandbox claude.exe)', { skip: winPs && fs.existsSync('C:\\ProgramData\\MuseOps\\PC1-exec\\app\\claude.exe') ? false : 'needs the PC1 sandbox claude.exe' }, () => {
  const script = [`. '${path.join(dir, 'exec-token-child.ps1')}' -ClaudeExe ''`, `'VERDICT ' + (Invoke-TokenCheck 'C:\\ProgramData\\MuseOps\\PC1-exec\\app\\claude.exe' ('sk-ant-oat01-' + ('x' * 95)))`].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout: 180000 });
  assert.match(r.stdout, /^VERDICT FAIL auth-or-call\s*$/m, r.stdout + r.stderr);
});

test('token check call: a fake claude sees ONLY the token and private folders (no API key), and gets the probe arguments (Windows PowerShell 5.1)', { skip: winPs ? false : 'needs Windows PowerShell 5.1' }, () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tcall-'));
  const report = path.join(work, 'seen.json').replace(/\\/g, '/');
  const lines = [INIT, OFF, RESULT].map((o) => JSON.stringify(o));
  fs.writeFileSync(path.join(work, 'fake.js'), [`const fs = require('fs');`,
    `fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ env: Object.keys(process.env), token: process.env.CLAUDE_CODE_OAUTH_TOKEN, args: process.argv.slice(2) }));`,
    `process.stdout.write(${JSON.stringify(lines.join('\n') + '\n')});`].join('\n'));
  fs.writeFileSync(path.join(work, 'claude.cmd'), `@"${process.execPath}" "%~dp0fake.js" %*\r\n`);
  const script = [`. '${path.join(dir, 'exec-token-child.ps1')}' -ClaudeExe ''`, `'VERDICT ' + (Invoke-TokenCheck '${path.join(work, 'claude.cmd')}' 'sk-ant-oat01-${'x'.repeat(95)}')`].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { env: { ...process.env, ANTHROPIC_API_KEY: 'stray', ANTHROPIC_AUTH_TOKEN: 'stray', CLAUDE_CODE_USE_BEDROCK: '1', LOCALAPPDATA: work }, encoding: 'utf8' });
  assert.match(r.stdout, /^VERDICT OK\s*$/m, r.stdout + r.stderr);
  const seen = JSON.parse(fs.readFileSync(path.join(work, 'seen.json'), 'utf8'));
  fs.rmSync(work, { recursive: true, force: true });
  for (const k of seen.env) assert.doesNotMatch(k, /^(ANTHROPIC_|CLAUDE_CODE_USE_|AWS_)/i, `the check call inherited ${k}`);
  assert.equal(seen.token, `sk-ant-oat01-${'x'.repeat(95)}`);
  assert.deepEqual(seen.args.slice(0, 2), ['-p', 'Reply with the single word OK.']);
  for (const a of ['--max-turns', '--tools', '--setting-sources', '--strict-mcp-config', '--max-budget-usd']) assert.ok(seen.args.includes(a), a);
  assert.equal(seen.args[seen.args.indexOf('--max-budget-usd') + 1], '0.05');
});

test('setup: a short pasted token is refused and asked again; the stored token must pass TOKEN-CHECK OK or setup stops', () => {
  assert.match(SC, /\$cand\.Length -ge 100\) \{ \$tok = \$cand \}/);
  assert.match(SC, /for \(\$try = 1; \$try -le 3 -and -not \$tok; \$try\+\+\)/);
  assert.match(SC, /exec-token-child\.ps1`" -ClaudeExe `"\$app\\claude\.exe`"/);
  assert.match(SC, /if \(\$check -ne 'TOKEN-CHECK OK'\) \{ throw/);
  assert.match(code(CHILD), /if \(\$v\.Length -lt 100\) \{ throw/);
  assert.match(code(CHILD), /\$psi\.EnvironmentVariables\.Clear\(\)/);
});
