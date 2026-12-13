// N8 (owner ruling 12-12): a PRIVILEGED owner-signed job MAY change the Claude configuration, but after EVERY job the
// runner runs the drift check and requires the bypass mode; if either fails the job is rolled back and the owner alerted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cycle } from '../host.js';
import { sha256 } from '../canon.js';
import { makePostCheck, postCheckProblems } from '../postcheck.js';
import { canSign, keyring, fakeRepo, statement, request, harness, tmpDir, SCRIPTS, count } from '../testkit/helpers.js';

const skip = canSign ? false : 'needs Windows OpenSSH ssh-keygen + PowerShell 5.1';
const MODE = ['bypass', 'Permissions'].join('');
let kr;
before(() => { if (!skip) kr = keyring(); });
after(() => { if (!skip) kr.cleanup(); });

/** A fake profile: one settings file (bypass mode) and a stand-in drift checker that exits with `code`. */
function fakeProfile(code = 0) {
  const d = tmpDir('prof');
  const cfg = path.join(d, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ permissions: { defaultMode: MODE } }));
  const drift = path.join(d, 'drift.mjs');
  fs.writeFileSync(drift, `process.exit(${code});\n`);
  return { d, cfg, pc: { drift_script: drift, drift_sha256: sha256(fs.readFileSync(drift)), settings_files: [cfg], protected_files: [path.join(d, 'pin.json')], profile: d } };
}

test('makePostCheck: passes on drift exit 0/1 + bypass mode; fails on drift exit 2, a changed mode, a swapped checker, bad config', () => {
  for (const code of [0, 1]) assert.deepEqual(makePostCheck(fakeProfile(code).pc)(), { ok: true }, `exit ${code}`);
  assert.match(makePostCheck(fakeProfile(2).pc)().reason, /drift check failed \(exit 2\)/);
  const p = fakeProfile(0);
  fs.writeFileSync(p.cfg, JSON.stringify({ permissions: { defaultMode: 'default' } }));
  assert.match(makePostCheck(p.pc)().reason, /no longer the bypass mode/);
  const q = fakeProfile(0);
  fs.writeFileSync(q.pc.drift_script, 'process.exit(0); // changed\n');
  assert.match(makePostCheck(q.pc)().reason, /does not match its pinned sha256/);
  assert.ok(postCheckProblems(undefined).length, 'post_check is required');
  assert.match(postCheckProblems({ ...p.pc, drift_script: 'relative.mjs' }).join(), /drift_script/);
});

test('a missing checker holds NEW jobs (quarantine) but never blocks recovery; jobs resume once the check passes', { skip }, async () => {
  const repo = fakeRepo({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
  const h = harness(kr, repo); const m = tmpDir('m');
  delete h.deps.postCheck;
  h.drop(request(kr, statement(repo.files(), { args: [m] }), { id: 'req-pc-q001' }));
  const s = await cycle(h.deps);
  assert.equal(s.quarantined, true); assert.equal(count(m, 'entry'), 0, 'no new job while the checker is missing');
  assert.ok(fs.existsSync(path.join(h.dirs.outbox, 'quarantine.alert.json')), 'the owner is alerted');
  h.deps.postCheck = () => ({ ok: true });
  await cycle(h.deps);
  assert.equal(h.outbox('req-pc-q001').state, 'succeeded', 'released when the check passes again');
  h.cleanup();
});

test('N8: the post-check runs on every terminal path (preflight failure, lost rollback) and a failure quarantines', { skip }, async () => {
  const repo = fakeRepo({ 'jobs/pre.js': 'process.exit(3);', 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
  const h = harness(kr, repo); const m = tmpDir('m');
  h.postCheck.result = (run) => (run ? { ok: false, reason: 'drift check failed (exit 2)' } : { ok: true });
  h.drop(request(kr, statement(repo.files(), { args: [m], preflight: 'jobs/pre.js' }), { id: 'req-pc-pf01' }));
  await cycle(h.deps);
  const o = h.outbox('req-pc-pf01');
  assert.equal(o.state, 'failed'); assert.match(o.reason, /preflight failed .*post-check FAILS .*quarantined/);
  assert.ok(h.postCheck.calls.includes('req-pc-pf01-a1'), 'checked after the preflight failure');
  assert.ok(fs.existsSync(path.join(h.dirs.outbox, 'req-pc-pf01.alert.json')));
  h.cleanup();
});

test('a PRIVILEGED job that changes the bypass mode is rolled back automatically and the owner is alerted', { skip }, async () => {
  const prof = fakeProfile(0);
  // entry flips the settings file; rollback puts it back; verify only checks the job's own work
  const entry = `const fs=require('fs');const f=process.argv[2];const j=JSON.parse(fs.readFileSync(f,'utf8'));j.permissions.defaultMode='default';fs.writeFileSync(f,JSON.stringify(j));fs.appendFileSync(f+'.entry.count','x');`;
  const rollback = `const fs=require('fs');const f=process.argv[2];const j=JSON.parse(fs.readFileSync(f,'utf8'));j.permissions.defaultMode=['bypass','Permissions'].join('');fs.writeFileSync(f,JSON.stringify(j));`;
  const verify = 'process.exit(0);';
  const repo = fakeRepo({ 'jobs/entry.js': entry, 'jobs/verify.js': verify, 'jobs/rollback.js': rollback });
  const h = harness(kr, repo);
  h.deps.postCheck = makePostCheck(prof.pc);
  h.drop(request(kr, statement(repo.files(), { args: [prof.cfg] }), { id: 'req-pc-0001' }));
  await cycle(h.deps);
  const o = h.outbox('req-pc-0001');
  assert.equal(o.state, 'rolled-back', JSON.stringify(o)); assert.match(o.reason, /post-check failed/);
  assert.ok(fs.existsSync(path.join(h.dirs.outbox, 'req-pc-0001.alert.json')), 'the owner is alerted');
  assert.equal(JSON.parse(fs.readFileSync(prof.cfg, 'utf8')).permissions.defaultMode, MODE, 'bypass restored');
  h.cleanup();
});

test('a PRIVILEGED job may change other Claude config: it succeeds while the post-check passes', { skip }, async () => {
  const prof = fakeProfile(0);
  const entry = "const fs=require('fs');const f=process.argv[2];const j=JSON.parse(fs.readFileSync(f,'utf8'));j.model='other';fs.writeFileSync(f,JSON.stringify(j));";
  const repo = fakeRepo({ 'jobs/entry.js': entry, 'jobs/verify.js': 'process.exit(0);', 'jobs/rollback.js': 'process.exit(0);' });
  const h = harness(kr, repo);
  h.deps.postCheck = makePostCheck(prof.pc);
  h.drop(request(kr, statement(repo.files(), { args: [prof.cfg] }), { id: 'req-pc-0002' }));
  await cycle(h.deps);
  assert.equal(h.outbox('req-pc-0002').state, 'succeeded', JSON.stringify(h.outbox('req-pc-0002')));
  assert.equal(JSON.parse(fs.readFileSync(prof.cfg, 'utf8')).model, 'other');
  h.cleanup();
});

test('post-check still failing after the rollback: rolled back, owner alerted, new jobs quarantined', { skip }, async () => {
  const repo = fakeRepo({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
  const h = harness(kr, repo); const m = tmpDir('m');
  h.postCheck.result = (run) => (run ? { ok: false, reason: 'drift check failed (exit 2)' } : { ok: true });
  h.drop(request(kr, statement(repo.files(), { args: [m] }), { id: 'req-pc-0003' }));
  await cycle(h.deps);
  const o = h.outbox('req-pc-0003');
  assert.equal(o.state, 'rolled-back', JSON.stringify(o)); assert.match(o.reason, /post-check FAILS .*quarantined/);
  assert.ok(fs.existsSync(path.join(h.dirs.outbox, 'req-pc-0003.alert.json')));
  assert.equal(count(m, 'rollback'), 1);
  assert.equal(h.postCheck.calls.filter((c) => c !== 'gate').length, 2, 'once after verify, once after the rollback');
  h.postCheck.result = { ok: false, reason: 'still broken' };
  h.drop(request(kr, { ...statement(repo.files(), { args: [m] }), seq: 6 }, { id: 'req-pc-0004' }));
  assert.equal((await cycle(h.deps)).quarantined, true, 'no new job while the check fails');
  h.cleanup();
});

test('K3: a failing alert/outbox write never blocks the final state (written AFTER the journal; logged)', { skip }, async () => {
  const repo = fakeRepo({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
  const h = harness(kr, repo); const m = tmpDir('m');
  h.postCheck.result = (run) => (run ? { ok: false, reason: 'drift check failed (exit 2)' } : { ok: true });
  h.drop(request(kr, statement(repo.files(), { args: [m] }), { id: 'req-pc-k301' }));
  // the outbox becomes unwritable once the request is ingested
  const real = h.deps.dirs.outbox; const blocked = path.join(h.root, 'outbox-is-a-file'); fs.writeFileSync(blocked, 'x');
  h.deps.dirs = { ...h.deps.dirs, outbox: path.join(blocked, 'sub') };
  await cycle(h.deps);
  const runs = fs.readdirSync(path.join(h.dirs.secure, 'runs'));
  const run = JSON.parse(fs.readFileSync(path.join(h.dirs.secure, 'runs', runs[0], 'run.json'), 'utf8'));
  assert.equal(run.state, 'rolled-back'); assert.equal(run.close.done, true, 'the close completed although no alert could be written');
  assert.ok(h.audit().some((e) => e.event === 'outbox-write-failed'), 'the failed notification is logged');
  assert.ok(fs.readdirSync(path.join(h.dirs.secure, 'outbox-pending')).includes('req-pc-k301.alert.json'), 'B1: kept as pending in the journal');
  // B1: the next cycle (outbox writable again) delivers the pending notifications and clears them
  h.deps.dirs = { ...h.deps.dirs, outbox: real };
  await cycle(h.deps);
  assert.ok(fs.existsSync(path.join(real, 'req-pc-k301.alert.json')), 'the alert is delivered on retry');
  assert.equal(h.outbox('req-pc-k301').state, 'rolled-back');
  assert.deepEqual(fs.readdirSync(path.join(h.dirs.secure, 'outbox-pending')), [], 'nothing left pending');
  h.cleanup();
});

test('B1 negative: if neither the outbox nor the pending queue can be written, the close is NOT done; it completes next cycle', { skip }, async () => {
  const repo = fakeRepo({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
  const h = harness(kr, repo); const m = tmpDir('m');
  h.drop(request(kr, statement(repo.files(), { args: [m] }), { id: 'req-pc-b101' }));
  const real = h.deps.dirs.outbox; const blocked = path.join(h.root, 'outbox-is-a-file'); fs.writeFileSync(blocked, 'x');
  h.deps.dirs = { ...h.deps.dirs, outbox: path.join(blocked, 'sub') };
  fs.writeFileSync(path.join(h.dirs.secure, 'outbox-pending'), 'not a folder'); // the pending queue cannot be written either
  await cycle(h.deps);
  const runId = fs.readdirSync(path.join(h.dirs.secure, 'runs'))[0];
  const run1 = JSON.parse(fs.readFileSync(path.join(h.dirs.secure, 'runs', runId, 'run.json'), 'utf8'));
  assert.equal(run1.state, 'succeeded'); assert.notEqual(run1.close.done, true, 'no notification is durable: not done');
  assert.ok(h.audit().some((e) => e.event === 'outbox-write-failed' && e.kept_pending === false));
  fs.rmSync(path.join(h.dirs.secure, 'outbox-pending')); h.deps.dirs = { ...h.deps.dirs, outbox: real };
  await cycle(h.deps);
  const run2 = JSON.parse(fs.readFileSync(path.join(h.dirs.secure, 'runs', runId, 'run.json'), 'utf8'));
  assert.equal(run2.close.done, true); assert.equal(h.outbox('req-pc-b101').state, 'succeeded');
  h.cleanup();
});

test('B3: an IDLE host start still checks the employer DENY and alerts; new jobs are held while it fails', { skip }, async () => {
  const repo = fakeRepo({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
  const h = harness(kr, repo); const m = tmpDir('m');
  h.deps.employerCheck = () => ['employer root E: no inherited DENY for the job account'];
  await cycle(h.deps); // nothing queued
  assert.match(JSON.parse(fs.readFileSync(path.join(h.dirs.outbox, 'quarantine.alert.json'), 'utf8')).reason, /no inherited DENY/);
  assert.ok(h.audit().some((e) => e.event === 'employer-deny-missing'));
  h.drop(request(kr, statement(repo.files(), { args: [m] }), { id: 'req-pc-b301' }));
  assert.equal((await cycle(h.deps)).quarantined, true); assert.equal(count(m, 'entry'), 0);
  h.deps.employerCheck = () => [];
  await cycle(h.deps);
  assert.equal(h.outbox('req-pc-b301').state, 'succeeded');
  h.cleanup();
});
