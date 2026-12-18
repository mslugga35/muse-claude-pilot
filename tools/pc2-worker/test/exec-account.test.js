// setup-exec-account.ps1 (P0-1218 B3): structure assertions only. The script is NEVER run here: it changes accounts, tasks, ACLs and
// network filters. It is parsed and its text is checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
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
  const folderAcl = SC.indexOf("Invoke-AclStep (@($base, '/inheritance:r'");
  const second = SC.lastIndexOf('Assert-NoReparse', folderAcl);
  assert.ok(second > SC.indexOf('make app, in, out, work'), 'second check after the folders exist, before their ACLs');
  // The parent: backed up first, restore command printed, protected, admin/SYSTEM full.
  assert.ok(SC.indexOf("'/save'") < SC.indexOf("Invoke-AclStep @($parent, '/inheritance:r'"));
  assert.match(SC, /to put the old ACL back:\s+icacls[^\n]*\/restore/);
  assert.match(SC, /'\*S-1-5-32-544:\(OI\)\(CI\)F', '\*S-1-5-18:\(OI\)\(CI\)F'/);
});

test('the folders get protected ACLs with the approved roles', () => {
  for (const f of ['$base', '$app', '"$base\\in"', '"$base\\out"', '"$base\\work"']) assert.ok(SC.includes(`Invoke-AclStep (@(${f}, '/inheritance:r', '/grant:r')`), f);
  assert.match(SC, /\$app, '\/inheritance:r'[\s\S]*?\$\{S\}:\(OI\)\(CI\)RX/);                       // app: exec RX
  const inLine = SC.split('\n').find((l) => l.includes('"$base\\in", \'/inheritance:r\''));
  assert.match(inLine, /\$\{W\}:\(RX,WD,AD\)/); assert.match(inLine, /\$\{W\}:\(OI\)\(CI\)\(IO\)\(M\)/); assert.match(inLine, /\$\{S\}:\(OI\)\(CI\)RX/);   // in: broker write, exec read
  assert.match(SC, /"\$base\\out"[\s\S]*?\$\{S\}:\(RX,WD,AD\)[\s\S]*?\$\{W\}:\(OI\)\(CI\)RX/);       // out: exec write, broker read
  assert.match(SC, /"\$base\\work"[\s\S]*?\$\{S\}:\(OI\)\(CI\)M/);                                   // work: exec only (plus admins)
  assert.doesNotMatch(SC.slice(SC.indexOf('"$base\\work"'), SC.indexOf('"$base\\work"') + 200), /\$\{W\}/);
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
  assert.match(SC, /\$denied = 'SeDenyNetworkLogonRight', 'SeDenyInteractiveLogonRight', 'SeDenyRemoteInteractiveLogonRight', 'SeDenyServiceLogonRight'/);
  assert.match(SC, /foreach \(\$r in \$denied\) \{ & \(Join-Path \$PSScriptRoot 'logon-right\.ps1'\) -Sid \$script:sid -Right \$r \}/);
  assert.match(SC, /logon-right\.ps1'\) -Sid \$script:sid\n/);   // the default right = SeBatchLogonRight
  assert.doesNotMatch(SC, /SeDenyBatchLogonRight/);
  assert.match(read('logon-right.ps1'), /'SeDenyServiceLogonRight'/);
  // The token child needs an interactive-type logon: the deny rights come AFTER it.
  assert.ok(SC.indexOf('exec-token-child.ps1') < SC.indexOf('deny the other ways of signing in'));
});

test('the Claude token never reaches output, a file, a command line or a log', () => {
  const secrets = ['tok', 'raw', 'ss', 'm'];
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
});

test('network: one isolated function, SMTP, the port window and the extra block file are passed on; the WSL programs are denied', () => {
  assert.match(SC, /function Install-ExecNet\(\[string\]\$Sid\)[\s\S]*?net-filter\.ps1[\s\S]*?\}\nfunction Remove-ExecNet/);
  assert.match(SC, /PortWindow = \$PortWindow; BlockSmtp = \$true/);
  assert.match(SC, /if \(\$BlockFile\) \{ \$a\.BlockFile = \$BlockFile \}/);
  assert.equal((SC.match(/net-filter\.ps1/g) || []).length, 3, 'only the three wrappers call net-filter.ps1');
  for (const n of ['wsl.exe', 'wslhost.exe', 'bash.exe']) assert.ok(SC.includes(`'${n}'`), n);
  assert.match(SC, /'\/deny', "\*\$\{Sid\}:\(RX\)"/);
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
  const rm = SC.slice(SC.indexOf('if ($Remove) {'), SC.indexOf('# ---- Setup ----'));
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
  assert.match(SC, /\$runnerFiles = 'run-exec\.ps1', 'exec-runner\.js', 'suite-runner\.js', 'suite-job\.ps1', 'suite-ports\.cjs', 'dev-run\.js', 'isolation\.js'/);
  assert.match(SC, /foreach \(\$f in \$appFiles\) \{ Copy-Item/);
  assert.match(SC, /Merge the runner branch first/);
  assert.match(SC, /Join-Path \$base 'setup\\passed\.txt'/);                  // run-exec.ps1 looks for $base\setup\passed.txt
  assert.doesNotMatch(SC, /Join-Path \$app 'passed\.txt'/);
  assert.match(SC, /-ExecutionPolicy Bypass -File `"\$app\\\$Script`"/);       // the task runs app\run-exec.ps1
  assert.match(SC, /New-ExecXml 'run-exec\.ps1'/);
  // exec.json holds no secret: only paths and limits.
  assert.doesNotMatch(SC.slice(SC.indexOf('$cfg = [ordered]'), SC.indexOf('$cfg = [ordered]') + 300), /\$tok|\$once|\$raw/);
});

test('WSL: backup before any change, exact restore on -Remove, the Store package, and three fail-closed proof lines', () => {
  const fn = SC.slice(SC.indexOf('function Set-ExecDeny'), SC.indexOf('function Restore-ExecDeny'));
  // Backup (owner + full SDDL) is written before the first deny / takeown / setowner.
  const wr = fn.indexOf('Write-WslBackup $rec'); const first = Math.min(...['/deny', 'takeown', '/setowner'].map((k) => fn.indexOf(k)));
  assert.ok(wr > 0 && wr < first, 'backup written first');
  assert.match(fn, /\$acl\.Owner/); assert.match(fn, /GetSecurityDescriptorSddlForm\('Owner,Group,Access'\)/);
  assert.match(fn, /if \(-not \$rec\.ContainsKey\(\$t\.Path\)\)/);          // an existing original is never overwritten
  assert.match(SC, /wsl-acl-backup\.json/); assert.match(SC, /setup\\wsl-acl-backup\.json/);
  // The Store package is covered, and a refusal is recorded, not fatal.
  assert.match(SC, /Get-AppxPackage -AllUsers -Name 'MicrosoftCorporationII\.WindowsSubsystemForLinux'/);
  assert.match(SC, /InstallLocation/); assert.match(fn, /REFUSED by Windows/); assert.match(fn, /if \(-not \$t\.Package\) \{[^\n]*throw/);
  // -Remove restores owner and ACL exactly, from the backup, and prints it.
  const rs = SC.slice(SC.indexOf('function Restore-ExecDeny'), SC.indexOf("# ---- The owner's local folder list"));
  assert.match(rs, /SetSecurityDescriptorSddlForm\(\$rec\[\$f\]\.sddl, 'Access'\)/); assert.match(rs, /'\/setowner', \$rec\[\$f\]\.owner/); assert.match(rs, /-ceq \$rec\[\$f\]\.sddl/); assert.match(rs, /RESTORED/);
  assert.match(SC, /Apply 'restore the owner and ACL of the WSL files from the backup' \{ Restore-ExecDeny \}/);
  assert.match(fn, /CHANGED: denied execute/);
  // The ownership change happens after the setup folder exists (the backup has a home), and the proof has all three lines.
  assert.ok(SC.indexOf("{ Set-ExecDeny $script:sid }") > SC.indexOf("Invoke-AclStep (@(\"$base\\setup\""));
  for (const t of ['stub', 'bash', 'package']) assert.ok(SC.includes(`wsl|${t}|`), t);
  assert.match(SC, /wsl\|bash\|\$\(Join-Path \$sys 'bash\.exe'\)\|-c true/);
  assert.match(SC, /\|--status"/);
  assert.match(SC, /\$got\.Contains\("WSL-FAILED \$\(\$w\.Split\('\|'\)\[1\]\)"\)/);
  assert.match(SC, /-like 'WSL-WORKED \*'/); assert.match(SC, /the task stays DISABLED/);
  assert.match(PROOF, /WSL-WORKED/); assert.match(PROOF, /WSL-FAILED/); assert.match(PROOF, /ExitCode -eq 0\) \{ Emit "WSL-WORKED/);
  // Not startable counts as failed (the catch), a program that runs and exits 0 is a proof failure.
  assert.match(PROOF, /\} catch \{ Emit "WSL-FAILED/);
});

test('no private path or address is written into the public repo files', () => {
  for (const t of [SETUP, PROOF, CHILD]) {
    assert.doesNotMatch(t, /C:\\Users\\[A-Za-z]/);
    assert.doesNotMatch(t, /\b(?:192\.168\.(?!0\.1\b)\d+\.\d+|10\.(?!1\.2\.3\b)\d+\.\d+\.\d+|172\.(?!16\.1\.1\b)(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/);
  }
});
