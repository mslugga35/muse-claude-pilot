// Permanent regression tests, one per review finding on PR #42 (owner v67: "stop re-reviewing the same issues").
// Each test is named after its finding id and fails on the code that had the finding. Real PowerShell, real icacls,
// temp folders only (remediate-* under TEMP); the built-in Guest account (disabled, RID 501) and the Guests group stand
// in for the worker and the Codex group.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'isolation-remediate.ps1');
const lib = join(here, '..', 'proof-lib.ps1');
const win = process.platform === 'win32' && spawnSync('powershell', ['-NoProfile', '-Command', 'exit 0']).status === 0;
const skip = win ? false : 'needs Windows PowerShell';
const GUESTS = 'S-1-5-32-546';
const GUEST = win ? spawnSync('powershell', ['-NoProfile', '-Command', "(Get-LocalUser | Where-Object { $_.SID.Value -like '*-501' }).SID.Value"], { encoding: 'utf8' }).stdout.trim() : '';
const long = (p) => `\\\\?\\${p}`;
const run = (args, env = { MUSE_REMEDIATE_TEST: '1' }) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Machine', 'PC1', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
// Runs PowerShell with proof-lib loaded; prints only what the body writes.
const ps = (body, env = {}) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; . $env:PROOF_LIB; ${body}`], { encoding: 'utf8', env: { ...process.env, PROOF_LIB: lib, ...env } });

function setup(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'remediate-'));
  mkdirSync(join(root, 'junk'));
  const cfg = { machine: 'PC1', worker: GUEST, codexGroup: GUESTS, ownerProfile: root, archiveDir: join(root, 'archive'), denyWorker: [{ path: join(root, 'junk'), why: 't', kind: 'junk' }], ...extra };
  const config = join(root, 'cfg.json'); writeFileSync(config, JSON.stringify(cfg));
  return { root, config, cfg };
}
const cleanup = (root) => { spawnSync('cmd', ['/c', 'rd', '/s', '/q', long(root)]); rmSync(root, { recursive: true, force: true }); };

test('6d6341a-M1: -TestRoot cannot be borrowed for a real run (needs the test flag and a TEMP remediate-* root)', { skip }, () => {
  const { root, config } = setup();
  try {
    for (const [args, env] of [[['-TestRoot', root], { MUSE_REMEDIATE_TEST: '' }], [['-TestRoot', 'C:\\'], { MUSE_REMEDIATE_TEST: '1' }]]) {
      const r = run(['-Config', config, ...args, '-Apply'], env);
      assert.notEqual(r.status, 0); assert.match(r.stdout + r.stderr, /only for the automated tests/);
    }
  } finally { cleanup(root); }
});

test('6d6341a-L1: a move journaled as MOVING but never marked MOVED is still put back by rollback', { skip }, () => {
  const { root } = setup();
  try {
    const bak = join(root, 'acl-backups', 'x'); mkdirSync(bak, { recursive: true });
    const src = join(root, 'proj-nul.txt'); const dst = join(root, 'archive-copy.txt');
    writeFileSync(dst, 'moved'); // as if the process died right after the move, before writing MOVED
    writeFileSync(join(bak, 'manifest.json'), JSON.stringify({ machine: 'PC1', acls: [], files: [] }));
    writeFileSync(join(bak, 'journal.txt'), `MOVING\t${src}\t${dst}\n`);
    const r = run(['-Rollback', bak]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(src, 'utf8'), 'moved'); assert.ok(!existsSync(dst));
  } finally { cleanup(root); }
});

test('6d6341a-L2: an Everyone grant that is only inherited stops the plan (remove-everyone could not remove it)', { skip }, () => {
  const { root, config, cfg } = setup();
  try {
    mkdirSync(join(root, 'pub')); spawnSync('icacls', [join(root, 'pub'), '/grant', '*S-1-1-0:(OI)(CI)(RX)']);
    writeFileSync(join(root, 'pub', 'k.pub'), 'ssh-ed25519 AAAA');
    cfg.removeEveryone = [{ path: join(root, 'pub', 'k.pub'), why: 't', kind: 'public-key' }]; writeFileSync(config, JSON.stringify(cfg));
    const r = run(['-Config', config, '-TestRoot', root]);
    assert.equal(r.status, 1); assert.match(r.stdout, /inherited Everyone grant/);
  } finally { cleanup(root); }
});

test('6d6341a-L3: a Codex deny covering the Codex folder stops the plan; a nested git repo is warned about', { skip }, () => {
  const { root, config, cfg } = setup();
  try {
    mkdirSync(join(root, 'home', '.codex'), { recursive: true }); writeFileSync(join(root, 'home', '.codex', 'config.toml'), 'model = "x"\n');
    mkdirSync(join(root, 'docs', 'inner', '.git'), { recursive: true });
    Object.assign(cfg, { codexConfig: { path: join(root, 'home', '.codex', 'config.toml'), untrust: [] }, denyCodex: [{ path: join(root, 'home'), why: 't', kind: 'x' }, { path: join(root, 'docs'), why: 't', kind: 'x' }] });
    writeFileSync(config, JSON.stringify(cfg));
    const r = run(['-Config', config, '-TestRoot', root]);
    assert.equal(r.status, 1); assert.match(r.stdout, /Codex deny would cover the Codex folder/); assert.match(r.stdout, /inner is a git repository/);
  } finally { cleanup(root); }
});

test('7c9292d-M1: an inherit-only deny does not protect the folder itself', { skip }, () => {
  const { root } = setup();
  try {
    const d = join(root, 'io'); mkdirSync(d);
    spawnSync('icacls', [d, '/grant', `*${GUESTS}:(RX)`]);
    spawnSync('icacls', [d, '/deny', `*${GUEST}:(OI)(CI)(IO)(RX)`]);
    const r = ps(`Get-EffectiveAccessStrict $env:D $env:G @('S-1-5-18') 'Read'`, { D: d, G: GUEST });
    assert.match(r.stdout.trim(), /^OPEN/, r.stdout + r.stderr);
  } finally { cleanup(root); }
});

test('7c9292d-M2: real token groups count (a grant to a group the account is in, outside any fixed list) and capability SIDs count as OPEN', { skip }, () => {
  const { root } = setup();
  try {
    const a = join(root, 'g.txt'); writeFileSync(a, 'x');
    spawnSync('icacls', [a, '/inheritance:r', '/grant:r', `*${GUESTS}:(R)`, '*S-1-5-18:(F)']);
    const viaGroup = ps(`Get-AuthzAccess $env:F $env:G 'Read'`, { F: a, G: GUEST });
    assert.equal(viaGroup.stdout.trim(), 'OPEN', 'Windows check sees the real Guests membership');
    const b = join(root, 'c.txt'); writeFileSync(b, 'x');
    spawnSync('icacls', [b, '/inheritance:r', '/grant:r', '*S-1-15-3-1024-1065365936-1281604716-3511738428-1654721687-432734479-3232135806-4053264122-3456934681:(R)', '*S-1-5-18:(F)']);
    const cap = ps(`Get-EffectiveAccessStrict $env:F $env:G @('S-1-5-18') 'Read'`, { F: b, G: GUEST });
    // Windows' own check cannot see capability SIDs (it says DENIED); the strict answer must still be OPEN.
    assert.match(cap.stdout.trim(), /^OPEN/, cap.stdout + cap.stderr);
    assert.equal(ps(`Get-AuthzAccess $env:F $env:G 'Read'`, { F: b, G: GUEST }).stdout.trim(), 'DENIED', 'documents why the strict check is needed');
  } finally { cleanup(root); }
});

test('capability SID: only Synchronize+Traverse on a folder is not read access; any further right, a file, or an AppContainer SID stays OPEN', { skip }, () => {
  const { root } = setup();
  try {
    const CAP = '*S-1-15-3-65536-1-2-3-4-5-6-7-8'; const PKG = '*S-1-15-2-1';
    const check = (name, who, right, file = false) => {
      const p = join(root, name); if (file) writeFileSync(p, 'x'); else mkdirSync(p);
      const g = spawnSync('icacls', [p, '/inheritance:r', '/grant:r', `${who}:${right}`, '*S-1-5-18:(F)'], { encoding: 'utf8' }); assert.equal(g.status, 0, g.stdout + g.stderr);
      return ['Read', 'Write'].map((r) => ps(`Get-EffectiveAccessStrict $env:F $env:G @('S-1-5-18') '${r}'`, { F: p, G: GUEST }).stdout.trim().split(' ')[0]);
    };
    assert.deepEqual(check('pass', CAP, '(S,X)'), ['DENIED', 'DENIED']);
    for (const [name, who, right, file] of [['list', CAP, '(S,X,RD)'], ['attr', CAP, '(S,X,RA)'], ['write', CAP, '(S,X,WD)'], ['perm', CAP, '(S,X,WDAC)'], ['generic', CAP, '(GR)'], ['genexec', CAP, '(OI)(CI)(GE)'], ['pkg', PKG, '(S,X)'], ['file', CAP, '(S,X)', true]]) assert.deepEqual(check(name, who, right, file), ['OPEN', 'OPEN'], name);
  } finally { cleanup(root); }
});

test('7c9292d-M3: a cache file created AFTER the deny pass, or with Allow ordered before the Deny, is not set aside', { skip }, () => {
  const { root } = setup();
  try {
    const low = join(root, 'AppData', 'LocalLow'); mkdirSync(low, { recursive: true });
    const old = join(low, 'a'.repeat(64)); const fresh = join(low, 'b'.repeat(64)); const odd = join(low, 'c'.repeat(64));
    for (const f of [old, fresh, odd]) { writeFileSync(f, Buffer.from('INSCdata', 'latin1')); spawnSync('icacls', [f, '/inheritance:r', '/grant:r', '*S-1-5-11:(F)', '*S-1-5-18:(F)']); }
    spawnSync('icacls', [old, '/deny', `*${GUEST}:(F)`]); // the per-install deny reached only the old file
    // Non-canonical DACL (Allow for Authenticated Users BEFORE the worker Deny), written raw so Windows keeps the order.
    const r0 = ps(`$s = New-Object Security.AccessControl.RawSecurityDescriptor ("O:SYD:(A;;FA;;;AU)(D;;FA;;;$env:G)(A;;FA;;;SY)"); $b = New-Object byte[] $s.BinaryLength; $s.GetBinaryForm($b, 0); $fs = New-Object Security.AccessControl.FileSecurity; $fs.SetSecurityDescriptorBinaryForm($b); [IO.File]::SetAccessControl($env:F, $fs); (Get-Acl $env:F).Sddl`, { F: odd, G: GUEST });
    const findings = [old, fresh, odd].map((f) => `${f} (S-1-5-11)`).join('|');
    const r = ps(`@(Select-SharedCacheSetAside ($env:L -split '\\|') $env:P $env:G @('S-1-5-18')) -join '|'`, { L: findings, P: root, G: GUEST });
    const set = r.stdout.trim().split('|').filter(Boolean);
    assert.deepEqual(set, [`${old} (S-1-5-11)`], `${r.stdout}${r.stderr} sddl=${r0.stdout}`);
  } finally { cleanup(root); }
});

test('7c9292d-L1: a credential file inside a kept (Codex-readable) folder is denied to Codex while the folder stays readable', { skip }, () => {
  const { root, config, cfg } = setup();
  try {
    const keep = join(root, '.cargo'); mkdirSync(keep); spawnSync('icacls', [keep, '/grant', `*${GUESTS}:(OI)(CI)(RX)`]);
    writeFileSync(join(keep, 'credentials.toml'), '[registry]\ntoken = "placeholder"\n');
    Object.assign(cfg, { denyCodex: [{ path: join(keep, 'credentials.toml'), why: 't', kind: 'credentials' }], codexKeep: [keep] });
    writeFileSync(config, JSON.stringify(cfg));
    assert.equal(run(['-Config', config, '-TestRoot', root, '-Apply']).status, 0);
    const v = run(['-Config', config, '-TestRoot', root, '-Verify']);
    assert.equal(v.status, 0, v.stdout + v.stderr);
  } finally { cleanup(root); }
});

test('7c9292d-L2: single-quoted project tables are removed; double-quoted or escaped spellings stop the plan', { skip }, () => {
  for (const [header, ok] of [["[projects.'C:\\Users\\me']", true], ['[projects."C:\\\\Users\\\\me"]', false], ["[projects.'C:\\Users\\me'.extra]", false]]) {
    const { root, config, cfg } = setup();
    try {
      const toml = join(root, 'config.toml'); writeFileSync(toml, `model = "x"\n\n${header}\ntrust_level = "trusted"\n`);
      cfg.codexConfig = { path: toml, untrust: ['C:\\Users\\me'] }; writeFileSync(config, JSON.stringify(cfg));
      const r = run(['-Config', config, '-TestRoot', root, '-Apply']);
      if (ok) { assert.equal(r.status, 0, r.stdout + r.stderr); assert.doesNotMatch(readFileSync(toml, 'utf8'), /Users/); }
      else { assert.equal(r.status, 1, header); assert.match(r.stdout, /form this script does not edit/); }
    } finally { cleanup(root); }
  }
});

test('7c9292d-L3: a Codex grant re-added after the remediation makes Verify fail with an ALERT', { skip }, () => {
  const { root, config, cfg } = setup();
  try {
    const g = join(root, 'granted'); mkdirSync(g); spawnSync('icacls', [g, '/grant', `*${GUESTS}:(OI)(CI)(RX)`]);
    cfg.removeCodexGrant = [{ path: g, why: 't', kind: 'codex-grant' }]; writeFileSync(config, JSON.stringify(cfg));
    assert.equal(run(['-Config', config, '-TestRoot', root, '-Apply']).status, 0);
    assert.equal(run(['-Config', config, '-TestRoot', root, '-Verify']).status, 0);
    spawnSync('icacls', [g, '/grant', `*${GUESTS}:(OI)(CI)(RX)`]); // drift: Codex re-provisions its grant
    const v = run(['-Config', config, '-TestRoot', root, '-Verify']);
    assert.equal(v.status, 1); assert.match(v.stdout, /ALERT: access drift/);
  } finally { cleanup(root); }
});

test('b5e9474-L3: the daily drift check runs -Verify as the owner, unelevated, with no stored password, daily and at sign-in', { skip }, () => {
  const r = ps(`. (Join-Path (Split-Path $env:PROOF_LIB) 'drift-task.ps1'); $d = New-DriftTaskDefinition 'C:\\x\\drift' 'PC1' 'C:\\x\\remediation-PC1.json' 'PC\\owner'
"logon=" + $d.Principal.LogonType; "run=" + $d.Principal.RunLevel; "user=" + $d.Principal.UserId
"triggers=" + (@($d.Triggers | ForEach-Object { $_.CimClass.CimClassName }) -join ',')
"args=" + $d.Actions[0].Arguments; "multi=" + $d.Settings.MultipleInstances; "limit=" + $d.Settings.ExecutionTimeLimit; "priority=" + $d.Settings.Priority`);
  const out = r.stdout;
  assert.match(out, /logon=Interactive/, out + r.stderr);
  assert.match(out, /run=Limited/);
  assert.match(out, /user=PC\\owner/);
  assert.match(out, /triggers=MSFT_TaskTimeTrigger,MSFT_TaskLogonTrigger/);
  assert.match(out, /args=--headless .*isolation-remediate\.ps1" -Machine PC1 -Verify -Config "C:\\x\\remediation-PC1\.json"/);
  assert.match(out, /multi=IgnoreNew/); assert.match(out, /limit=PT55M/); assert.match(out, /priority=5/, 'normal priority: a busy PC may not starve it');
});

test('b5e9474-N1: a run that stopped between journaling the config edit and finishing it is fully undone', { skip }, () => {
  const { root, config, cfg } = setup();
  try {
    const toml = join(root, 'config.toml');
    const original = "model = \"x\"\n\n[projects.'C:\\Users\\me']\ntrust_level = \"trusted\"\n";
    writeFileSync(toml, original);
    cfg.codexConfig = { path: toml, untrust: ['C:\\Users\\me'] }; writeFileSync(config, JSON.stringify(cfg));
    const a = run(['-Config', config, '-TestRoot', root, '-Apply']);
    assert.equal(a.status, 0, a.stdout + a.stderr);
    const bak = /-Rollback "([^"]+)"/.exec(a.stdout)[1];
    // Simulate the crash: the write happened, but FILEDONE was never journaled.
    const j = join(bak, 'journal.txt');
    writeFileSync(j, readFileSync(j, 'utf8').split(/\r?\n/).filter((l) => !l.startsWith('FILEDONE')).join('\n'));
    const r = run(['-Rollback', bak]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(readFileSync(toml, 'utf8'), /\[projects\.'C:\\Users\\me'\]\r?\ntrust_level = "trusted"/, 'trust restored even without FILEDONE');
  } finally { cleanup(root); }
});

test('b5e9474-N2: a "must keep access" check does not pass on an error', { skip }, () => {
  const { root, config, cfg } = setup();
  try {
    // A kept path whose ACL cannot be read (a file named "nul": Get-Acl fails on the reserved name). The old keep check
    // accepted anything starting with OPEN, and the strict check turns errors into "OPEN (authz ERROR ...)".
    const keep = join(root, 'kept'); mkdirSync(keep); writeFileSync(long(join(keep, 'nul')), 'x');
    cfg.codexKeep = [join(keep, 'nul')]; writeFileSync(config, JSON.stringify(cfg));
    const v = run(['-Config', config, '-TestRoot', root, '-Verify']);
    assert.equal(v.status, 1, v.stdout); assert.match(v.stdout, /must keep access.*is ERROR/);
  } finally { cleanup(root); }
});

test('b5e9474-N3: inline-table and dotted-key spellings of the project stop the plan; longer paths of other projects do not', { skip }, () => {
  const cases = [
    ["projects = { 'C:\\Users\\me' = { trust_level = \"trusted\" } }", false],
    ["projects.'C:\\Users\\me'.trust_level = \"trusted\"", false],
    ["[projects.'C:\\Users\\me\\repo']\ntrust_level = \"trusted\"", true],
  ];
  for (const [extra, ok] of cases) {
    const { root, config, cfg } = setup();
    try {
      const toml = join(root, 'config.toml');
      writeFileSync(toml, `model = "x"\n${extra}\n\n[projects.'C:\\Users\\me']\ntrust_level = "trusted"\n`);
      cfg.codexConfig = { path: toml, untrust: ['C:\\Users\\me'] }; writeFileSync(config, JSON.stringify(cfg));
      const r = run(['-Config', config, '-TestRoot', root]);
      if (ok) assert.equal(r.status, 0, `${extra}\n${r.stdout}`);
      else { assert.equal(r.status, 1, extra); assert.match(r.stdout, /form this script does not edit/); }
    } finally { cleanup(root); }
  }
});

test('7c9292d-L4: rollback keeps config edits made after Apply and re-adds only the removed project table', { skip }, () => {
  const { root, config, cfg } = setup();
  try {
    const toml = join(root, 'config.toml');
    writeFileSync(toml, "model = \"x\"\n\n[projects.'C:\\Users\\me']\ntrust_level = \"trusted\"\n");
    cfg.codexConfig = { path: toml, untrust: ['C:\\Users\\me'] }; writeFileSync(config, JSON.stringify(cfg));
    const a = run(['-Config', config, '-TestRoot', root, '-Apply']);
    assert.equal(a.status, 0, a.stdout + a.stderr);
    writeFileSync(toml, readFileSync(toml, 'utf8') + '\n[later]\nadded_by_codex = true\n'); // unrelated later edit
    const bak = /-Rollback "([^"]+)"/.exec(a.stdout)[1];
    const r = run(['-Rollback', bak]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const now = readFileSync(toml, 'utf8');
    assert.match(now, /added_by_codex = true/, 'later edit kept');
    assert.match(now, /\[projects\.'C:\\Users\\me'\]\ntrust_level = "trusted"/, 'removed table re-added');
    assert.ok(readdirSync(bak).some((f) => f.endsWith('.pre-rollback')), 'copy of the file before rollback kept');
  } finally { cleanup(root); }
});
