// Approval classes (owner 12-12, simplified in round 4): ROUTINE = exactly an operation named in the owner-signed standing
// policy (each step pinned by its own sha256, interpreter and argument schema fixed by the policy), approved by two
// independent identities, no owner signature. Anything else (any ad-hoc job) is PRIVILEGED. N identities, no PC1/PC2.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cycle } from '../host.js';
import { routineCheck, standingPolicyProblems } from '../policy.js';
import { canSign, keyring, fakeRepo, routineStatement, standingPolicy, signedStanding, request, harness, tmpDir, SCRIPTS, count } from '../testkit/helpers.js';

const skip = canSign ? false : 'needs Windows OpenSSH ssh-keygen + PowerShell 5.1';
let kr;
before(() => { if (!skip) kr = keyring(); });
after(() => { if (!skip) kr.cleanup(); });

const base = () => ({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
/** The policy pins the job's folder as an EXACT literal argument (sp: a function of that folder, or a policy). */
function routineSetup({ scripts = base(), stOver = {}, sp: spIn = null, standingSigner = 'owner' } = {}) {
  const repo = fakeRepo(scripts);
  const m = tmpDir('machine');
  const sp = typeof spIn === 'function' ? spIn(m) : spIn || standingPolicy({}, { args: [m] });
  const h = harness(kr, repo, { standing: signedStanding(kr, sp, standingSigner) });
  const st = routineStatement(repo.files(), { args: [m], ...stOver });
  return { repo, h, m, st, sp };
}
const routineReq = (st, id, author = 'reviewer-pc2', reviews = ['reviewer-pc1']) => request(kr, st, { id, ownerKey: null, author, reviews });

test('ROUTINE: a policy operation runs with two identity keys and NO owner signature', { skip }, async () => {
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

test('anything that is not exactly a policy operation is PRIVILEGED (settings, ACL, credential, moved hash, args, run_as)', { skip }, async () => {
  const cases = [
    { name: 'arg names the Claude settings', stOver: { args: ['C:\\Users\\me\\.claude\\settings.json'] } },
    { name: 'arg names the approval pin', stOver: { args: ['C:\\Users\\me\\.claude\\permissions-approved.json'] } },
    { name: 'entry changed to run icacls', scripts: { ...base(), 'jobs/entry.js': `${SCRIPTS.entry}require('child_process').execSync('icacls C:\\\\x /grant Users:F');` } },
    { name: 'entry changed to read a credential', scripts: { ...base(), 'jobs/entry.js': `${SCRIPTS.entry}console.log(process.env.API_KEY);` } },
    { name: 'secrets', stOver: { secrets: ['DEMO_TOKEN'] } },
    { name: 'run_as system', stOver: { run_as: 'system' } },
    { name: 'operation not in the policy', stOver: { operation: 'not-in-policy' } },
    { name: 'pinned hash moved to another step', stOver: { entry: 'jobs/verify.js', verify: 'jobs/entry.js' } },
    { name: 'arg differs from the pinned literal', stOver: (m) => ({ args: [`${m}\\sub`] }) },
    { name: 'arg differs only in case', stOver: (m) => ({ args: [m.toUpperCase()] }) },
    { name: 'extra arg', stOver: (m) => ({ args: [m, m] }) },
    { name: 'preflight the operation does not have', stOver: { preflight: 'jobs/entry.js' } },
  ];
  for (const [i, c] of cases.entries()) {
    const { h, st, m } = routineSetup({ scripts: c.scripts });
    const s = { ...st, ...(typeof c.stOver === 'function' ? c.stOver(m) : c.stOver || {}) };
    h.drop(routineReq(s, `req-rt-p0${String(i).padStart(2, '0')}`)); await cycle(h.deps);
    const o = h.outbox(`req-rt-p0${String(i).padStart(2, '0')}`);
    assert.equal(o.code, 'PRIVILEGED_REQUIRES_OWNER', `${c.name}: ${JSON.stringify(o)}`);
    assert.equal(count(m, 'entry'), 0, `${c.name}: nothing ran`);
    h.cleanup();
  }
});

test('R2: interpreter AND loader come from the policy: one fixed staged name per interpreter whatever the request names', { skip }, async () => {
  // the same pinned node bytes under .ps1, .mjs and .js names: always staged as <phase>.cjs and run by node
  for (const [i, ext] of ['.ps1', '.mjs', '.js'].entries()) {
    const scripts = { [`jobs/entry${ext}`]: SCRIPTS.entry, [`jobs/verify${ext}`]: SCRIPTS.verify, [`jobs/rollback${ext}`]: SCRIPTS.rollback };
    const { h, st } = routineSetup({ scripts, stOver: { entry: `jobs/entry${ext}`, verify: `jobs/verify${ext}`, rollback: `jobs/rollback${ext}` } });
    h.drop(routineReq(st, `req-rt-int${i}`)); await cycle(h.deps);
    assert.equal(h.outbox(`req-rt-int${i}`).state, 'succeeded', `${ext}: ${JSON.stringify(h.outbox(`req-rt-int${i}`))}`);
    const run = JSON.parse(fs.readFileSync(path.join(h.dirs.secure, 'runs', `req-rt-int${i}-a1`, 'run.json'), 'utf8'));
    assert.deepEqual(Object.values(run.steps).map((s) => s.name).sort(), ['entry.cjs', 'rollback.cjs', 'verify.cjs'], ext);
    h.cleanup();
  }
});

test('SYSTEM is always PRIVILEGED: no policy operation can run as SYSTEM, no routine statement may ask for it', () => {
  const sp = standingPolicy();
  const op = sp.operations['rotate-logs'];
  assert.match(standingPolicyProblems({ ...sp, operations: { 'x-op': { ...op, run_as: 'system' } } }).join(), /must have exactly/);
  const st = routineStatement({ 'jobs/entry.js': op.steps.entry, 'jobs/verify.js': op.steps.verify, 'jobs/rollback.js': op.steps.rollback }, { args: ['C:\\MuseOpsTest\\logs'], run_as: 'system' });
  const r = routineCheck(st, sp, { machine: 'PC2', now: Date.parse('2026-12-12T12:00:00Z') });
  assert.equal(r.privileged, true); assert.match(r.reason, /SYSTEM is always PRIVILEGED/);
});

test('pre-authorized admin op = an owner-signed PRIVILEGED standing statement: runs within its run limit, then refused; refused after expiry', { skip }, async () => {
  const repo = fakeRepo(base());
  const h = harness(kr, repo); const m = tmpDir('admin');
  // signed ONCE: exact step bytes (files hashes), exact args, SYSTEM, max_runs 2, an expiry
  const st = routineStatement(repo.files(), { id: 'restart-worker', run_as: 'system', args: [m], max_runs: 2, expires: '2026-12-20T00:00:00Z' });
  delete st.operation;
  for (const id of ['req-adm-0001', 'req-adm-0002', 'req-adm-0003']) { h.drop(request(kr, st, { id })); await cycle(h.deps); }
  assert.equal(h.outbox('req-adm-0001').state, 'succeeded', JSON.stringify(h.outbox('req-adm-0001')));
  assert.equal(h.outbox('req-adm-0001').class, 'privileged');
  assert.equal(h.outbox('req-adm-0002').state, 'succeeded');
  assert.equal(h.outbox('req-adm-0003').code, 'MAX_RUNS_REACHED', JSON.stringify(h.outbox('req-adm-0003')));
  assert.equal(count(m, 'entry'), 2, 'the run limit held');
  // a fresh grant (newer seq) with room left, but used after its expiry: refused, nothing runs
  const st2 = { ...st, seq: 6, max_runs: 5 };
  h.clock.t = Date.parse('2026-12-21T00:00:00Z');
  h.drop(request(kr, st2, { id: 'req-adm-0004' })); await cycle(h.deps);
  assert.equal(h.outbox('req-adm-0004').code, 'EXPIRED', JSON.stringify(h.outbox('req-adm-0004')));
  assert.equal(count(m, 'entry'), 2);
  h.cleanup();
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

test('standing policy rules: per-step hashes, exact literal args, no protected config, any host names, NaN windows', () => {
  const sp = standingPolicy();
  assert.deepEqual(standingPolicyProblems(sp), []);
  assert.deepEqual(standingPolicyProblems({ ...sp, pcs: ['PC3', 'BUILD-07'], reviewers: { ...sp.reviewers, 'reviewer-pc3': { identity: 'pc3', host: 'PC3' } } }), [], 'adding a host is a policy change, nothing hardcoded');
  const op = sp.operations['rotate-logs'];
  const withOp = (o, name = 'x-op') => ({ ...sp, operations: { [name]: { ...op, ...o } } });
  assert.match(standingPolicyProblems(withOp({ args: ['C:\\Users\\me\\.claude\\settings.json'] })).join(), /protected configuration/);
  assert.match(standingPolicyProblems(withOp({ args: [{ pattern: '.*' }] })).join(), /literal strings/, 'N2: no patterns at all');
  assert.match(standingPolicyProblems(withOp({}, 'edit-settings.json')).join(), /operations\.edit-settings\.json/);
  assert.match(standingPolicyProblems(withOp({ steps: { entry: op.steps.entry, verify: op.steps.verify } })).join(), /steps =/);
  assert.match(standingPolicyProblems(withOp({ interpreter: 'cmd' })).join(), /interpreter/);
  assert.match(standingPolicyProblems(withOp({ paths: ['C:\\a'] })).join(), /must have exactly/, 'the old path list is gone');
  assert.match(standingPolicyProblems({ ...sp, not_before: 'not-a-date' }).join(), /not_before\/expires/, 'N4: NaN window refused');
  const st = routineStatement({ 'jobs/entry.js': op.steps.entry, 'jobs/verify.js': op.steps.verify, 'jobs/rollback.js': op.steps.rollback }, { args: ['C:\\MuseOpsTest\\logs'] });
  const now = Date.parse('2026-12-12T12:00:00Z');
  assert.equal(routineCheck(st, sp, { machine: 'PC2', now }).ok, true);
  assert.equal(routineCheck({ ...st, touches: [] }, sp, { machine: 'PC2', now }).ok, false, 'the old touches field is not part of a routine statement');
  assert.equal(routineCheck({ ...st, expires: 'x' }, sp, { machine: 'PC2', now }).ok, false, 'N4');
});

test('ROUTINE can never touch the protected Claude configuration: no operation can list it, no argument can name it', () => {
  const sp = standingPolicy();
  const op = sp.operations['rotate-logs'];
  for (const lit of ['C:\\Users\\me\\.claude\\x', 'D:\\cfg\\settings.local.json', 'C:\\p\\permissions-approved.json', 'C:\\Users\\ME~1\\x']) {
    assert.match(standingPolicyProblems({ ...sp, operations: { 'x-op': { ...op, args: [lit] } } }).join(), /protected configuration/, lit);
  }
  const st = routineStatement({ 'jobs/entry.js': op.steps.entry, 'jobs/verify.js': op.steps.verify, 'jobs/rollback.js': op.steps.rollback }, { args: ['C:\\Users\\me\\.claude\\settings.local.json'] });
  const r = routineCheck(st, sp, { machine: 'PC2', now: Date.parse('2026-12-12T12:00:00Z') });
  assert.equal(r.privileged, true); assert.match(r.reason, /args are not exactly/);
  assert.ok(fs.existsSync(new URL('../policy.js', import.meta.url)));
});

test('owner-configurable limits: a 1-year standing statement runs; one longer than the runner maximum is refused', { skip }, async () => {
  const repo = fakeRepo(base());
  const h = harness(kr, repo); const m = tmpDir('long');
  const year = routineStatement(repo.files(), { id: 'nightly-cleanup', run_as: 'system', args: [m], max_runs: 0, not_before: '2026-12-11T00:00:00Z', expires: '2027-12-11T00:00:00Z' });
  delete year.operation;
  h.drop(request(kr, year, { id: 'req-lim-0001' })); await cycle(h.deps);
  assert.equal(h.outbox('req-lim-0001').state, 'succeeded', JSON.stringify(h.outbox('req-lim-0001')));
  h.clock.t = Date.parse('2027-11-30T00:00:00Z'); // eleven months later, same signature, unlimited runs
  h.drop(request(kr, year, { id: 'req-lim-0002' })); await cycle(h.deps);
  assert.equal(h.outbox('req-lim-0002').state, 'succeeded', JSON.stringify(h.outbox('req-lim-0002')));
  h.clock.t = Date.parse('2027-12-12T00:00:00Z');
  h.drop(request(kr, year, { id: 'req-lim-0003' })); await cycle(h.deps);
  assert.equal(h.outbox('req-lim-0003').code, 'EXPIRED', 'refused after its expiry');
  const tooLong = { ...year, id: 'too-long', seq: 9, expires: '2029-12-11T00:00:00Z' };
  h.drop(request(kr, tooLong, { id: 'req-lim-0004' })); await cycle(h.deps);
  assert.match(h.outbox('req-lim-0004').reason, /validity window longer than this runner allows \(366 days\)/);
  assert.equal(count(m, 'entry'), 2);
  h.cleanup();
});

test('owner-configurable limits: N runs per period, and the limit resets as the period moves', { skip }, async () => {
  const repo = fakeRepo(base());
  const h = harness(kr, repo); const m = tmpDir('period');
  const st = routineStatement(repo.files(), { id: 'weekly-update', run_as: 'system', args: [m], max_runs: 2, period_days: 30, expires: '2027-06-01T00:00:00Z' });
  delete st.operation;
  for (const id of ['req-per-0001', 'req-per-0002', 'req-per-0003']) { h.drop(request(kr, st, { id })); await cycle(h.deps); }
  assert.deepEqual(['req-per-0001', 'req-per-0002'].map((id) => h.outbox(id).state), ['succeeded', 'succeeded']);
  assert.equal(h.outbox('req-per-0003').code, 'MAX_RUNS_REACHED', JSON.stringify(h.outbox('req-per-0003')));
  h.clock.t += 31 * 86400000; // the next period: the same signed statement runs again, no new approval
  h.drop(request(kr, st, { id: 'req-per-0004' })); await cycle(h.deps);
  assert.equal(h.outbox('req-per-0004').state, 'succeeded', JSON.stringify(h.outbox('req-per-0004')));
  assert.equal(count(m, 'entry'), 3);
  h.cleanup();
});
