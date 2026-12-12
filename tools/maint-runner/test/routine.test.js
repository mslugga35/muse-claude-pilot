// Approval classes (owner correction 12-12): ROUTINE runs with NO owner signature when two independent identities sign and
// the job is entirely inside the owner-signed standing policy; anything outside it is PRIVILEGED. N identities, not PC1/PC2.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cycle } from '../host.js';
import { sha256 } from '../canon.js';
import { routineCheck, standingPolicyProblems } from '../policy.js';
import { canSign, keyring, fakeRepo, routineStatement, standingPolicy, signedStanding, request, harness, tmpDir, SCRIPTS, count } from '../testkit/helpers.js';

const skip = canSign ? false : 'needs Windows OpenSSH ssh-keygen + PowerShell 5.1';
let kr;
before(() => { if (!skip) kr = keyring(); });
after(() => { if (!skip) kr.cleanup(); });

const base = () => ({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
function routineSetup({ scripts = base(), stOver = {}, spOver = {}, standingSigner = 'owner', adminHashes } = {}) {
  const repo = fakeRepo(scripts);
  const m = tmpDir('machine');
  const sp = standingPolicy(spOver, { logsDir: m, adminHashes: adminHashes || ['a'.repeat(64)] });
  const h = harness(kr, repo, { standing: signedStanding(kr, sp, standingSigner) });
  const st = routineStatement(repo.files(), { args: [m], touches: [path.join(m, 'app')], ...stOver });
  return { repo, h, m, st, sp };
}
const routineReq = (st, id, author = 'reviewer-pc2', reviews = ['reviewer-pc1']) => request(kr, st, { id, ownerKey: null, author, reviews });

test('ROUTINE: a job inside the standing policy runs with two identity keys and NO owner signature', { skip }, async () => {
  const { h, m, st } = routineSetup();
  h.drop(routineReq(st, 'req-rt-0001')); await cycle(h.deps);
  const o = h.outbox('req-rt-0001');
  assert.equal(o.state, 'succeeded', JSON.stringify(o)); assert.equal(o.class, 'routine');
  assert.equal(count(m, 'entry'), 1);
  h.cleanup();
});

test('ROUTINE: the same identity twice (same key, or two keys of one identity/host) is refused', { skip }, async () => {
  const { h, st } = routineSetup();
  h.drop(routineReq(st, 'req-rt-0002', 'reviewer-pc2', ['reviewer-pc2'])); await cycle(h.deps);
  assert.equal(h.outbox('req-rt-0002').code, 'INSUFFICIENT_APPROVALS');
  h.drop(routineReq(st, 'req-rt-0003', 'reviewer-pc2', ['reviewer-pc2b'])); await cycle(h.deps);
  assert.equal(h.outbox('req-rt-0003').code, 'INSUFFICIENT_APPROVALS'); assert.match(h.outbox('req-rt-0003').reason, /another identity on another host/);
  h.cleanup();
});

test('ROUTINE with N identities: any two distinct identities approve (3 identities, 3 pairs)', { skip }, async () => {
  const { h, st } = routineSetup();
  const pairs = [['reviewer-pc1', 'reviewer-codex'], ['reviewer-codex', 'reviewer-pc2'], ['reviewer-pc2', 'reviewer-pc1']];
  for (const [i, [a, r]] of pairs.entries()) {
    h.drop(routineReq({ ...st }, `req-rt-n00${i}`, a, [r])); await cycle(h.deps);
    assert.equal(h.outbox(`req-rt-n00${i}`).state, 'succeeded', `${a} + ${r}`);
  }
  h.cleanup();
});

test('ROUTINE-signed jobs touching security config, an ACL or a credential are refused as PRIVILEGED', { skip }, async () => {
  const cases = [
    { stOver: { touches: ['C:\\Users\\me\\.claude\\settings.json'] } },
    { stOver: { args: ['C:\\Users\\me\\.claude\\permissions-approved.json'] } },
    { scripts: { ...base(), 'jobs/entry.js': `${SCRIPTS.entry}require('child_process').execSync('icacls C:\\\\x /grant Users:F');` } },
    { scripts: { ...base(), 'jobs/entry.js': `${SCRIPTS.entry}console.log(process.env.API_KEY);` } },
    { stOver: { secrets: ['DEMO_TOKEN'] } },
    { stOver: { run_as: 'system' } },
    { stOver: { operation: 'not-in-policy' } },
    { stOver: { touches: ['C:\\Windows\\System32\\drivers'] } },
  ];
  for (const [i, c] of cases.entries()) {
    const { h, st } = routineSetup(c);
    h.drop(routineReq(st, `req-rt-p00${i}`)); await cycle(h.deps);
    assert.equal(h.outbox(`req-rt-p00${i}`).code, 'PRIVILEGED_REQUIRES_OWNER', `case ${i}: ${JSON.stringify(h.outbox(`req-rt-p00${i}`))}`);
    h.cleanup();
  }
});

test('ADMIN maintenance inside the policy: a pinned admin op runs with 2 identities and no owner; an unlisted one is refused', { skip }, async () => {
  const admin = `${SCRIPTS.entry}// Restart-ScheduledTask MuseOps-PC2Worker (admin op, pinned by hash)`;
  const scripts = { ...base(), 'jobs/entry.js': admin };
  const pinned = [admin, SCRIPTS.verify, SCRIPTS.rollback].map((t) => sha256(Buffer.from(t)));
  const ok = routineSetup({ scripts, adminHashes: pinned });
  const st = { ...ok.st, operation: 'restart-worker', run_as: 'system', args: [], touches: ['C:\\ProgramData\\MuseOps\\PC2\\worker'] };
  // the admin step runs (in this test) with the test's process executor; the decision is the point
  ok.h.drop(routineReq(st, 'req-ad-0001')); await cycle(ok.h.deps);
  assert.notEqual(ok.h.outbox('req-ad-0001').code, 'PRIVILEGED_REQUIRES_OWNER', JSON.stringify(ok.h.outbox('req-ad-0001')));
  assert.equal(ok.h.outbox('req-ad-0001').class, 'routine');
  ok.h.cleanup();
  const unpinned = routineSetup({ scripts, adminHashes: ['b'.repeat(64)] });
  unpinned.h.drop(routineReq({ ...unpinned.st, operation: 'restart-worker', run_as: 'system', args: [], touches: ['C:\\ProgramData\\MuseOps\\PC2\\worker'] }, 'req-ad-0002')); await cycle(unpinned.h.deps);
  assert.equal(unpinned.h.outbox('req-ad-0002').code, 'PRIVILEGED_REQUIRES_OWNER');
  assert.match(unpinned.h.outbox('req-ad-0002').reason, /not one the policy pins/);
  const args = routineSetup({ scripts, adminHashes: pinned });
  args.h.drop(routineReq({ ...args.st, operation: 'restart-worker', run_as: 'system', args: ['-Force'], touches: ['C:\\ProgramData\\MuseOps\\PC2\\worker'] }, 'req-ad-0003')); await cycle(args.h.deps);
  assert.match(args.h.outbox('req-ad-0003').reason, /args are not one of the vectors/);
  unpinned.h.cleanup(); args.h.cleanup();
});

test('no valid standing policy (missing, or not signed by the owner) = every job needs the owner', { skip }, async () => {
  const { h, st } = routineSetup({ standingSigner: 'reviewer-pc1' });
  h.drop(routineReq(st, 'req-rt-sp01')); await cycle(h.deps);
  assert.equal(h.outbox('req-rt-sp01').code, 'PRIVILEGED_REQUIRES_OWNER');
  h.deps.standing = null;
  h.drop(routineReq({ ...st }, 'req-rt-sp02')); await cycle(h.deps);
  assert.equal(h.outbox('req-rt-sp02').code, 'PRIVILEGED_REQUIRES_OWNER');
  h.cleanup();
});

test('standing policy rules: run_as system needs pinned hashes; policy paths may not name privileged locations; any host names', () => {
  const sp = standingPolicy();
  assert.deepEqual(standingPolicyProblems(sp), []);
  assert.deepEqual(standingPolicyProblems({ ...sp, pcs: ['PC3'], reviewers: { ...sp.reviewers, 'reviewer-pc3': { identity: 'pc3', host: 'PC3' } } }), [], 'adding a host is a policy change, nothing hardcoded');
  assert.match(standingPolicyProblems({ ...sp, operations: { x1x: { paths: ['C:\\a'], max_timeout_min: 5, run_as: 'system' } } }).join(), /needs script_hashes/);
  assert.match(standingPolicyProblems({ ...sp, operations: { x1x: { paths: ['C:\\Users\\me\\.claude'], max_timeout_min: 5 } } }).join(), /privileged location/);
  const st = routineStatement({ 'jobs/entry.js': 'a'.repeat(64), 'jobs/verify.js': 'b'.repeat(64), 'jobs/rollback.js': 'c'.repeat(64) });
  assert.equal(routineCheck({ ...st, touches: ['C:\\MuseOpsTest\\logs\\..\\..\\Windows'] }, sp, { machine: 'PC2', now: Date.parse('2026-12-12T12:00:00Z') }).ok, false);
});
