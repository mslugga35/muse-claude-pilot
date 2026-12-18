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
const setup = join(here, '..', 'setup-test-account.ps1');
const src = readFileSync(nf, 'utf8');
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
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { env: { ...process.env, NF: nf }, encoding: 'utf8' });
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

test('net-filter.ps1 and setup-test-account.ps1 parse (5.1)', { skip }, () => {
  const script = 'foreach ($f in $env:FILES.Split([char]10)) { $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$e); foreach ($x in $e) { Write-Output ("{0}:{1}: {2}" -f $f, $x.Extent.StartLineNumber, $x.Message) } }';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, FILES: [nf, setup].join('\n') }, encoding: 'utf8' });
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

test('Clear, Remove, Install and Status touch only keys derived from the given SID', () => {
  const clear = member('static void Clear(IntPtr e, string sid)');
  assert.match(clear, /KeyFor\(sid, i\)/);
  assert.match(clear, /SubFor\(sid\)/);
  assert.doesNotMatch(clear, /new Guid\(|Legacy/);
  for (const sig of ['public static void Install(string sid, int lo', 'public static void Remove(string sid)', 'public static string[] Status(string sid)']) {
    const m = member(sig);
    assert.doesNotMatch(m, /new Guid\(|Legacy|LegacyKey|LegacySub/, sig);
  }
  assert.match(member('public static void Remove(string sid)'), /Clear\(e, s\)/);
  assert.match(member('public static void Install(string sid, int lo'), /Clear\(e, s\)/);
  // the one-transaction replace stays: begin, work, commit, abort on failure
  const tx = member('static void InTransaction');
  for (const w of ['FwpmTransactionBegin0', 'FwpmTransactionCommit0', 'FwpmTransactionAbort0']) assert.match(tx, new RegExp(w));
});

test('no fixed GUID remains in the install path; the legacy keys are reachable only through -RemoveLegacy', () => {
  for (const sig of ['static void Clear(IntPtr e, string sid)', 'static void Add(IntPtr e, string sid', 'static void InTransaction', 'public static void Install(string sid, int lo', 'public static void Remove(string sid)', 'public static string[] Status(string sid)', 'public static List<Item> Plan(']) {
    assert.doesNotMatch(member(sig), /new Guid\(\s*"[0-9a-f-]{36}"|Legacy/i, sig);
  }
  // legacy literals appear only in the two legacy definitions
  const literals = src.split('\n').filter((l) => /new Guid\("6d757365-6f70-7300-7465-7374/.test(l));
  assert.equal(literals.length, 2);
  assert.ok(literals.every((l) => /Legacy(Key|Sub)/.test(l)));
  // callers of the legacy remover: only the explicit switch
  const callers = src.split('\n').filter((l) => /\[MuseNet\]::RemoveLegacy\(\)/.test(l));
  assert.equal(callers.length, 1);
  assert.match(src, /if \(\$RemoveLegacy\) \{\s*\n\s*\[MuseNet\]::RemoveLegacy\(\)/);
  assert.doesNotMatch(readFileSync(setup, 'utf8'), /RemoveLegacy/);
  // the setup script no longer calls the parameterless Remove/Installed/Count
  const s = readFileSync(setup, 'utf8');
  assert.doesNotMatch(s, /\[MuseNet\]::(Remove\(\)|Installed\(\)|Count)\b/);
  assert.match(s, /& \(Join-Path \$PSScriptRoot 'net-filter\.ps1'\)/);
});

test('the plan: SMTP ports, listed IPs, own test window, and everything that existed before', { skip }, () => {
  const r = ps(`[MuseNet]::Plan(8950, 8999, $null, [string[]]@('203.0.113.7', '198.51.100.9/24', '203.0.113.7')) | ForEach-Object { $_.Describe() }`);
  assert.equal(r.status, 0, r.err);
  const plan = r.out;
  assert.ok(plan.some((l) => /block-smtp\|connect4\|block\|ports 25,465,587,2525$/.test(l)), plan.join('\n'));
  assert.ok(plan.some((l) => l.endsWith('|net 203.0.113.7/32')));
  assert.ok(plan.some((l) => l.endsWith('|net 198.51.100.0/24')), 'host bits cleared');
  assert.equal(plan.filter((l) => l.includes('block-listed-ip')).length, 2, 'duplicates dropped');
  assert.equal(plan.filter((l) => /permit-test-ports.*ports 8950-8999$/.test(l)).length, 2, 'window applies to v4 and v6');
  assert.ok(!plan.some((l) => /8900/.test(l)), 'the default window is not hard-coded');
  for (const n of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/3']) assert.ok(plan.some((l) => l.endsWith(`|net ${n}`)), n);
  assert.ok(plan.some((l) => l.includes('block-ipv6|connect6')));
  assert.equal(plan.filter((l) => l.includes('block-inbound')).length, 2);
  assert.ok(plan.some((l) => l.includes('block-local|connect4')));
  // the plan indexes are unique and inside the 64 that Clear removes
  const ix = plan.map((l) => Number(l.split('|')[0]));
  assert.equal(new Set(ix).size, ix.length);
  assert.ok(ix.every((i) => i >= 0 && i < 64));
});

test('defaults: test account keeps 8900-8999, SMTP blocked; custom SMTP list and empty list work', { skip }, () => {
  const r = ps(`[MuseNet]::DefaultCount\n([MuseNet]::Plan(8900, 8999, $null, $null) | ForEach-Object { $_.Describe() }) -join ';'\n([MuseNet]::Plan(8900, 8999, [int[]]@(), $null)).Count`);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out[0], '15');
  assert.match(r.out[1], /permit-test-ports\|connect4\|permit\|ports 8900-8999/);
  assert.match(r.out[1], /ports 25,465,587,2525/);
  assert.equal(r.out[2], '14', 'no SMTP filter when the list is empty');
});

test('bad input is refused: addresses, prefixes, windows, SMTP ports, SIDs, too many entries', { skip }, () => {
  const tries = [
    "[MuseNet]::ParseNet('999.1.1.1')", "[MuseNet]::ParseNet('1.2.3')", "[MuseNet]::ParseNet('1.2.3.4/4')", "[MuseNet]::ParseNet('1.2.3.4/33')",
    "[MuseNet]::ParseNet('0.0.0.0/0')", "[MuseNet]::ParseNet('example.com')", "[MuseNet]::ParseNet('::1')",
    '[MuseNet]::Plan(8999, 8900, $null, $null)', '[MuseNet]::Plan(80, 8999, $null, $null)', '[MuseNet]::Plan(8900, 70000, $null, $null)',
    '[MuseNet]::Plan(8900, 8999, [int[]]@(0), $null)', "[MuseNet]::KeyFor('not-a-sid', 0)", "[MuseNet]::KeyFor('${SID_A}', 64)",
    "[MuseNet]::Plan(8900, 8999, $null, [string[]](1..60 | ForEach-Object { \"10.0.$_.1\" }))",
  ];
  const body = tries.map((t) => `try { ${t} | Out-Null; 'ACCEPTED' } catch { 'REFUSED' }`).join('\n');
  const r = ps(body);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, tries.map(() => 'REFUSED'));
});

test('-BlockFile reader accepts an array or {"block": []} and validates entries', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'nf-bf-'));
  writeFileSync(join(dir, 'a.json'), '["203.0.113.5", "198.51.100.0/24"]');
  writeFileSync(join(dir, 'b.json'), '{"block": ["203.0.113.5"]}');
  writeFileSync(join(dir, 'c.json'), '["not an ip"]');
  const r = ps(`(Get-MuseNetBlockList '${join(dir, 'a.json')}') -join ','\n(Get-MuseNetBlockList '${join(dir, 'b.json')}') -join ','\ntry { Get-MuseNetBlockList '${join(dir, 'c.json')}'; 'ACCEPTED' } catch { 'REFUSED' }`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out, ['203.0.113.5/32,198.51.100.0/24', '203.0.113.5/32', 'REFUSED']);
});

test('no private address, host name or user path is hard-coded in the script', () => {
  assert.doesNotMatch(src, /\b(?:203\.0\.113|198\.51\.100)\./, 'documentation ranges only belong in tests');
  assert.doesNotMatch(src, /C:\\Users\\|\/home\/|\.ts\.net|hetzner/i);
  // only the built-in private ranges appear as addresses
  const ips = [...src.matchAll(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?:\/\d+)?/g)].map((m) => m[0]);
  const allowed = new Set(['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/3', '127.0.0.1']); // 127.0.0.1 only in the header comment
  for (const ip of ips) assert.ok(allowed.has(ip), `unexpected address in the script: ${ip}`);
});
