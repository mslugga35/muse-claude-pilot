// net-filter.ps1: per-account WFP filters (review finding H1: fixed GUIDs made a second account's install wipe the first's).
// Nothing here touches Windows Filtering Platform: the script is only PARSED, read as text, or dot-sourced in a child
// powershell.exe (which compiles the C# type but never calls the filter API; no mode switch is given).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const nf = join(here, '..', 'net-filter.ps1');
const lib = join(here, '..', 'net-filter-lib.ps1');
const setup = join(here, '..', 'setup-test-account.ps1');
const cli = readFileSync(nf, 'utf8');
const src = readFileSync(lib, 'utf8'); // the C# type lives in the library
const winps = spawnSync('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
const has51 = winps.status === 0 && winps.stdout.trim() === '5';
const skip = has51 ? false : 'Windows PowerShell 5.1 not present';

const SID_A = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const SID_B = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
const NS = '6d757365-6f70-7300-6e65-74666c740001';

/** UUID v5 the standard way (independent of the C# code). */
function v5(ns, name) {
  const nb = Buffer.from(ns.replace(/-/g, ''), 'hex');
  const h = createHash('sha1').update(nb).update(Buffer.from(name, 'utf8')).digest().subarray(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
const keyJs = (sid, i) => v5(NS, `${sid.toUpperCase()}|filter|${i}`);
const subJs = (sid) => v5(NS, `${sid.toUpperCase()}|sublayer`);

/** Runs PowerShell code in a child that first dot-sources net-filter.ps1 (definitions only). */
function ps(body) {
  const dir = mkdtempSync(join(tmpdir(), 'nf-test-'));
  const f = join(dir, 't.ps1');
  writeFileSync(f, `$ErrorActionPreference = 'Stop'\n. $env:NF\n${body}\n`);
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { env: { ...process.env, NF: lib }, encoding: 'utf8' });
  return { status: r.status, out: r.stdout.trim().split(/\r?\n/).filter(Boolean), err: r.stderr };
}

/** Text of one C# member of MuseNet, from its signature line to the next member at the same indent. */
function member(sig) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => l.includes(sig));
  assert.ok(start >= 0, `member not found: ${sig}`);
  let end = start + 1;
  while (end < lines.length && !/^ {2}(public |static |\/\/\/ |\/\/ ----|const |\[)/.test(lines[end]) && lines[end] !== "'@") end++;
  return lines.slice(start, end).join('\n');
}

test('net-filter.ps1, net-filter-lib.ps1 and setup-test-account.ps1 parse (5.1)', { skip }, () => {
  const script = 'foreach ($f in $env:FILES.Split([char]10)) { $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$e); foreach ($x in $e) { Write-Output ("{0}:{1}: {2}" -f $f, $x.Extent.StartLineNumber, $x.Message) } }';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, FILES: [nf, lib, setup].join('\n') }, encoding: 'utf8' });
  assert.equal(r.stdout.trim(), '', r.stdout);
});

test('dot-sourcing without a mode switch runs nothing and prints nothing', { skip }, () => {
  const r = ps('Write-Output "loaded"');
  assert.deepEqual(r.out, ['loaded'], r.err);
});

test('key derivation: deterministic, per SID, equal to a standard UUID v5', { skip }, () => {
  const lines = [];
  for (const sid of [SID_A, SID_B, SID_A.toLowerCase()]) {
    for (let i = 0; i < 64; i++) lines.push(`"$([MuseNet]::KeyFor('${sid}', ${i}))"`);
    lines.push(`"$([MuseNet]::SubFor('${sid}'))"`);
  }
  // twice in one process: determinism
  const r = ps(`${lines.join('\n')}\n${lines.join('\n')}`);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out.length, 2 * 3 * 65);
  const half = r.out.length / 2;
  assert.deepEqual(r.out.slice(0, half), r.out.slice(half), 'same SID gives the same keys');
  const a = r.out.slice(0, 65), b = r.out.slice(65, 130), aLower = r.out.slice(130, 195);
  assert.deepEqual(a, [...Array.from({ length: 64 }, (_, i) => keyJs(SID_A, i)), subJs(SID_A)], 'matches an independent UUID v5');
  assert.deepEqual(b, [...Array.from({ length: 64 }, (_, i) => keyJs(SID_B, i)), subJs(SID_B)]);
  assert.deepEqual(aLower, a, 'SID case does not matter');
  assert.equal(new Set([...a, ...b]).size, 130, 'no key is shared between two accounts, nor with a sublayer');
  for (const g of a) assert.match(g, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('the keys are not the old fixed ones', { skip }, () => {
  const r = ps(`1..2 | Out-Null\n0..63 | ForEach-Object { "$([MuseNet]::KeyFor('${SID_A}', $_))" }`);
  assert.equal(r.status, 0, r.err);
  assert.ok(r.out.every((g) => !g.startsWith('6d757365-6f70-7300-7465-7374')), 'a derived key looks like a legacy fixed key');
});

test('Clear, Remove, Install, Verify and Status touch only keys derived from the given SID', () => {
  const clear = member('static void Clear(IntPtr e, string sid)');
  assert.match(clear, /KeyFor\(sid, i\)/);
  assert.match(clear, /SubFor\(sid\)/);
  assert.doesNotMatch(clear, /new Guid\(|Legacy/);
  for (const sig of ['public static void Install(string sid, int lo', 'public static void Remove(string sid)', 'public static string[] Status(string sid)', 'public static string[] Verify(string sid', 'static List<Found> ReadBack(']) {
    assert.doesNotMatch(member(sig), /new Guid\(|Legacy|LegacyKey|LegacySub/, sig);
  }
  assert.match(member('public static void Remove(string sid)'), /Clear\(e, s\)/);
  const inst = member('public static void Install(string sid, int lo');
  assert.match(inst, /Clear\(e, s\)/);
  assert.match(inst, /CheckWindow\(lo, hi, dyn\)/);
  assert.match(inst, /Verify\(s, plan\)/, 'Install ends with Verify');
  assert.match(inst, /throw new InvalidOperationException/, 'a Verify mismatch is a failure');
  const tx = member('static void InTransaction');
  for (const w of ['FwpmTransactionBegin0', 'FwpmTransactionCommit0', 'FwpmTransactionAbort0']) assert.match(tx, new RegExp(w));
  assert.doesNotMatch(src, /\bInstalled\(/, 'the count comparison is gone (replaced by Verify)');
});

test('no fixed GUID remains in the install path; the legacy keys are reachable only through -RemoveLegacy', () => {
  for (const sig of ['static void Clear(IntPtr e, string sid)', 'static void Add(IntPtr e, string sid', 'static void InTransaction', 'public static void Install(string sid, int lo', 'public static void Remove(string sid)', 'public static string[] Status(string sid)', 'public static List<Item> Plan(int lo, int hi, int[] extraSmtp, string[] listed, bool', 'public static string[] Diff(']) {
    assert.doesNotMatch(member(sig), /new Guid\(\s*"[0-9a-f-]{36}"|Legacy/i, sig);
  }
  const literals = src.split('\n').filter((l) => /new Guid\("6d757365-6f70-7300-7465-7374/.test(l));
  assert.equal(literals.length, 2);
  assert.ok(literals.every((l) => /Legacy(Key|Sub)/.test(l)));
  assert.equal(src.split('\n').filter((l) => /\bRemoveLegacy\(\)/.test(l) && !/public static void/.test(l)).length, 0, 'the library never calls it');
  const callers = cli.split('\n').filter((l) => /\[MuseNet\]::RemoveLegacy\(\)/.test(l));
  assert.equal(callers.length, 1);
  assert.match(cli, /if \(\$RemoveLegacy\) \{\s*\n\s*\$lsid = /);
  assert.doesNotMatch(readFileSync(setup, 'utf8'), /RemoveLegacy/);
  const s = readFileSync(setup, 'utf8');
  assert.doesNotMatch(s, /\[MuseNet\]::(Remove\(\)|Installed\(|Count)/);
});

test('the plan: SMTP floor, listed IPs, own test window, reserved ranges, and everything that existed before', { skip }, () => {
  const r = ps(`[MuseNet]::Plan(8950, 8999, $null, [string[]]@('203.0.113.7', '198.51.100.9/24', '203.0.113.7')) | ForEach-Object { $_.Describe() }`);
  assert.equal(r.status, 0, r.err);
  const plan = r.out;
  assert.ok(plan.some((l) => /block-smtp\|connect4\|block\|ports 25,465,587,2525$/.test(l)), plan.join('\n'));
  assert.ok(plan.some((l) => l.endsWith('|net 203.0.113.7/32')));
  assert.ok(plan.some((l) => l.endsWith('|net 198.51.100.0/24') && l.includes('block-listed-ip')), 'host bits cleared');
  assert.equal(plan.filter((l) => l.includes('block-listed-ip')).length, 2, 'duplicates dropped');
  assert.equal(plan.filter((l) => /permit-test-ports.*ports 8950-8999$/.test(l)).length, 2, 'window applies to v4 and v6');
  assert.ok(!plan.some((l) => /8900/.test(l)), 'the default window is not hard-coded');
  // L4: the old eight plus six reserved/documentation ranges
  for (const n of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/3',
    '192.0.0.0/24', '192.0.2.0/24', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '192.88.99.0/24']) assert.ok(plan.some((l) => l.includes('block-private-net') && l.endsWith(`|net ${n}`)), n);
  assert.ok(plan.some((l) => l.includes('block-ipv6|connect6')));
  assert.equal(plan.filter((l) => l.includes('block-inbound')).length, 2);
  assert.ok(plan.some((l) => l.includes('block-local|connect4')));
  const ix = plan.map((l) => Number(l.split('|')[0]));
  assert.equal(new Set(ix).size, ix.length);
  assert.ok(ix.every((i) => i >= 0 && i < 64));
});

test('defaults: the test account keeps 8900-8999; SMTP blocked; extra SMTP ports only ADD (M4)', { skip }, () => {
  const r = ps(`[MuseNet]::DefaultCount
([MuseNet]::Plan(8900, 8999, $null, $null) | ForEach-Object { $_.Describe() }) -join ';'
([MuseNet]::Plan(8900, 8999, [int[]]@(), $null) | Where-Object { $_.Kind -eq 'block-smtp' }).Ports -join ','
([MuseNet]::Plan(8900, 8999, [int[]]@(2526, 25, 8025), $null) | Where-Object { $_.Kind -eq 'block-smtp' }).Ports -join ','
([MuseNet]::SmtpDefault) -join ','`);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out[0], '21');
  assert.match(r.out[1], /permit-test-ports\|connect4\|permit\|ports 8900-8999/);
  assert.equal(r.out[2], '25,465,587,2525', 'an empty extra list cannot remove the floor');
  assert.equal(r.out[3], '25,465,587,2525,2526,8025', 'extras are added, the floor stays, no duplicates');
  assert.equal(r.out[4], '25,465,587,2525');
  assert.doesNotMatch(cli, /SmtpPorts\s*=\s*@\(\s*25/, 'no default that looks like the floor can be replaced');
});

test('-RequireBlockList (H1): a missing, empty or null list is refused', { skip }, () => {
  const r = ps(`$cases = @(
  { [MuseNet]::Plan(8950, 8999, $null, $null, $true) },
  { [MuseNet]::Plan(8950, 8999, $null, [string[]]@(), $true) },
  { [MuseNet]::Plan(8950, 8999, $null, [string[]]@('203.0.113.7', '203.0.113.7'), $true).Count },
  { [MuseNet]::Plan(8950, 8999, $null, $null, $false).Count } )
foreach ($c in $cases) { try { & $c } catch { 'REFUSED' } }`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['REFUSED', 'REFUSED', '22', '21']);
  assert.match(cli, /RequireBlockList/);
  assert.match(src, /bool requireList, int\[\] dyn/);
});

test('bad input is refused: addresses, prefixes, windows, SMTP ports, SIDs, too many entries', { skip }, () => {
  const tries = [
    "[MuseNet]::ParseNet('999.1.1.1')", "[MuseNet]::ParseNet('1.2.3')", "[MuseNet]::ParseNet('1.2.3.4/4')", "[MuseNet]::ParseNet('1.2.3.4/33')",
    "[MuseNet]::ParseNet('0.0.0.0/0')", "[MuseNet]::ParseNet('example.com')", "[MuseNet]::ParseNet('::1')",
    '[MuseNet]::Plan(8999, 8900, $null, $null)', '[MuseNet]::Plan(80, 8999, $null, $null)', '[MuseNet]::Plan(8900, 70000, $null, $null)',
    '[MuseNet]::Plan(8900, 8999, [int[]]@(0), $null)', '[MuseNet]::Plan(8900, 8999, [int[]]@(70000), $null)', "[MuseNet]::KeyFor('not-a-sid', 0)", `[MuseNet]::KeyFor('${SID_A}', 64)`,
    '[MuseNet]::Plan(8900, 8999, $null, [string[]](1..60 | ForEach-Object { "10.0.$_.1" }))',
  ];
  const body = tries.map((t) => `try { ${t} | Out-Null; 'ACCEPTED' } catch { 'REFUSED' }`).join('\n');
  const r = ps(body);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, tries.map(() => 'REFUSED'));
});

test('L1/L2: well-known and group SIDs are refused; SIDs are canonicalised', { skip }, () => {
  const bad = ['S-1-1-0', 'S-1-5-18', 'S-1-5-19', 'S-1-5-20', 'S-1-5-11', 'S-1-5-4', 'S-1-5-32-544', 'S-1-5-32-545', 's-1-5-32-546', 'S-1-5-32-9999', 'Everyone', ''];
  const body = bad.map((b) => `try { [MuseNet]::CheckSid('${b}') | Out-Null; 'ACCEPTED' } catch { 'REFUSED' }`).join('\n') +
    `\n[MuseNet]::CheckSid('  ${SID_A.toLowerCase()}  ')\n"$([MuseNet]::KeyFor('  ${SID_A.toLowerCase()} ', 3))"`;
  const r = ps(body);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out.slice(0, bad.length), bad.map(() => 'REFUSED'));
  assert.equal(r.out[bad.length], SID_A, 'canonical value');
  assert.equal(r.out[bad.length + 1], keyJs(SID_A, 3), 'keys derive from the canonical SID');
  // account must be a user: Install resolves with -MustBeLocalUser
  assert.match(cli, /Resolve-MuseNetSid \$Account -MustBeLocalUser:\$Install/);
  assert.match(src, /Get-LocalUser -SID/);
});

test('M3: window span cap 128, no overlap with the dynamic range (netsh output injected)', { skip }, () => {
  const netsh = (start, n) => `\nProtocol tcp Dynamic Port Range\n---------------------------------\nStart Port      : ${start}\nNumber of Ports : ${n}\n`;
  const t1 = netsh(49152, 16384).replace(/\n/g, '`n'), t2 = netsh(10000, 2000).replace(/\n/g, '`n');
  const r = ps(`$d1 = Get-MuseNetDynamic @("${t1}", "${t1}")
$d1 -join ','
$d2 = Get-MuseNetDynamic @("${t1}", "${t2}")
$d2 -join ','
function T($lo, $hi, $d) { try { [MuseNet]::CheckWindow($lo, $hi, [int[]]$d); 'OK' } catch { 'REFUSED' } }
T 8900 8999 $d1
T 8900 9027 $d1
T 8900 9028 $d1
T 49100 49200 $d1
T 9500 10100 $d2
T 12001 12100 $d2
T 8900 8999 $null
T 8900 8999 @()
try { Get-MuseNetDynamic @('no numbers here') } catch { 'REFUSED' }
try { [MuseNet]::Plan(8900, 9028, $null, $null) | Out-Null; 'ACCEPTED' } catch { 'REFUSED' }
try { [MuseNet]::Plan(8900, 9027, $null, $null) | Out-Null; 'ACCEPTED' } catch { 'REFUSED' }`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['49152,16384,49152,16384', '49152,16384,10000,2000', 'OK', 'OK', 'REFUSED', 'REFUSED', 'REFUSED', 'OK', 'REFUSED', 'REFUSED', 'REFUSED', 'REFUSED', 'ACCEPTED']);
});

test('H1 Verify: Diff finds missing, extra, wrong layer/sublayer/action/weight/conditions and a missing sublayer', { skip }, () => {
  const L = { connect4: 'c38d57d1-05a7-4c33-904f-7fbceee60e82', connect6: '4a72393b-319f-44bc-84c3-ba54dcb3b6b4', accept4: 'e1cd9fe7-f4b5-4273-96c0-592e487b8650', accept6: 'a3b42c97-9f04-4672-b87e-cee9c483257f' };
  const r = ps(`$LAY = @{ ${Object.entries(L).map(([k, v]) => `${k} = [guid]'${v}'`).join('; ')} }
$sid = '${SID_A}'
$plan = [MuseNet]::Plan(8950, 8999, $null, [string[]]@('203.0.113.7'), $true)
function Mk($mod) {
  $l = New-Object 'System.Collections.Generic.List[MuseNet+Found]'
  foreach ($t in $plan) {
    $f = New-Object 'MuseNet+Found'; $f.Index = $t.Index; $f.Layer = $LAY[$t.Layer]; $f.Sub = [MuseNet]::SubFor($sid)
    $f.Action = $(if ($t.Permit) { 0x1002 } else { 0x1001 }); $f.Weight = $(if ($t.Permit) { 15 } else { 1 })
    $n = 1; if ($t.Flags -ne 0) { $n++ }; if ($t.PortHi -gt 0) { $n++ }; if ($t.Ports) { $n += $t.Ports.Count }; if ($t.Net) { $n++ }; $f.NumConds = $n
    $f.Conds = [MuseNet]::ExpectedConds($sid, $t)
    & $mod $f $l
  }
  ,$l
}
function D($l, $sub = $true) { ([MuseNet]::Diff($sid, $plan, $l, $sub)) -join ';' }
'[' + (D (Mk { param($f, $l) $l.Add($f) })) + ']'
D (Mk { param($f, $l) if ($f.Index -ne 7) { $l.Add($f) } })
D (Mk { param($f, $l) $l.Add($f); if ($f.Index -eq 3) { $x = New-Object 'MuseNet+Found'; $x.Index = 40; $x.Layer = $f.Layer; $x.Sub = $f.Sub; $x.Action = 0x1001; $x.Weight = 1; $x.NumConds = 1; $l.Add($x) } })
D (Mk { param($f, $l) if ($f.Index -eq 0) { $f.Weight = 1 }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 2) { $f.Action = 0x1002 }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 4) { $f.Layer = $LAY.connect4 }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 5) { $f.Sub = [MuseNet]::SubFor('${SID_B}') }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 20) { $f.NumConds = 1 }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 20) { $f.Conds = [string[]]@($f.Conds | ForEach-Object { $_ -replace 'u16:25$', 'u16:26' }) }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 7) { $f.Conds = [string[]]@($f.Conds | ForEach-Object { $_ -replace 'net:0a000000', 'net:0a000001' }) }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 5) { $f.Conds = [string[]]@($f.Conds | ForEach-Object { $_ -replace '^632ce23b-5167-435c-86d7-e903684aa80c', 'b235ae9a-1d64-49b8-a44c-5ff3d9095045' }) }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 0) { $f.Conds = [string[]]@($f.Conds | ForEach-Object { $_ -replace '${SID_A}', '${SID_B}' }) }; $l.Add($f) })
D (Mk { param($f, $l) if ($f.Index -eq 3) { $f.Conds = $null }; $l.Add($f) })
D (Mk { param($f, $l) $l.Add($f) }) $false
'count ' + $plan.Count`);
  assert.equal(r.status, 0, r.err);
  const [ok, missing, extra, weight, action, layer, sub, conds, cPort, cNet, cField, cSid, cNull, nosub, count] = r.out;
  assert.equal(ok, '[]', 'an exact match is clean');
  assert.match(missing, /^missing index 7 \(block-private-net\)$/);
  assert.match(extra, /^extra index 40 \(block-listed-ip\)$/);
  assert.match(weight, /index 0: wrong weight 1/);
  assert.match(action, /index 2: wrong action/);
  assert.match(layer, /index 4: wrong layer/);
  assert.match(sub, /index 5: wrong sublayer/);
  assert.match(conds, /index 20: 1 conditions, expected 5/);
  assert.match(cPort, /^index 20: conditions differ .*u16:25.*u16:26/);
  assert.match(cNet, /^index 7: conditions differ .*net:0a000000\/ff000000.*net:0a000001\/ff000000/);
  assert.match(cField, /^index 5: conditions differ/);
  assert.match(cSid, /^index 0: conditions differ .*sid:S-1-5-21-1111111111-2222222222-3333333333-1002/);
  assert.match(cNull, /^index 3: conditions differ/);
  assert.equal(nosub, 'sublayer missing');
  assert.equal(count, 'count 22');
  // Status reports expected vs found
  assert.match(member('public static string[] StatusReport('), /expected " \+ plan\.Count \+ " filters, found "/);
  assert.match(cli, /StatusReport/);
});

test('M1: -RemoveLegacy needs a complete per-SID set or -Force; the header no longer says it affects nothing', { skip }, () => {
  const r = ps(`$ok = [string[]]@(); $bad = [string[]]@('missing index 3 (x)')
[MuseNet]::LegacyDecision($ok, $true, $false)
[MuseNet]::LegacyDecision($bad, $true, $false)
[MuseNet]::LegacyDecision($bad, $true, $true)
[MuseNet]::LegacyDecision($bad, $false, $false)
[MuseNet]::LegacyDecision($null, $true, $false)
$sd = New-Object Security.AccessControl.RawSecurityDescriptor 'O:LSG:LSD:(A;;CC;;;${SID_A})'
$b = New-Object byte[] $sd.BinaryLength; $sd.GetBinaryForm($b, 0)
[MuseNet]::SidFromSd($b)`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['ok', 'refuse', 'ok-force', 'ok-no-account', 'ok', SID_A]);
  assert.doesNotMatch(cli, /affects no per-account filter/);
  assert.match(cli, /leaves that account\s*\n#\s+OPEN unless its own per-SID set is complete/);
  assert.match(cli, /LegacyDecision\(\$problems, \$exists, \[bool\]\$Force\)/);
  assert.match(cli, /\[MuseNet\]::Verify\(\$lsid/);
  assert.match(cli, /WARNING: -Force/);
  assert.match(cli, /if \(\$d -eq 'refuse'\) \{ throw/);
});

test('M2: the recorded SID is refused for another account; the record lives in an administrators-only folder', { skip }, () => {
  const r = ps(`Test-MuseNetRecordedSid '${SID_A}' 'museops-pc1t' { param($s) $null }
Test-MuseNetRecordedSid '${SID_A}' 'museops-pc1t' { param($s) 'PC1\\museops-pc1t' }
Test-MuseNetRecordedSid '${SID_A}' 'museops-pc1t' { param($s) 'PC1\\MUSEOPS-PC1T' }
Test-MuseNetRecordedSid '${SID_A}' 'museops-pc1t' { param($s) 'PC1\\someone-else' }
Test-MuseNetRecordedSid '${SID_A}' 'museops-pc1t' { param($s) 'PC1\\museops-pc1x' }
try { Test-MuseNetRecordedSid 'S-1-5-32-544' 'museops-pc1t' { param($s) $null } } catch { 'REFUSED' }`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['True', 'True', 'True', 'False', 'False', 'REFUSED']);
  const s = readFileSync(setup, 'utf8');
  assert.match(s, /\$nfDir = Join-Path \$env:ProgramData "MuseOps\\\$Machine-netfilter"/);
  assert.match(s, /\$sidFile = Join-Path \$nfDir/);
  assert.doesNotMatch(s, /sidFile[^\n]*LOCALAPPDATA/, 'never a user- or sandbox-writable place');
  assert.match(s, /Invoke-Acl @\(\$nfDir, '\/inheritance:r', '\/grant:r', '\*S-1-5-32-544:\(OI\)\(CI\)F', '\*S-1-5-18:\(OI\)\(CI\)F'/);
  assert.doesNotMatch(s.match(/Invoke-Acl @\(\$nfDir[^\n]*/)[0], /S-1-5-32-545|Everyone|\*S-1-1-0|\$sid\b/, 'only Administrators and SYSTEM');
  assert.match(s, /Test-MuseNetRecordedSid \$fsid \$user/);
});

test('L3: a BlockFile that a non-administrator can write (or own, or sits beside) is refused', { skip }, () => {
  const r = ps(`function Rl($sid, $allow, $rights) { [pscustomobject]@{ Sid = $sid; Allow = $allow; Rights = [long]$rights } }
$adm = 'S-1-5-32-544'; $sys = 'S-1-5-18'; $usr = 'S-1-5-32-545'; $me = '${SID_A}'
function Pr($rules, $owner = $adm) { @(Get-MuseNetAclProblems $rules $owner 'F').Count }
Pr @((Rl $adm $true 2032127), (Rl $sys $true 2032127), (Rl $usr $true 1179817))           # admins full, users read+execute: fine
Pr @((Rl $adm $true 2032127), (Rl $usr $true 1179817), (Rl $me $true 0x2))                 # one user may write data
Pr @((Rl $adm $true 2032127), (Rl $me $true 0x40000000))                                  # generic write
Pr @((Rl $adm $true 2032127), (Rl $me $true 0x10000))                                     # delete
Pr @((Rl $adm $true 2032127), (Rl $me $true 0x40000))                                     # change permissions
Pr @((Rl $adm $true 2032127), (Rl $me $true 0x4))                                         # append (files can be extended)
Pr @((Rl $adm $true 2032127), (Rl $me $false 2032127))                                    # a DENY entry is not a grant
Pr @((Rl $adm $true 2032127)) $me                                                         # owned by a non-admin
Pr @((Rl $adm $true 2032127)) 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
# real file in the temp folder: our own user can write it, so it must be refused
$f = Join-Path $env:TEMP ('nf-acl-' + [guid]::NewGuid().ToString('N') + '.json'); '["198.18.5.5"]' | Set-Content -LiteralPath $f
try { Get-MuseNetBlockList $f; 'ACCEPTED' } catch { if ($_.Exception.Message -like 'BlockFile refused*') { 'REFUSED' } else { 'OTHER: ' + $_.Exception.Message } } finally { Remove-Item -LiteralPath $f -Force }`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['0', '1', '1', '1', '1', '1', '0', '1', '0', 'REFUSED']);
  assert.match(src, /foreach \(\$d in Get-MuseNetAncestorDirs \$full \$env:ProgramData\)/, 'the folders are checked too');
});

test('-BlockFile content reader accepts an array or {"block": []} and validates entries', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'nf-bf-'));
  writeFileSync(join(dir, 'a.json'), '["203.0.113.5", "198.51.100.0/24"]');
  writeFileSync(join(dir, 'b.json'), '{"block": ["203.0.113.5"]}');
  writeFileSync(join(dir, 'c.json'), '["not an ip"]');
  const r = ps(`(Read-MuseNetBlockJson '${join(dir, 'a.json')}') -join ','\n(Read-MuseNetBlockJson '${join(dir, 'b.json')}') -join ','\ntry { Read-MuseNetBlockJson '${join(dir, 'c.json')}'; 'ACCEPTED' } catch { 'REFUSED' }`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['203.0.113.5/32,198.51.100.0/24', '203.0.113.5/32', 'REFUSED']);
});

test('L6: the library has no parameters; net-filter.ps1 is documented as invoke-only; setup dot-sources the library', () => {
  assert.doesNotMatch(src.replace(/Add-Type[\s\S]*?\n'@/, ''), /^\s*param\(/m, 'no script-level param block in the library');
  assert.match(cli, /INVOKE it .*never dot-source it/);
  const s = readFileSync(setup, 'utf8');
  assert.match(s, /^\. \(Join-Path \$PSScriptRoot 'net-filter-lib\.ps1'\)/m);
  assert.doesNotMatch(s, /\. \(Join-Path \$PSScriptRoot 'net-filter\.ps1'\)/);
  assert.match(s, /Install-MuseNetAccount \$sid 8900 8999/);
  assert.match(s, /\[MuseNet\]::Verify\(\$sid, /);
});

test('invoking net-filter.ps1 without a mode switch changes nothing and prints nothing', { skip }, () => {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `& '${nf}'; 'done'`], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'done', r.stderr);
});

test('no private address, host name or user path is hard-coded in the scripts', () => {
  for (const text of [src, cli]) assert.doesNotMatch(text, /C:\\Users\\|\/home\/|\.ts\.net|hetzner/i);
  const ips = [...(src + cli).matchAll(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?:\/\d+)?/g)].map((m) => m[0]);
  const allowed = new Set(['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/3',
    '192.0.0.0/24', '192.0.2.0/24', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '192.88.99.0/24', '127.0.0.1']);
  for (const ip of ips) assert.ok(allowed.has(ip), `unexpected address in the scripts: ${ip}`);
});

test('H1 round 3: ExpectedConds gives the exact field, match, type and value of every condition', { skip }, () => {
  const r = ps(`$plan = [MuseNet]::Plan(8950, 8999, [int[]]@(2526), [string[]]@('203.0.113.7'))
foreach ($i in 0, 2, 5, 7, 20, 21) { ($plan | Where-Object { $_.Index -eq $i } | ForEach-Object { [MuseNet]::ExpectedConds('${SID_A}', $_) }) -join ' ; ' }`);
  assert.equal(r.status, 0, r.err);
  const U = `af043a0a-b34d-4f86-979c-c90371af6e66|0|14|sid:${SID_A}`, F = '632ce23b-5167-435c-86d7-e903684aa80c', P = 'c35a604d-d22b-4e1a-91b4-68f674ee674b', N = 'b235ae9a-1d64-49b8-a44c-5ff3d9095045';
  assert.equal(r.out[0], `${U} ; ${F}|6|3|u32:1 ; ${P}|5|258|range:8950-8999`);
  assert.equal(r.out[1], `${U} ; ${F}|8|3|u32:1`);
  assert.equal(r.out[2], `${U} ; ${F}|6|3|u32:1`);
  assert.equal(r.out[3], `${U} ; ${N}|0|256|net:0a000000/ff000000`);
  assert.equal(r.out[4], `${U} ; ${P}|0|2|u16:25 ; ${P}|0|2|u16:465 ; ${P}|0|2|u16:587 ; ${P}|0|2|u16:2525 ; ${P}|0|2|u16:2526`);
  assert.equal(r.out[5], `${U} ; ${N}|0|256|net:cb007107/ffffffff`);
  // the read-back path produces the same notation
  assert.match(member('static string[] ReadConds('), /u16:|u32:|range:|net:|sid:/);
  assert.match(member('static List<Found> ReadBack('), /x\.Conds = ReadConds\(f\.conds, f\.n\)/);
});

test('round 3 (1): the SID record folder is refused when a link or foreign-owned; owner is set before the ACL', { skip }, () => {
  const r = ps(`$a = 'S-1-5-32-544'; $sys = 'S-1-5-18'; $ti = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'; $me = '${SID_A}'
function Pr($e, $l, $o, $m = $false) { @(Get-MuseNetDirProblems $e $l $o $m).Count }
Pr $false $false $null            # does not exist yet: fine
Pr $false $false $null $true      # but it must exist after creation
Pr $true $false $a
Pr $true $false $sys
Pr $true $false $ti
Pr $true $true $a                 # a junction, even one owned by admins
Pr $true $false $me               # pre-existing and owned by someone else
Pr $true $false $null
$d = Join-Path $env:TEMP ('nf-dir-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Path $d | Out-Null
try { Assert-MuseNetRecordDir $d; 'ACCEPTED' } catch { 'REFUSED' }   # owned by the current user, not an administrator group
try { Assert-MuseNetRecordDir (Join-Path $d 'new'); 'ACCEPTED' } catch { 'REFUSED' }
try { Assert-MuseNetRecordDir (Join-Path $d 'new') -MustExist; 'ACCEPTED' } catch { 'REFUSED' }
Remove-Item -LiteralPath $d -Recurse -Force`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out.slice(0, 8), ['0', '1', '0', '0', '0', '1', '1', '1']);
  // a non-elevated user owns their temp folder; an elevated one owns it as Administrators. Either way a non-existent child is fine
  assert.ok(['REFUSED', 'ACCEPTED'].includes(r.out[8]));
  assert.ok(['REFUSED', 'ACCEPTED'].includes(r.out[9]));
  assert.equal(r.out[10], 'REFUSED', 'must exist after creation');
  const s = readFileSync(setup, 'utf8');
  const at = (x) => s.indexOf(x);
  const iAssert1 = at('Assert-MuseNetRecordDir $nfDir #'), iNew = at('New-Item -ItemType Directory -Force -Path $nfDir'), iOwner = at("'/setowner', '*S-1-5-32-544'"), iAcl = at("'/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18"), iAssert2 = at('Assert-MuseNetRecordDir $nfDir -MustExist');
  assert.ok(iAssert1 > 0 && iAssert1 < iNew && iNew < iOwner && iOwner < iAcl && iAcl < iAssert2, 'check, create, setowner, protected ACL, re-check');
  assert.match(member2('function Assert-MuseNetRecordDir'), /ReparsePoint/);
});

test('round 3 (2): "no such account" is told apart from a lookup error; an error refuses', { skip }, () => {
  const r = ps(`function T($b) { try { Get-MuseNetAccountState '${SID_A}' $b } catch { 'ERROR' } }
T { param($s) [pscustomobject]@{ Name = 'x' } }
T { param($s) $null }
T { param($s) throw 'RPC server unavailable' }
try { Test-MuseNetRecordedSid '${SID_A}' 'museops-pc1t' { param($s) throw 'lookup service down' }; 'ACCEPTED' } catch { 'ERROR' }
# the real lookup, a SID no machine has: absent, and not an error
Get-MuseNetAccountState 'S-1-5-21-4000000001-4000000002-4000000003-1999'`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['exists', 'absent', 'ERROR', 'ERROR', 'absent']);
  assert.match(src, /UserNotFoundException/);
  assert.match(src, /catch \[Security\.Principal\.IdentityNotMappedException\] \{ \$null \}/);
  assert.match(cli, /\$exists = \(Get-MuseNetAccountState \$lsid\) -eq 'exists'/);
  assert.doesNotMatch(cli, /Get-LocalUser[^\n]*SilentlyContinue/);
});

test('round 3 (3): the BlockFile check covers every ancestor folder below ProgramData / the drive root', { skip }, () => {
  const r = ps(`function A($f, $stop) { (Get-MuseNetAncestorDirs $f $stop) -join '|' }
A 'C:\\ProgramData\\MuseOps\\PC1\\cfg\\block.json' 'C:\\ProgramData'
A 'C:\\ProgramData\\block.json' 'C:\\ProgramData'
A 'C:\\ProgramData\\MuseOps\\block.json' 'C:\\ProgramData\\'
A 'D:\\x\\y\\z\\block.json' 'C:\\ProgramData'
A 'D:\\block.json' 'C:\\ProgramData'`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, [
    'C:\\ProgramData\\MuseOps\\PC1\\cfg|C:\\ProgramData\\MuseOps\\PC1|C:\\ProgramData\\MuseOps',
    'C:\\ProgramData',
    'C:\\ProgramData\\MuseOps',
    'D:\\x\\y\\z|D:\\x\\y|D:\\x',
    'D:\\',
  ]);
  assert.match(src, /ReparsePoint\) \{ \$p \+= "folder \$d is a reparse point"/);
});

test('round 3 (5): Install-MuseNetAccount checks the local user itself, before any filter call', { skip }, () => {
  const r = ps(`try { Install-MuseNetAccount '${SID_A}' 8900 8999 -NetshText @("Start Port : 49152\`nNumber of Ports : 16384", "Start Port : 49152\`nNumber of Ports : 16384"); 'ACCEPTED' } catch { $_.Exception.Message }
try { Install-MuseNetAccount 'S-1-5-11' } catch { $_.Exception.Message }`);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out[0], /is not an existing local user account/);
  assert.match(r.out[1], /not an account SID/);
  assert.ok(member2('function Install-MuseNetAccount').indexOf('Resolve-MuseNetSid $Sid -MustBeLocalUser') < member2('function Install-MuseNetAccount').indexOf('[MuseNet]::Install('));
});

test('round 3 (6): LegacySid caps the descriptor size it reads from memory at 4096 bytes', { skip }, () => {
  const r = ps(`foreach ($n in 0, 1, 40, 4096, 4097, 4294967295) { try { [MuseNet]::CheckSdSize([uint32]$n); 'OK' } catch { 'REFUSED' } }`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['REFUSED', 'OK', 'OK', 'OK', 'REFUSED', 'REFUSED']);
  const m = member('public static string LegacySid()');
  assert.ok(m.indexOf('CheckSdSize(b.size)') > 0 && m.indexOf('CheckSdSize(b.size)') < m.indexOf('new byte[b.size]'), 'checked before the buffer is allocated');
});

/** Text of one PowerShell function of the library. */
function member2(sig) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => l.startsWith(sig));
  assert.ok(start >= 0, `function not found: ${sig}`);
  let end = start + 1;
  while (end < lines.length && !/^(function |# )/.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}
