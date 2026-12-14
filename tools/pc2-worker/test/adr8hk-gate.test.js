// adr8hk option B (owner v68): the worker refuses to start while any protected Intel cache file is open to it, plus the
// owner-side daily check that writes the gate status. Permanent tests named adr8hk-B<n>. Real PowerShell and icacls, temp
// folders only; the built-in Guest account (RID 501) stands in for the worker in the Verify/FixCache tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..');
const gate = join(dir, 'worker-gate.ps1');
const script = join(dir, 'isolation-remediate.ps1');
const win = process.platform === 'win32' && spawnSync('powershell', ['-NoProfile', '-Command', 'exit 0']).status === 0;
const skip = win ? false : 'needs Windows PowerShell';
const ME = win ? spawnSync('powershell', ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8' }).stdout.trim() : '';
const GUEST = win ? spawnSync('powershell', ['-NoProfile', '-Command', "(Get-LocalUser | Where-Object { $_.SID.Value -like '*-501' }).SID.Value"], { encoding: 'utf8' }).stdout.trim() : '';
const verdict = (status) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; . $env:GATE; Get-WorkerGateVerdict $env:ST`], { encoding: 'utf8', env: { ...process.env, GATE: gate, ST: status } }).stdout.trim();
const run = (args) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Machine', 'PC1', ...args], { encoding: 'utf8', env: { ...process.env, MUSE_REMEDIATE_TEST: '1' } });
const iso = (h) => new Date(Date.now() + h * 3600e3).toISOString();
const unlock = (p) => spawnSync('icacls', [p, '/remove:d', `*${ME}`, `*${GUEST}`, '/T', '/C', '/Q']);

function tree() {
  const root = mkdtempSync(join(tmpdir(), 'remediate-'));
  const denied = join(root, 'denied.bin'); writeFileSync(denied, 'x');
  const deniedDir = join(root, 'guard'); mkdirSync(deniedDir); writeFileSync(join(deniedDir, 'f'), 'x');
  const open = join(root, 'open.bin'); writeFileSync(open, 'x');
  spawnSync('icacls', [denied, '/deny', `*${ME}:(F)`]);
  spawnSync('icacls', [deniedDir, '/deny', `*${ME}:(OI)(CI)(F)`]);
  const st = (o) => { const p = join(root, `st-${Math.random().toString(36).slice(2)}.json`); writeFileSync(p, typeof o === 'string' ? o : JSON.stringify(o)); return p; };
  return { root, denied, deniedDir, open, gone: join(root, 'gone.bin'), st };
}
const done = (root) => { unlock(root); rmSync(root, { recursive: true, force: true }); };
// An elevated test runner may hold SeBackupPrivilege, which lists any folder whatever its DACL (the real worker, a standard
// user, does not). Guard folders that must read as DENIED are then replaced by a missing path (GONE also passes).
const listBypass = (p) => spawnSync('powershell', ['-NoProfile', '-Command', 'try { [void][IO.Directory]::EnumerateFileSystemEntries($env:D).GetEnumerator().MoveNext(); "OPEN" } catch { "DENIED" }'], { encoding: 'utf8', env: { ...process.env, D: p } }).stdout.trim() === 'OPEN';

test('adr8hk-B1: the gate blocks on a missing, unreadable, DRIFT, stale, future-dated or incomplete status, and passes only a fresh OK one', { skip }, () => {
  const t = tree();
  try {
    const guard = listBypass(t.deniedDir) ? t.gone : t.deniedDir;
    const ok = { verdict: 'OK', checkedAt: iso(-1), cacheFiles: [t.denied, t.gone], guards: [guard] };
    assert.equal(verdict(t.st(ok)), 'OK');
    assert.match(verdict(join(t.root, 'missing.json')), /^BLOCKED status file missing/);
    assert.match(verdict(t.st('{not json')), /^BLOCKED status file is not valid JSON/);
    assert.match(verdict(t.st({ ...ok, verdict: 'DRIFT', exposed: ['a'] })), /^BLOCKED owner check verdict DRIFT/);
    assert.match(verdict(t.st({ ...ok, verdict: 'ok' })), /^BLOCKED owner check verdict ok/, 'case-sensitive OK');
    assert.match(verdict(t.st({ ...ok, checkedAt: iso(-3.1) })), /^BLOCKED status is stale/, 'owner 12-08: hourly check, 3 h cap');
    assert.equal(verdict(t.st({ ...ok, checkedAt: iso(-2.5) })), 'OK');
    assert.match(verdict(t.st({ ...ok, checkedAt: iso(2) })), /^BLOCKED status is dated in the future/);
    assert.match(verdict(t.st({ ...ok, checkedAt: 'yesterday' })), /^BLOCKED status has no valid checkedAt/);
    assert.match(verdict(t.st({ verdict: 'OK', checkedAt: iso(-1) })), /^BLOCKED status lists no cacheFiles\/guards/);
  } finally { done(t.root); }
});

test('adr8hk-B2: the gate does not trust an OK status: its own probe of a listed cache file or guard folder that it CAN open blocks', { skip }, () => {
  const t = tree();
  try {
    assert.match(verdict(t.st({ verdict: 'OK', checkedAt: iso(-1), cacheFiles: [t.denied, t.open], guards: [] })), /^BLOCKED worker can read cache file open\.bin/);
    assert.match(verdict(t.st({ verdict: 'OK', checkedAt: iso(-1), cacheFiles: [t.denied], guards: [t.root] })), /^BLOCKED worker can list /);
    // Denied for reading data only: the file stays writable, and the write probe catches it.
    const wo = join(t.root, 'writeonly.bin'); writeFileSync(wo, 'x'); spawnSync('icacls', [wo, '/deny', `*${ME}:(RD)`]);
    assert.match(verdict(t.st({ verdict: 'OK', checkedAt: iso(-1), cacheFiles: [wo], guards: [] })), /^BLOCKED worker can write cache file writeonly\.bin/);
  } finally { done(t.root); }
});

function cacheSetup() {
  const root = mkdtempSync(join(tmpdir(), 'remediate-'));
  mkdirSync(join(root, 'junk'));
  const low = join(root, 'AppData', 'LocalLow'); const intel = join(low, 'Intel'); mkdirSync(intel, { recursive: true });
  const old = join(low, 'a'.repeat(64)); const fresh = join(low, 'b'.repeat(64));
  for (const f of [old, fresh]) { writeFileSync(f, Buffer.from('INSCdata', 'latin1')); spawnSync('icacls', [f, '/inheritance:r', '/grant:r', '*S-1-5-11:(F)', '*S-1-5-18:(F)']); }
  spawnSync('icacls', [old, '/deny', `*${GUEST}:(F)`]); // the install's deny reached the old file; "fresh" appeared later
  spawnSync('icacls', [intel, '/deny', `*${GUEST}:(OI)(CI)(F)`]);
  const cfg = { machine: 'PC1', worker: GUEST, codexGroup: 'S-1-5-32-546', ownerProfile: root, archiveDir: join(root, 'archive'), denyWorker: [{ path: join(root, 'junk'), why: 't', kind: 'junk' }] };
  const config = join(root, 'cfg.json'); writeFileSync(config, JSON.stringify(cfg));
  return { root, config, old, fresh, status: join(root, 'drift-status.json') };
}

test('adr8hk-B3: a cache file created after the last deny pass makes the owner check fail and write a DRIFT status naming it', { skip }, () => {
  const c = cacheSetup();
  try {
    const v = run(['-Config', c.config, '-TestRoot', c.root, '-Verify', '-StatusFile', c.status]);
    assert.equal(v.status, 1, v.stdout + v.stderr);
    assert.match(v.stdout, /Intel shader cache: 2 files, 1 open to the worker/);
    const st = JSON.parse(readFileSync(c.status, 'utf8'));
    assert.equal(st.verdict, 'DRIFT'); assert.deepEqual(st.exposed, ['b'.repeat(64)]);
    assert.equal(st.cacheFiles.length, 2); assert.equal(st.guards.length, 2);
    assert.ok(!Number.isNaN(Date.parse(st.checkedAt)));
  } finally { unlock(c.root); rmSync(c.root, { recursive: true, force: true }); }
});

test('adr8hk-B4: -FixCache (owner, unelevated) closes the new file for the worker only; the next check is OK and the status is overwritten', { skip }, () => {
  const c = cacheSetup();
  try {
    assert.equal(run(['-Config', c.config, '-TestRoot', c.root, '-Verify', '-StatusFile', c.status]).status, 1);
    const f = run(['-Config', c.config, '-TestRoot', c.root, '-FixCache']);
    assert.equal(f.status, 0, f.stdout + f.stderr); assert.match(f.stdout, /FIXCACHE: 2 cache files, 1 deny\(s\) added, 0 still open/);
    const sddl = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Acl -LiteralPath '${c.fresh}').Sddl`], { encoding: 'utf8' }).stdout;
    assert.match(sddl, new RegExp(`\\(D;;FA;;;(LG|${GUEST})\\)`), 'worker-only deny (LG is the built-in Guest alias)');assert.match(sddl, /\(A;;FA;;;AU\)/, 'the owner apps keep their grant');
    const v = run(['-Config', c.config, '-TestRoot', c.root, '-Verify', '-StatusFile', c.status]);
    assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.equal(JSON.parse(readFileSync(c.status, 'utf8')).verdict, 'OK');
  } finally { unlock(c.root); rmSync(c.root, { recursive: true, force: true }); }
});

test('jfnsj1-F1: a cache file the owner run cannot fix (icacls fails) still makes the hourly run write DRIFT over an old OK status', { skip }, (t) => {
  const c = cacheSetup();
  try {
    // The "fresh" file becomes unfixable for this account: owner SYSTEM, only read for Authenticated Users (no WRITE_DAC).
    const own = spawnSync('icacls', [c.fresh, '/setowner', '*S-1-5-18']);
    if (own.status !== 0) { t.skip('needs an elevated runner to hand the file to SYSTEM'); return; }
    spawnSync('icacls', [c.fresh, '/inheritance:r', '/grant:r', '*S-1-5-11:(R)', '*S-1-5-18:(F)']);
    writeFileSync(c.status, JSON.stringify({ verdict: 'OK', checkedAt: iso(-0.5), cacheFiles: [c.old], guards: [] }));
    const v = run(['-Config', c.config, '-TestRoot', c.root, '-FixCache', '-Verify', '-StatusFile', c.status]);
    assert.equal(v.status, 1, v.stdout + v.stderr);
    assert.match(v.stdout, /FAIL could not add the worker deny to .*b{64}/);
    assert.match(v.stdout, /FIXCACHE: 2 cache files, 0 deny\(s\) added, [1-9]\d* still open/);
    const st = JSON.parse(readFileSync(c.status, 'utf8'));
    assert.equal(st.verdict, 'DRIFT', 'the old OK status must not survive'); assert.deepEqual(st.exposed, ['b'.repeat(64)]);
    assert.match(verdict(c.status), /^BLOCKED owner check verdict DRIFT/, 'the worker gate blocks at once');
  } finally {
    spawnSync('takeown', ['/f', c.fresh]); spawnSync('icacls', [c.fresh, '/reset']);
    unlock(c.root); rmSync(c.root, { recursive: true, force: true });
  }
});

test('adr8hk-B7: the hourly owner run (-FixCache -Verify) closes a new cache file and writes OK in ONE run, no manual step', { skip }, () => {
  const c = cacheSetup();
  try {
    const v = run(['-Config', c.config, '-TestRoot', c.root, '-FixCache', '-Verify', '-StatusFile', c.status]);
    assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.match(v.stdout, /FIXCACHE: 2 cache files, 1 deny\(s\) added, 0 still open/);
    const st = JSON.parse(readFileSync(c.status, 'utf8'));
    assert.equal(st.verdict, 'OK'); assert.deepEqual(st.exposed, []);
  } finally { unlock(c.root); rmSync(c.root, { recursive: true, force: true }); }
});

test('adr8hk-B8: nested Intel cache (LocalLow\\Intel\\ShaderCache\\...): new and recreated files and protected folders are found, fixed and verified by the same scan; junctions are never followed', { skip }, () => {
  const c = cacheSetup();
  const intel = join(c.root, 'AppData', 'LocalLow', 'Intel');
  const sc = join(intel, 'ShaderCache'); mkdirSync(sc);
  const deep = join(sc, 'sub'); mkdirSync(deep);
  const nested = join(sc, 'c'.repeat(64)); const deeper = join(deep, 'd'.repeat(64));
  // Like the driver: each nested file and the deep folder get a PROTECTED DACL open to Authenticated Users, so the
  // inheritable deny on Intel never reaches them.
  const driverAcl = (p) => spawnSync('icacls', [p, '/inheritance:r', '/grant:r', '*S-1-5-11:(F)', '*S-1-5-18:(F)', `*${ME}:(F)`]);
  const mk = (f) => { writeFileSync(f, Buffer.from('INSCdata', 'latin1')); driverAcl(f); };
  mk(nested); mk(deeper); driverAcl(deep);
  spawnSync('icacls', [c.old, '/remove:d', `*${GUEST}`]); spawnSync('icacls', [c.old, '/deny', `*${GUEST}:(F)`]);
  const outside = join(c.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'e'.repeat(64)), 'INSC');
  const link = join(intel, 'link');
  const sddl = (p) => spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Acl -LiteralPath '${p}').Sddl`], { encoding: 'utf8' }).stdout.trim();
  try {
    const before = run(['-Config', c.config, '-TestRoot', c.root, '-Verify', '-StatusFile', c.status]);
    assert.equal(before.status, 1, before.stdout + before.stderr);
    let st = JSON.parse(readFileSync(c.status, 'utf8'));
    assert.equal(st.verdict, 'DRIFT');
    for (const f of [nested, deeper]) assert.ok(st.cacheFiles.includes(f), `nested file listed: ${f}`);
    assert.ok(st.exposed.includes('c'.repeat(64)) && st.exposed.includes('d'.repeat(64)), st.exposed.join(','));
    assert.ok(st.guards.includes(sc) && st.guards.includes(deep), 'nested folders are guards');

    // A junction under Intel: reported, never followed, its target left untouched.
    assert.equal(spawnSync('cmd', ['/c', 'mklink', '/J', link, outside]).status, 0, 'mklink /J');
    const outsideAcl = sddl(join(outside, 'e'.repeat(64)));
    const j = run(['-Config', c.config, '-TestRoot', c.root, '-FixCache', '-Verify', '-StatusFile', c.status]);
    assert.equal(j.status, 1, j.stdout + j.stderr);
    assert.match(j.stdout, /FAIL Intel cache reparse point: .*link/);
    assert.equal(sddl(join(outside, 'e'.repeat(64))), outsideAcl, 'junction target not modified');
    assert.ok(!JSON.parse(readFileSync(c.status, 'utf8')).cacheFiles.some((f) => f.includes('e'.repeat(64))), 'junction not followed');
    spawnSync('cmd', ['/c', 'rmdir', link]);

    // One hourly run closes every nested file and folder, for the worker only.
    const fix = run(['-Config', c.config, '-TestRoot', c.root, '-FixCache', '-Verify', '-StatusFile', c.status]);
    assert.equal(fix.status, 0, fix.stdout + fix.stderr);
    st = JSON.parse(readFileSync(c.status, 'utf8'));
    assert.equal(st.verdict, 'OK'); assert.deepEqual(st.exposed, []);
    for (const p of [nested, deeper, deep]) {
      const s = sddl(p);
      assert.match(s, new RegExp(`\\(D;[A-Z]*;FA;;;(LG|${GUEST})\\)`), `worker deny on ${p}: ${s}`);
      assert.match(s, /\(A;[A-Z]*;FA;;;AU\)/, `Authenticated Users keep Full control on ${p}`);
      assert.match(s, new RegExp(`\\(A;[A-Z]*;FA;;;${ME}\\)`), `owner keeps Full control on ${p}`);
    }

    // The driver deletes and recreates a cache file: the new file is open again, caught and closed by the next run.
    rmSync(nested); mk(nested);
    const again = run(['-Config', c.config, '-TestRoot', c.root, '-Verify', '-StatusFile', c.status]);
    assert.equal(again.status, 1, again.stdout + again.stderr);
    assert.deepEqual(JSON.parse(readFileSync(c.status, 'utf8')).exposed, ['c'.repeat(64)]);
    assert.match(verdict(c.status), /^BLOCKED owner check verdict DRIFT/);
    const refix = run(['-Config', c.config, '-TestRoot', c.root, '-FixCache', '-Verify', '-StatusFile', c.status]);
    assert.equal(refix.status, 0, refix.stdout + refix.stderr);
    assert.match(refix.stdout, /FIXCACHE: 4 cache files, 1 deny\(s\) added, 0 still open/);
    assert.equal(JSON.parse(readFileSync(c.status, 'utf8')).verdict, 'OK');
  } finally {
    spawnSync('cmd', ['/c', 'rmdir', link]);
    unlock(c.root); rmSync(c.root, { recursive: true, force: true });
  }
});

test('adr8hk-B9: fail closed when LocalLow\\Intel itself is a dangling junction, or a folder under it cannot be listed', { skip }, () => {
  const c = cacheSetup();
  const intel = join(c.root, 'AppData', 'LocalLow', 'Intel');
  const target = join(c.root, 'gone-target');
  const hidden = join(intel, 'locked');
  try {
    // A folder the owner run cannot list: a Problem, never skipped.
    // (Skipped where the runner lists any folder anyway, e.g. SeBackupPrivilege; see listBypass.)
    mkdirSync(hidden); writeFileSync(join(hidden, 'x'), 'x'); spawnSync('icacls', [hidden, '/deny', `*${ME}:(RD)`]);
    if (!listBypass(hidden)) {
      const l = run(['-Config', c.config, '-TestRoot', c.root, '-FixCache', '-Verify', '-StatusFile', c.status]);
      assert.equal(l.status, 1, l.stdout + l.stderr);
      assert.match(l.stdout, /FAIL Intel cache could not list: .*locked/);
      assert.equal(JSON.parse(readFileSync(c.status, 'utf8')).verdict, 'DRIFT');
    }
    spawnSync('icacls', [hidden, '/remove:d', `*${ME}`]);

    // Intel replaced by a junction whose target is gone: reported, not read as "no cache".
    unlock(intel); rmSync(intel, { recursive: true, force: true });
    mkdirSync(target);
    assert.equal(spawnSync('cmd', ['/c', 'mklink', '/J', intel, target]).status, 0, 'mklink /J');
    rmSync(target, { recursive: true, force: true });
    const v = run(['-Config', c.config, '-TestRoot', c.root, '-Verify', '-StatusFile', c.status]);
    assert.equal(v.status, 1, v.stdout + v.stderr);
    assert.match(v.stdout, /FAIL Intel cache reparse point: .*Intel/);
    assert.equal(JSON.parse(readFileSync(c.status, 'utf8')).verdict, 'DRIFT');
    assert.match(verdict(c.status), /^BLOCKED owner check verdict DRIFT/);
  } finally {
    spawnSync('cmd', ['/c', 'rmdir', intel]);
    unlock(c.root); rmSync(c.root, { recursive: true, force: true });
  }
});

test('adr8hk-B5: run-worker.ps1 stops before any key or Claude run when the gate blocks, and logs GATE_BLOCKED', { skip }, () => {
  const t = tree();
  try {
    const base = join(t.root, 'base'); const app = join(base, 'app'); mkdirSync(app, { recursive: true });
    copyFileSync(join(dir, 'run-worker.ps1'), join(app, 'run-worker.ps1')); copyFileSync(gate, join(app, 'worker-gate.ps1'));
    const la = join(t.root, 'la'); mkdirSync(la);
    const go = (statusPath) => {
      writeFileSync(join(base, 'config.json'), JSON.stringify({ claudePath: 'x', driftStatus: statusPath }));
      return spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(app, 'run-worker.ps1')], { encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: la } });
    };
    const log = () => (existsSync(join(la, 'muse-ops-worker', 'worker.log')) ? readFileSync(join(la, 'muse-ops-worker', 'worker.log'), 'utf8') : '');
    const r = go(t.st({ verdict: 'DRIFT', checkedAt: iso(-1), cacheFiles: [], guards: [] }));
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(log(), /"event":"GATE_BLOCKED"/); assert.match(log(), /verdict DRIFT/);assert.doesNotMatch(log(), /RUNNER_ERROR/, 'nothing after the gate ran');
    // A passing gate goes on to the key step (which fails here: no keys in the temp profile), proving the gate is the only stop.
    const r2 = go(t.st({ verdict: 'OK', checkedAt: iso(-1), cacheFiles: [t.denied], guards: [listBypass(t.deniedDir) ? t.gone : t.deniedDir] }));
    assert.equal(r2.status, 1); assert.match(log(), /RUNNER_ERROR/);
  } finally { done(t.root); }
});

test('adr8hk-B6: the owner daily check refreshes the gate status; the installer wires the gate (copy, status folder ACL, config, first status)', { skip }, () => {
  const lib = join(dir, 'drift-task.ps1');
  const r = spawnSync('powershell', ['-NoProfile', '-Command', `. '${lib}'; (New-DriftTaskDefinition 'C:\\x\\d' 'PC1' 'C:\\x\\l.json' 'PC\\o' 'C:\\ProgramData\\MuseOps\\PC1-status\\drift-status.json').Actions[0].Arguments; '---'; (New-DriftTaskDefinition 'C:\\x\\d' 'PC1' 'C:\\x\\l.json' 'PC\\o').Actions[0].Arguments`], { encoding: 'utf8' });
  const [withStatus, without] = r.stdout.split('---');
  assert.match(withStatus, /-Verify -Config "C:\\x\\l\.json" -FixCache -StatusFile "C:\\ProgramData\\MuseOps\\PC1-status\\drift-status\.json"/, r.stdout + r.stderr);
  assert.doesNotMatch(without, /-StatusFile|-FixCache/);
  const trig = spawnSync('powershell', ['-NoProfile', '-Command', `. '${lib}'; $d = New-DriftTaskDefinition 'C:\\x\\d' 'PC1' 'C:\\x\\l.json' $env:USERNAME 'C:\\s.json'; $d.Triggers[0].Repetition.Interval; '[' + $d.Triggers[0].Repetition.Duration + ']'; $d.Principal.RunLevel; $d.Principal.LogonType`], { encoding: 'utf8' }).stdout.split(/\r?\n/).map((s) => s.trim());
  assert.equal(trig[0], 'PT1H', 'hourly owner check (owner 12-08)'); assert.equal(trig[1], '[]', 'repeats indefinitely');
  assert.equal(trig[2], 'Limited', 'no elevation'); assert.equal(trig[3], 'Interactive', 'no stored password, no SYSTEM, and never S4U as the owner');
  const wi = readFileSync(join(dir, 'worker-identity.ps1'), 'utf8');
  assert.match(wi, /Copy-Item -Force \(Join-Path \$PSScriptRoot 'run-worker\.ps1'\), \(Join-Path \$PSScriptRoot 'worker-gate\.ps1'\) \$app/);
  assert.match(wi, /icacls \$statusDir \/inheritance:r \/grant:r '\*S-1-5-32-544:\(OI\)\(CI\)F' '\*S-1-5-18:\(OI\)\(CI\)F' "\*\$\{gateOwner\}:\(OI\)\(CI\)M" "\*\$\{sid\}:\(OI\)\(CI\)RX"/);
  assert.match(wi, /\$cfgOut\.driftStatus = \$statusFile/);
  assert.match(wi, /if \(\$gateNeeded\) \{ \$vArgs \+= @\('-StatusFile', \$statusFile\) \}/);
  assert.match(wi, /the worker start gate needs the owner's remediation list/);
});
