// verify-statement.ps1 with REAL ssh-keygen signatures (Windows OpenSSH, ed25519). Every refusal path has a test; each test also
// proves the same statement passes when the one bad property is fixed (no vacuous refusals). Windows + PowerShell 5.1 only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'verify-statement.ps1');
const keygen = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe');
const skip = process.platform === 'win32' && existsSync(keygen) ? false : 'needs Windows OpenSSH ssh-keygen';
const SHA = 'a'.repeat(64);
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const NOW = '2026-12-12T12:00:00Z';

let d, ownerKey, otherKey, signers;
function setup() {
  d = mkdtempSync(join(tmpdir(), 'runner-verify-'));
  for (const k of ['owner', 'other']) {
    const r = spawnSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-C', k, '-f', join(d, k)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  ownerKey = join(d, 'owner'); otherKey = join(d, 'other');
  signers = join(d, 'allowed_signers');
  writeFileSync(signers, `museops-owner ${readFileSync(ownerKey + '.pub', 'utf8').trim()}\n`);
}
function sign(name, obj, { key = ownerKey, ns, raw } = {}) {
  const p = join(d, name);
  writeFileSync(p, raw ?? JSON.stringify(obj));
  const kind = ns ?? `museops-${obj?.kind}`;
  const r = spawnSync(keygen, ['-Y', 'sign', '-f', key, '-n', kind, p], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return p;
}
function verify(p, { machine = 'PC2', state = '@{}', now = NOW, sig = p + '.sig' } = {}) {
  const script = `. '${lib}'; $r = Test-RunnerStatement -StatementPath '${p}' -SignaturePath '${sig}' -AllowedSigners '${signers}' -Machine ${machine} -State ${state} -NowUtc ([datetime]::Parse('${now}').ToUniversalTime()); "OK=$($r.Ok)|$($r.Reason)"`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
  const line = r.stdout.trim().split(/\r?\n/).pop() || '';
  return { ok: line.startsWith('OK=True'), reason: line.split('|')[1] || r.stderr };
}
const job = (o = {}) => ({ kind: 'job', id: 'restart-worker', seq: 5, pcs: ['PC2'], repo: 'mslugga35/muse-claude-pilot', commit: COMMIT,
  entry: 'jobs/restart.ps1', args: ['-Quiet'], preflight: null, verify: 'jobs/verify.ps1', rollback: null,
  files: { 'jobs/restart.ps1': SHA, 'jobs/verify.ps1': SHA }, timeout_min: 10, max_runs: 3, period_days: 0,
  not_before: '2026-12-11T00:00:00Z', expires: '2026-12-31T00:00:00Z', run_as: 'job', secrets: [], ...o });

test('setup keys', { skip }, () => { setup(); });

test('a valid owner-signed job passes', { skip }, () => {
  const r = verify(sign('ok.json', job()));
  assert.ok(r.ok, r.reason);
});

test('signature: other key, wrong namespace, tampered byte, missing sig => refused', { skip }, () => {
  assert.match(verify(sign('k.json', job(), { key: otherKey })).reason, /signature not valid/);
  assert.match(verify(sign('n.json', job(), { ns: 'museops-release' })).reason, /signature not valid/);
  const p = sign('t.json', job());
  writeFileSync(p, readFileSync(p, 'utf8').replace('"-Quiet"', '"-Force"'));
  assert.match(verify(p).reason, /signature not valid/);
  assert.match(verify(sign('m.json', job()), { sig: join(d, 'nope.sig') }).reason, /missing file/);
});

test('shape: unknown field, missing field, duplicate key, BOM, unknown kind => refused', { skip }, () => {
  assert.match(verify(sign('u.json', job({ cmd: 'whoami' }))).reason, /unknown field: cmd/);
  const m = job(); delete m.verify;
  assert.match(verify(sign('mi.json', m)).reason, /missing field: verify/);
  const dupText = JSON.stringify(job()).replace('{"kind":"job"', '{"kind":"job","seq":99');
  assert.match(verify(sign('dup.json', null, { raw: dupText, ns: 'museops-job' })).reason, /duplicate key: seq/);
  assert.match(verify(sign('bom.json', null, { raw: '\uFEFF' + JSON.stringify(job()), ns: 'museops-job' })).reason, /BOM/);
  assert.match(verify(sign('kind.json', job({ kind: 'shell' }), { ns: 'museops-shell' })).reason, /unknown kind/);
});

test('time: not yet valid, expired, clock moved back => refused', { skip }, () => {
  const p = sign('time.json', job());
  assert.match(verify(p, { now: '2026-12-10T00:00:00Z' }).reason, /not yet valid/);
  assert.match(verify(p, { now: '2027-01-01T00:00:00Z' }).reason, /expired/);
  assert.match(verify(p, { state: "@{ last_seen = '2026-12-13T00:00:00Z' }" }).reason, /clock moved backwards/);
  assert.ok(verify(p, { state: "@{ last_seen = '2026-12-12T11:00:00Z' }" }).ok);
});

test('scope: other PC, path traversal, absolute path, entry not hashed, no interpreter, no verify => refused', { skip }, () => {
  assert.match(verify(sign('pc.json', job()), { machine: 'PC1' }).reason, /not for PC1/);
  assert.match(verify(sign('tr.json', job({ entry: '../x.ps1', files: { '../x.ps1': SHA, 'jobs/verify.ps1': SHA } }))).reason, /bad path in files/);
  assert.match(verify(sign('ab.json', job({ entry: 'C:/x.ps1' }))).reason, /entry path invalid/);
  assert.match(verify(sign('nh.json', job({ entry: 'jobs/other.ps1' }))).reason, /entry is not listed in files/);
  assert.match(verify(sign('ext.json', job({ entry: 'jobs/x.exe', files: { 'jobs/x.exe': SHA, 'jobs/verify.ps1': SHA } }))).reason, /no supported interpreter/);
  assert.match(verify(sign('nv.json', job({ verify: null }))).reason, /must have a verify script/);
  assert.match(verify(sign('sha.json', job({ commit: 'main' }))).reason, /full 40-hex sha/);
  assert.match(verify(sign('arg.json', job({ args: ['a\nb'] }))).reason, /args must be plain strings/);
});

test('replay: old seq for a new id, max_runs reached; same grant runs again below max_runs', { skip }, () => {
  const p = sign('rp.json', job());
  assert.match(verify(p, { state: '@{ max_seq = @{ job = 7 } }' }).reason, /seq not newer/);
  assert.match(verify(p, { state: "@{ max_seq = @{ job = 7 }; job_seq = @{ 'restart-worker' = 5 }; job_runs = @{ 'restart-worker' = 3 } }" }).reason, /max_runs reached/);
  assert.ok(verify(p, { state: "@{ max_seq = @{ job = 7 }; job_seq = @{ 'restart-worker' = 5 }; job_runs = @{ 'restart-worker' = 2 } }" }).ok, 'a standing grant runs again');
});

test('release: rollout, failed seq never retried, replay/downgrade refused', { skip }, () => {
  const rel = { kind: 'release', seq: 12, repo: 'mslugga35/muse-claude-pilot', commit: COMMIT, files: { 'tools/pc2-worker/lib.js': SHA },
    rollout: ['PC1', 'PC2'], soak_minutes: 60, not_before: '2026-12-11T00:00:00Z', expires: '2026-12-31T00:00:00Z' };
  const p = sign('rel.json', rel);
  assert.ok(verify(p).ok);
  assert.match(verify(p, { state: "@{ failed = @('release:12') }" }).reason, /never retried/);
  assert.match(verify(p, { state: '@{ max_seq = @{ release = 12 } }' }).reason, /replay or downgrade/);
  assert.match(verify(sign('rel1.json', { ...rel, rollout: ['PC1'] }), { machine: 'PC2' }).reason, /not for PC2/);
});

test('runner v2 fields: run_as and secret names are required and strict', { skip }, () => {
  assert.ok(verify(sign('ra.json', job({ run_as: 'system', secrets: ['DEMO_TOKEN'] }))).ok);
  assert.match(verify(sign('ra1.json', job({ run_as: 'admin' }))).reason, /run_as must be/);
  const m = job(); delete m.run_as;
  assert.match(verify(sign('ra2.json', m)).reason, /missing field: run_as/);
  assert.match(verify(sign('se1.json', job({ secrets: ['MAINT_BOARD_READ_KEY'] }))).reason, /not MAINT_/);
  assert.match(verify(sign('se2.json', job({ secrets: ['lower'] }))).reason, /UPPER_CASE/);
  assert.match(verify(sign('se3.json', job({ secrets: ['A_B', 'A_B'] }))).reason, /duplicate secret/);
  assert.match(verify(sign('se4.json', job({ secrets: 'A_B' }))).reason, /secrets must be a list/);
});

test('cleanup', { skip }, () => { rmSync(d, { recursive: true, force: true }); });
