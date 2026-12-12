// Approval gate v2 with REAL keys and signatures: independence comes from pinned keys, never from labels or file locations.
// Finding H1 (one agent supplies both approvals) and H2 (owner by tap) from PC1's review hz2hbf.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { verifyRequest, parseRequest } from '../approvals.js';
import { Journal } from '../journal.js';
import { sshVerify, verifyOwnerStatement } from '../trust.js';
import { canSign, keyring, fakeRepo, statement, request, policy, tmpDir, NOW, SCRIPTS } from '../testkit/helpers.js';

const skip = canSign ? false : 'needs Windows OpenSSH ssh-keygen';
let kr; let repo; let dir;
before(() => { if (skip) return; kr = keyring(); repo = fakeRepo({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback }); dir = tmpDir('appr'); });
after(() => { if (skip) return; kr.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); });

let n = 0;
async function decide(req, { pol = policy(), ssh = sshVerify, owner = verifyOwnerStatement, id } = {}) {
  n += 1;
  const j = new Journal(path.join(dir, `j${n}`), { now: () => new Date(NOW) });
  return verifyRequest({ bytes: Buffer.from(JSON.stringify(req)), requestId: id ?? req.request_id, policy: pol, journal: j, now: new Date(NOW), scratch: path.join(dir, `s${n}`), allowedSigners: kr.allowedSigners, ssh, owner });
}
const st = (o = {}) => statement(repo.files(), o);

test('a request signed by the owner, a verified author and one independent reviewer passes', { skip }, async () => {
  const r = await decide(request(kr, st()));
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.author, 'reviewer-pc2'); assert.deepEqual(r.reviewers, ['reviewer-pc1']);
});

test('H1: the author cannot review its own request, and one principal counts once', { skip }, async () => {
  const self = await decide(request(kr, st(), { reviews: ['reviewer-pc2'] }));
  assert.equal(self.code, 'INSUFFICIENT_APPROVALS'); assert.match(self.reason, /author cannot review/);
  const twice = await decide(request(kr, st(), { reviews: ['reviewer-pc1', 'reviewer-pc1'] }), { pol: policy({ reviewers_required: 2 }) });
  assert.equal(twice.code, 'INSUFFICIENT_APPROVALS'); assert.match(twice.reason, /counted once/);
  const two = await decide(request(kr, st(), { reviews: ['reviewer-pc1', 'reviewer-codex'] }), { pol: policy({ reviewers_required: 2 }) });
  assert.equal(two.ok, true, two.reason);
});

test('H1: a review is only a signature by the pinned key of that principal (an agent cannot pick an identity)', { skip }, async () => {
  // the rogue key (not pinned) signs as reviewer-pc1
  const forged = await decide(request(kr, st(), { reviews: [{ principal: 'reviewer-pc1', signature: kr.sign('rogue', 'museops-review', Buffer.from(JSON.stringify(st()))) }] }));
  assert.equal(forged.code, 'INSUFFICIENT_APPROVALS');
  // PC2's own key signs a review claiming to be PC1
  const borrowed = await decide(request(kr, st(), { reviews: [{ principal: 'reviewer-pc1', signature: kr.sign('reviewer-pc2', 'museops-review', Buffer.from(JSON.stringify(st()))) }] }));
  assert.equal(borrowed.code, 'INSUFFICIENT_APPROVALS');
  // a review over other bytes
  const other = await decide(request(kr, st(), { reviews: [{ principal: 'reviewer-pc1', signature: kr.sign('reviewer-pc1', 'museops-review', Buffer.from('{"other":1}')) }] }));
  assert.equal(other.code, 'INSUFFICIENT_APPROVALS');
  // the author's signature used as a review (wrong namespace)
  const ns = await decide(request(kr, st(), { reviews: [{ principal: 'reviewer-pc1', signature: kr.sign('reviewer-pc1', 'museops-author', Buffer.from(JSON.stringify(st()))) }] }));
  assert.equal(ns.code, 'INSUFFICIENT_APPROVALS');
  // the owner principal is not a reviewer
  const ownerReview = await decide(request(kr, st(), { reviews: [{ principal: 'museops-owner', signature: kr.sign('owner', 'museops-review', Buffer.from(JSON.stringify(st()))) }] }));
  assert.equal(ownerReview.code, 'INSUFFICIENT_APPROVALS'); assert.match(ownerReview.reason, /not a reviewer principal/);
});

test('H1: the author is a verified signer, never a claimed name', { skip }, async () => {
  const unsigned = await decide(request(kr, st(), { mutate: (r) => { r.author.signature = kr.sign('rogue', 'museops-author', Buffer.from(r.statement, 'base64')); } }));
  assert.equal(unsigned.code, 'AUTHOR_NOT_VERIFIED');
  const ownerAuthor = await decide(request(kr, st(), { author: 'museops-owner' }));
  assert.equal(ownerAuthor.code, 'AUTHOR_NOT_VERIFIED');
  const reviewNs = await decide(request(kr, st(), { mutate: (r) => { r.author.signature = kr.sign('reviewer-pc2', 'museops-review', Buffer.from(r.statement, 'base64')); } }));
  assert.equal(reviewNs.code, 'AUTHOR_NOT_VERIFIED');
});

test('H1: labels, verdict files or any extra field are not approvals (strict request shape)', { skip }, async () => {
  const withLabel = await decide(request(kr, st(), { mutate: (r) => { r.approved_by = ['Muse', 'Codex']; } }));
  assert.equal(withLabel.code, 'BAD_REQUEST');
  const noReviews = await decide(request(kr, st(), { reviews: [] }), { pol: policy({ reviewers_required: 0 }) });
  assert.equal(noReviews.code, 'INSUFFICIENT_APPROVALS', 'the floor of one independent review is in code');
  assert.equal(parseRequest(Buffer.from('{"schema":"museops.request/2","schema":"x"}')).code, 'BAD_REQUEST', 'duplicate keys refused');
  const wrongId = await decide(request(kr, st()), { id: 'req-999999' });
  assert.equal(wrongId.code, 'BAD_REQUEST');
});

test('H2: the owner is a signature by the pinned owner key; a reviewer key, a rogue key or a tampered byte is not', { skip }, async () => {
  const byReviewer = await decide(request(kr, st(), { ownerKey: 'reviewer-pc1' }));
  assert.equal(byReviewer.code, 'BAD_SIGNATURE');
  const byRogue = await decide(request(kr, st(), { ownerKey: 'rogue' }));
  assert.equal(byRogue.code, 'BAD_SIGNATURE');
  // owner signed the original, every other signature covers the tampered bytes
  const good = Buffer.from(JSON.stringify(st()));
  const bad = Buffer.from(JSON.stringify(st({ args: ['--force'] })));
  const tampered = await decide(request(kr, st(), { bytes: bad, mutate: (r) => { r.owner_signature = kr.sign('owner', 'museops-job', good); } }));
  assert.equal(tampered.code, 'BAD_SIGNATURE');
});

test('statement rules from PC1\'s verifier come back typed: expired, not yet valid, other PC', { skip }, async () => {
  assert.equal((await decide(request(kr, st({ expires: '2026-12-12T00:00:00Z' })))).code, 'EXPIRED');
  const nyv = await decide(request(kr, st({ not_before: '2026-12-20T00:00:00Z' })));
  assert.equal(nyv.code, 'NOT_YET_VALID'); assert.equal(nyv.retryable, true); assert.equal(nyv.next_at, '2026-12-20T00:00:00Z');
  assert.equal((await decide(request(kr, st({ pcs: ['PC1'] })))).code, 'NOT_FOR_THIS_PC');
});

test('local refusals: employer, unlisted repo, undeclared or reserved secret', { skip }, async () => {
  assert.equal((await decide(request(kr, st({ args: ['C:\\Users\\x\\SharePoint'] })))).code, 'EMPLOYER_ISOLATED');
  assert.equal((await decide(request(kr, st({ repo: 'mslugga35/other' })))).code, 'REPO_NOT_ALLOWED');
  assert.equal((await decide(request(kr, st({ secrets: ['NOT_DECLARED'] })))).code, 'SECRET_NOT_DECLARED');
  assert.equal((await decide(request(kr, st({ secrets: ['NODE_OPTIONS'] })), { pol: policy({ secrets: { NODE_OPTIONS: {} } }) })).code, 'SECRET_NOT_DECLARED', 'C19: a loader variable is never a secret name');
  assert.equal((await decide(request(kr, st({ id: 'Rotate-Logs' })))).code, 'BAD_STATEMENT', 'C21: one canonical lowercase id');
});

test('a verifier that cannot run is RETRYABLE, never a pass', { skip }, async () => {
  const missing = (a) => sshVerify({ ...a, keygen: 'C:\\nope\\ssh-keygen.exe' });
  const r = await decide(request(kr, st()), { ssh: missing });
  assert.equal(r.code, 'VERIFIER_UNAVAILABLE'); assert.equal(r.retryable, true);
  const r2 = await decide(request(kr, st()), { owner: (a) => verifyOwnerStatement({ ...a, powershell: 'C:\\nope\\powershell.exe' }) });
  assert.equal(r2.code, 'VERIFIER_UNAVAILABLE');
});
