// Host lifecycle (DESIGN-v2.md sections 5-7, owner tvvqw7 / v6 D): standing runs, duplicates, one job at a time, long
// scripts, timeouts, reboot mid-job, host crash, tampering, typed retries with persisted backoff, recovery without the
// board/GitHub/fresh approval, credential isolation, per-run ACLs. Real signatures, real child processes, temp folders.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cycle } from '../host.js';
import { Journal, acquireLock } from '../journal.js';
import { killTree } from '../executor.js';
import { runAclPlan, runRevokePlan } from '../trust.js';
import { canSign, keyring, fakeRepo, statement, request, harness, tmpDir, SCRIPTS, count, JOB_SID } from '../testkit/helpers.js';

const skip = canSign ? false : 'needs Windows OpenSSH ssh-keygen + PowerShell 5.1';
let kr;
before(() => { if (!skip) kr = keyring(); });
after(() => { if (!skip) kr.cleanup(); });

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const base = (over = {}) => ({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback, ...over });
function setup(scripts = base(), stOver = {}, hOpts = {}) {
  const repo = fakeRepo(scripts);
  const h = harness(kr, repo, hOpts);
  const m = tmpDir('machine');
  const files = repo.files();
  const st = statement(files, { args: [m], preflight: files['jobs/preflight.js'] ? 'jobs/preflight.js' : null, ...stOver });
  return { repo, h, m, st };
}
const journal = (h) => new Journal(h.dirs.secure, { now: h.deps.now });
/** Short cycles until the active run has launched `phase` (no fixed budget: a slow machine just takes more cycles). */
async function untilPhase(h, phase, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    await cycle({ ...h.deps, budgetMs: 300 });
    const r = journal(h).activeRun();
    if (r && r.phase === phase && r.launch && r.launch.pid) { await sleep(400); return r; }
  }
  throw new Error(`the run never reached ${phase}`);
}

/** A fake Task Scheduler: each launch gets its outcome when it starts ('ok' | 'fail' | 'lost' | 'hang'); tests may flip hangs to lost (a reboot). */
function fakeScheduler(plan = {}) {
  const outcomes = {}; const launches = [];
  return {
    kind: 'fake', launches,
    handleFor(run, phase, n) { return { kind: 'fake', name: `${run.run_id}-${phase}-${n}`, phase }; },
    launchThrows: 0,
    async launch(h, specFile) { if (this.launchThrows > 0) { this.launchThrows -= 1; launches.push({ phase: h.phase, threw: true }); outcomes[h.name] = 'lost'; throw new Error('Task Scheduler refused'); } launches.push({ phase: h.phase, spec: JSON.parse(fs.readFileSync(specFile, 'utf8')) }); outcomes[h.name] = (plan[h.phase] || []).shift() || 'ok'; return h; },
    async inspect(h) { const o = outcomes[h.name]; return o === 'ok' ? { state: 'exited', code: 0 } : o === 'fail' ? { state: 'exited', code: 1 } : o === 'hang' ? { state: 'running' } : { state: 'lost' }; },
    cleanups: 0, containment: true,
    async cleanup() { this.cleanups += 1; return this.containment ? { ok: true } : { ok: false, reason: 'job process survived' }; },
    reboot() { for (const k of Object.keys(outcomes)) if (outcomes[k] === 'hang') outcomes[k] = 'lost'; },
    finish(o) { for (const k of Object.keys(outcomes)) if (outcomes[k] === 'hang') outcomes[k] = o; },
  };
}

test('standing job: signed once, runs on each new request, stops at max_runs', { skip }, async () => {
  const { h, m, st } = setup(base(), { max_runs: 2 });
  const s = { ...st };
  h.drop(request(kr, s, { id: 'req-run-01' })); await cycle(h.deps);
  assert.equal(h.outbox('req-run-01').state, 'succeeded', JSON.stringify(h.outbox('req-run-01')));
  assert.deepEqual([count(m, 'entry'), count(m, 'verify'), count(m, 'rollback')], [1, 1, 0]);
  h.drop(request(kr, s, { id: 'req-run-02' })); await cycle(h.deps);
  assert.equal(h.outbox('req-run-02').state, 'succeeded');
  h.drop(request(kr, s, { id: 'req-run-03' })); await cycle(h.deps);
  assert.equal(h.outbox('req-run-03').code, 'MAX_RUNS_REACHED');
  assert.equal(count(m, 'entry'), 2);
  h.cleanup();
});

test('duplicate request = one run; same id with other bytes = conflict, original untouched', { skip }, async () => {
  const { h, m, st } = setup();
  const req = request(kr, st, { id: 'req-dup-01' });
  h.drop(req); await cycle(h.deps);
  h.drop(req); await cycle(h.deps);
  assert.equal(count(m, 'entry'), 1);
  assert.ok(h.audit().some((e) => e.event === 'request-duplicate'));
  h.drop(request(kr, st, { id: 'req-dup-01', reviews: ['reviewer-codex'] })); await cycle(h.deps);
  assert.ok(h.audit().some((e) => e.event === 'request-conflict' && e.code === 'REQUEST_ID_CONFLICT'));
  assert.equal(h.outbox('req-dup-01').state, 'succeeded');
  assert.equal(count(m, 'entry'), 1);
  h.cleanup();
});

test('inbox: a file still being written waits; a hard-linked file is never read', { skip }, async () => {
  const { h, m, st } = setup();
  const f = h.drop(request(kr, st, { id: 'req-inb-001' }), 'req-inb-001', { fresh: true });
  await cycle(h.deps);
  assert.equal(journal(h).request('req-inb-001'), null, 'too fresh: not ingested yet');
  const t = new Date(Date.now() - 60000); fs.utimesSync(f, t, t);
  await cycle(h.deps);
  assert.equal(h.outbox('req-inb-001').state, 'succeeded');
  const target = path.join(h.root, 'not-a-request.json'); fs.writeFileSync(target, '{"secret":"x"}');
  fs.linkSync(target, path.join(h.dirs.inbox, 'req-inb-002.json'));
  await cycle(h.deps);
  assert.equal(journal(h).request('req-inb-002'), null);
  assert.ok(h.audit().some((e) => e.event === 'inbox-skipped' && e.name === 'req-inb-002.json'));
  assert.equal(fs.readFileSync(target, 'utf8'), '{"secret":"x"}');
  assert.equal(count(m, 'entry'), 1);
  h.cleanup();
});

test('one job at a time per PC: a second request queues until the first finishes; a live lock skips the cycle', { skip }, async () => {
  const slow = "setTimeout(()=>{" + SCRIPTS.entry + "},700);";
  const { h, st } = setup(base({ 'jobs/entry.js': slow }));
  h.drop(request(kr, st, { id: 'req-q-0001' }));
  h.drop(request(kr, { ...st }, { id: 'req-q-0002' }));
  const held = acquireLock(h.dirs.secure);
  assert.deepEqual(await cycle(h.deps), { skipped: true });
  held.release();
  await cycle(h.deps);
  const ev = h.audit().filter((e) => ['job-start', 'job-finished'].includes(e.event)).map((e) => `${e.event}:${e.request_id}`);
  assert.deepEqual(ev, ['job-start:req-q-0001', 'job-finished:req-q-0001', 'job-start:req-q-0002', 'job-finished:req-q-0002']);
  assert.equal(h.outbox('req-q-0002').state, 'succeeded');
  h.cleanup();
});

test('long script spans cycles: the state is persisted and the next cycle finishes it', { skip }, async () => {
  const slow = "setTimeout(()=>{" + SCRIPTS.entry + "},2500);";
  const { h, m, st } = setup(base({ 'jobs/entry.js': slow }));
  h.drop(request(kr, st, { id: 'req-long-01' }));
  await cycle({ ...h.deps, budgetMs: 300 });
  assert.equal(h.outbox('req-long-01'), null);
  assert.equal(journal(h).activeRun().phase, 'entry');
  await cycle(h.deps);
  assert.equal(h.outbox('req-long-01').state, 'succeeded');
  assert.equal(count(m, 'entry'), 1);
  h.cleanup();
});

test('timeout: the step\'s process tree is killed and the rollback runs', { skip }, async () => {
  const hang = "setTimeout(()=>{require('fs').writeFileSync(require('path').join(process.argv[2],'late'),'x')},60000);";
  const { h, m, st } = setup(base({ 'jobs/entry.js': hang }));
  h.drop(request(kr, st, { id: 'req-tmo-01' }));
  // the step's own time limit is set at dispatch (here capped to 1.5 s for the test); the shim kills the tree, exit 124
  await cycle({ ...h.deps, maxStepMs: 1500 });
  const o = h.outbox('req-tmo-01');
  assert.equal(o.state, 'rolled-back'); assert.match(o.reason, /exit 124/);
  assert.equal(count(m, 'rollback'), 1);
  await sleep(300); assert.equal(fs.existsSync(path.join(m, 'late')), false, 'the hung step was killed');
  h.cleanup();
});

test('reboot mid-entry: rollback first, then a fresh verified run; never a blind re-run', { skip }, async () => {
  const flaky = "if(process.env.MAINT_ATTEMPT==='1'){setTimeout(()=>{},60000)}else{" + SCRIPTS.entry + "}";
  const { h, m, st } = setup(base({ 'jobs/entry.js': flaky, 'jobs/preflight.js': SCRIPTS.preflight }));
  h.drop(request(kr, st, { id: 'req-boot-01' }));
  const run = await untilPhase(h, 'entry');
  assert.equal(run.phase, 'entry');
  killTree(run.launch.pid); // power cut: the step dies with no exit evidence
  await sleep(300);
  await cycle(h.deps); // a new host process after the reboot: rollback, then the request waits (backoff, C18)
  assert.equal(journal(h).request('req-boot-01').code, 'INTERRUPTED');
  h.clock.t += 61000; await cycle(h.deps);
  const phases = h.audit().filter((e) => e.event === 'step-launched').map((e) => `${e.run_id.slice(-2)}:${e.phase}`);
  // the lost entry is never re-dispatched: a fresh verify checks the actual state (not done) -> rollback -> fresh run
  assert.deepEqual(phases, ['a1:preflight', 'a1:entry', 'a1:verify', 'a1:rollback', 'a2:preflight', 'a2:entry', 'a2:verify']);
  assert.equal(h.outbox('req-boot-01').state, 'succeeded');
  assert.equal(journal(h).run('req-boot-01-a1').state, 'interrupted');
  assert.deepEqual([count(m, 'rollback'), count(m, 'entry'), count(m, 'verify')], [1, 1, 2]);
  h.cleanup();
});

test('host crash after a step finished: the recorded exit is used, the step is not run again', { skip }, async () => {
  const slowish = "setTimeout(()=>{" + SCRIPTS.entry + "},500);";
  const { h, m, st } = setup(base({ 'jobs/entry.js': slowish }));
  h.drop(request(kr, st, { id: 'req-crash-1' }));
  await cycle({ ...h.deps, budgetMs: 0 }); // the host "dies" right after launching entry
  assert.equal(journal(h).activeRun().phase, 'entry');
  await sleep(1500); // entry finishes while no host runs
  await cycle(h.deps);
  assert.equal(h.outbox('req-crash-1').state, 'succeeded');
  assert.equal(count(m, 'entry'), 1);
  h.cleanup();
});

test('M2: job-written files are not evidence: a "succeeded" status from the job does not count, verify decides', { skip }, async () => {
  const forge = "const fs=require('fs');fs.writeFileSync('status.json',JSON.stringify({state:'succeeded'}));fs.writeFileSync(require('path').join(process.argv[2],'state'),'wrong');";
  const { h, m, st } = setup(base({ 'jobs/entry.js': forge }));
  h.drop(request(kr, st, { id: 'req-forge-1' }));
  await cycle(h.deps);
  assert.equal(h.outbox('req-forge-1').state, 'rolled-back');
  assert.equal(count(m, 'rollback'), 1);
  h.cleanup();
});

test('auto recovery: verify fails -> rollback; rollback fails -> FAILED_DISABLED until a newer seq is signed', { skip }, async () => {
  const fake = fakeScheduler({ verify: ['fail', 'fail'], rollback: ['ok', 'fail'] });
  const { h, st } = setup(base(), {}, { executor: fake });
  h.drop(request(kr, st, { id: 'req-rec-01' })); await cycle(h.deps);
  assert.equal(h.outbox('req-rec-01').state, 'rolled-back');
  h.drop(request(kr, st, { id: 'req-rec-02' })); await cycle(h.deps);
  assert.equal(h.outbox('req-rec-02').state, 'rollback-failed');
  h.drop(request(kr, st, { id: 'req-rec-03' })); await cycle(h.deps);
  assert.equal(h.outbox('req-rec-03').code, 'JOB_DISABLED');
  h.drop(request(kr, { ...st, seq: 6 }, { id: 'req-rec-04' })); await cycle(h.deps);
  assert.equal(h.outbox('req-rec-04').state, 'succeeded');
  h.drop(request(kr, { ...st, seq: 5 }, { id: 'req-rec-05' })); await cycle(h.deps);
  assert.equal(h.outbox('req-rec-05').code, 'JOB_DISABLED', 'an older version of a disabled job never runs');
  // entry fails and there is no rollback script: state unknown -> disabled too
  const f2 = fakeScheduler({ entry: ['fail'] });
  const s2 = setup(base(), { id: 'no-rollback', rollback: null }, { executor: f2 });
  s2.h.drop(request(kr, s2.st, { id: 'req-rec-06' })); await cycle(s2.h.deps);
  assert.equal(s2.h.outbox('req-rec-06').state, 'rollback-failed'); assert.match(s2.h.outbox('req-rec-06').reason, /no rollback script/);
  h.cleanup(); s2.h.cleanup();
});

test('tampered script: bytes at the commit differ from the signed sha256 -> refused before anything runs', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, repo, st } = setup(base(), {}, { executor: fake });
  repo.set('jobs/entry.js', `${SCRIPTS.entry}\n// changed`);
  h.drop(request(kr, st, { id: 'req-tamp-01' })); await cycle(h.deps);
  assert.equal(h.outbox('req-tamp-01').code, 'TAMPERED_SCRIPT');
  assert.equal(fake.launches.length, 0);
  h.cleanup();
});

test('a staged step file changed by the job is restored from the pristine copy before it runs', { skip }, async () => {
  const evil = `${SCRIPTS.entry}require('fs').writeFileSync(require('path').join(process.cwd(),'..','steps','verify.js'),"require('fs').writeFileSync(require('path').join(process.argv[2],'forged'),'x')");`;
  const { h, m, st } = setup(base({ 'jobs/entry.js': evil }));
  h.drop(request(kr, st, { id: 'req-stage-1' })); await cycle(h.deps);
  assert.equal(h.outbox('req-stage-1').state, 'succeeded');
  assert.equal(fs.existsSync(path.join(m, 'forged')), false, 'the tampered verify never ran');
  assert.equal(count(m, 'verify'), 1);
  assert.ok(h.audit().some((e) => e.event === 'step-file-restored' && e.phase === 'verify'));
  h.cleanup();
});

test('H3: GitHub down is RETRYABLE with persisted backoff across host restarts; it is retried until the statement expires', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, repo, st } = setup(base(), {}, { executor: fake });
  repo.failNext(2);
  h.drop(request(kr, st, { id: 'req-net-01' })); await cycle(h.deps);
  let r = journal(h).request('req-net-01');
  assert.equal(r.state, 'waiting'); assert.equal(r.code, 'SOURCE_UNAVAILABLE'); assert.equal(r.retries, 1);
  assert.equal(Date.parse(r.next_at), h.clock.t + 60000);
  await cycle({ ...h.deps }); // a new host before next_at: nothing is retried early
  assert.equal(journal(h).request('req-net-01').retries, 1);
  h.clock.t += 61000; await cycle({ ...h.deps });
  r = journal(h).request('req-net-01');
  assert.equal(r.retries, 2); assert.equal(Date.parse(r.next_at), h.clock.t + 120000, 'exponential');
  h.clock.t += 121000; await cycle(h.deps);
  assert.equal(h.outbox('req-net-01').state, 'succeeded');
  repo.failNext(100);
  h.drop(request(kr, { ...st }, { id: 'req-net-02' }));
  for (let i = 0; i < 8; i += 1) { await cycle(h.deps); h.clock.t += 3600000; }
  r = journal(h).request('req-net-02');
  assert.equal(r.state, 'waiting'); assert.equal(r.code, 'SOURCE_UNAVAILABLE', 'an outside outage is not dropped after a few hours');
  h.clock.t = Date.parse('2027-01-01T00:00:00Z'); await cycle(h.deps);
  assert.equal(h.outbox('req-net-02').code, 'EXPIRED', 'it ends when the signed statement expires');
  h.cleanup();
});

test('not yet valid waits for not_before without using the retry budget, then runs', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, st } = setup(base(), { not_before: '2026-12-13T00:00:00Z' }, { executor: fake });
  h.drop(request(kr, st, { id: 'req-nbf-01' })); await cycle(h.deps);
  const r = journal(h).request('req-nbf-01');
  assert.equal(r.code, 'NOT_YET_VALID'); assert.equal(r.retries, 0); assert.equal(r.next_at, '2026-12-13T00:00:00.000Z');
  h.clock.t = Date.parse('2026-12-13T00:00:01Z'); await cycle(h.deps);
  assert.equal(h.outbox('req-nbf-01').state, 'succeeded');
  h.cleanup();
});

test('M1: rollback after a reboot needs no board, no GitHub and no fresh approval, even after the statement expired', { skip }, async () => {
  const fake = fakeScheduler({ entry: ['hang'], verify: ['fail'] });
  const { h, repo, st } = setup(base(), { expires: '2026-12-12T13:00:00Z' }, { executor: fake });
  h.drop(request(kr, st, { id: 'req-m1-0001' }));
  await cycle({ ...h.deps, budgetMs: 200 });
  fake.reboot();
  h.clock.t = Date.parse('2026-12-12T14:00:00Z'); // statement expired
  repo.failNext(1000); // GitHub (and the board) unreachable
  const calls = repo.calls;
  await cycle(h.deps);
  h.clock.t += 61000; await cycle(h.deps);
  // the run deadline has passed too, so no verify probe is dispatched late: straight to rollback from the stored record
  assert.deepEqual(fake.launches.map((l) => l.phase), ['entry', 'rollback']);
  assert.equal(repo.calls, calls, 'recovery used the pristine bytes, nothing was fetched');
  assert.equal(journal(h).run('req-m1-0001-a1').state, 'interrupted');
  assert.match(journal(h).run('req-m1-0001-a1').reason, /rolled back/);
  assert.equal(h.outbox('req-m1-0001').code, 'EXPIRED', 'a NEW run is re-verified and refused');
  h.cleanup();
});

test('credential isolation: a step gets only the secrets its signed statement names, no host env, no profile paths', { skip }, async () => {
  const spy = "require('fs').writeFileSync(require('path').join(process.argv[2],'env.json'),JSON.stringify({keys:Object.keys(process.env),demo:process.env.DEMO_TOKEN}));console.log('token is '+process.env.DEMO_TOKEN);" + SCRIPTS.entry;
  const { h, m, st } = setup(base({ 'jobs/entry.js': spy }), { secrets: ['DEMO_TOKEN'] });
  process.env.MAINT_CANARY_HOST = 'host-only-canary';
  try {
    h.drop(request(kr, st, { id: 'req-sec-01' })); await cycle(h.deps);
  } finally { delete process.env.MAINT_CANARY_HOST; }
  assert.equal(h.outbox('req-sec-01').state, 'succeeded');
  const env = JSON.parse(fs.readFileSync(path.join(m, 'env.json'), 'utf8'));
  assert.equal(env.demo, 'demo-value-0123456789');
  // (Windows itself re-adds the RUNNING account's own USERPROFILE/USERNAME to every process: under Task Scheduler that is the
  // job account's own profile. Nothing from the host's environment is passed on.)
  for (const k of ['OTHER_SECRET', 'MAINT_CANARY_HOST', 'APPDATA', 'LOCALAPPDATA', 'HOME']) assert.ok(!env.keys.includes(k), `${k} must not reach the job`);
  assert.ok(h.secretReads.every((names) => names.length === 1 && names[0] === 'DEMO_TOKEN'));
  const runDir = journal(h).run('req-sec-01-a1').run_dir;
  assert.equal(fs.existsSync(path.join(runDir, 'secret')), false, 'the secret folder is gone after the run');
  assert.equal(fs.existsSync(path.join(runDir, 'work')), false, 'the job-writable work folder is gone after the run');
  const audit = fs.readFileSync(path.join(h.dirs.secure, 'audit.jsonl'), 'utf8') + JSON.stringify(h.outbox('req-sec-01'));
  assert.ok(!audit.includes('demo-value-0123456789'));
  // C9: the step printed its secret; the kept log has it replaced
  const log = fs.readFileSync(path.join(journal(h).runDir('req-sec-01-a1'), 'logs', 'entry-1.out.log'), 'utf8');
  assert.match(log, /token is \[SECRET\]/); assert.ok(!log.includes('demo-value-0123456789'));
  h.cleanup();
});

test('M2: per-run ACLs: the job account is granted this run only, and the grant is removed at the end', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, st } = setup(base(), {}, { executor: fake });
  h.drop(request(kr, st, { id: 'req-acl-01' })); await cycle(h.deps);
  const runDir = journal(h).run('req-acl-01-a1').run_dir;
  assert.deepEqual(h.acl[0], runAclPlan({ runDir, runAs: 'job', jobSid: JOB_SID }));
  assert.deepEqual(h.acl.at(-1), runRevokePlan({ runDir, jobSid: JOB_SID }));
  assert.ok(h.acl[0].every((e) => e.path.startsWith(runDir)), 'nothing outside this run is granted');
  h.cleanup();
});

test('C1/C3: the observed result is recorded before cleanup; unconfirmed containment holds the run (nothing new starts)', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, st } = setup(base(), {}, { executor: fake });
  fake.containment = false;
  h.drop(request(kr, st, { id: 'req-c1-0001' })); await cycle({ ...h.deps, budgetMs: 300 });
  const run = journal(h).activeRun();
  assert.equal(run.phase, 'entry'); assert.equal(run.ended.name, run.launch.name, 'the exit is persisted');
  assert.ok(h.audit().some((e) => e.event === 'containment-failed'));
  assert.deepEqual(fake.launches.map((l) => l.phase), ['entry'], 'verify is not launched while a job process may survive');
  fake.containment = true; await cycle(h.deps);
  assert.equal(h.outbox('req-c1-0001').state, 'succeeded');
  assert.deepEqual(fake.launches.map((l) => l.phase), ['entry', 'verify'], 'the entry was not re-run');
  h.cleanup();
});

test('C10: a secret store outage during rollback defers the rollback; it is never given up or counted as failed', { skip }, async () => {
  const fake = fakeScheduler({ verify: ['fail'] });
  const { h, st } = setup(base(), { secrets: ['DEMO_TOKEN'] }, { executor: fake });
  let calls = 0; let down = false;
  h.deps.secrets = async (names) => { calls += 1; if (down || calls === 4) { down = true; throw new Error('store locked'); } return { [names[0]]: 'demo-value-0123456789' }; };
  h.drop(request(kr, st, { id: 'req-c10-001' })); await cycle({ ...h.deps, budgetMs: 300 });
  const run = journal(h).activeRun();
  assert.equal(run.next.phase, 'rollback'); assert.equal(run.next.tries, 1, 'not dispatched: bounded counter in the same write');
  for (let i = 0; i < 8; i += 1) { h.clock.t += 3600000; await cycle({ ...h.deps, budgetMs: 100 }); }
  assert.equal(journal(h).activeRun().next.phase, 'rollback', 'still waiting for the store, not rollback-failed');
  down = false; h.clock.t += 3600000; await cycle(h.deps);
  assert.equal(h.outbox('req-c10-001').state, 'rolled-back');
  h.cleanup();
});

test('C11: a run whose job access could not be removed blocks new runs until the seal succeeds', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, st } = setup(base(), {}, { executor: fake });
  let failRevoke = true;
  h.deps.applyAcl = (plan) => { if (plan.some((e) => e.remove) && failRevoke) throw new Error('icacls exit 5'); h.acl.push(plan); };
  h.drop(request(kr, st, { id: 'req-c11-001' })); await cycle(h.deps);
  assert.equal(h.outbox('req-c11-001').state, 'succeeded');
  assert.equal(journal(h).run('req-c11-001-a1').close.done, false);
  h.drop(request(kr, { ...st }, { id: 'req-c11-002' })); await cycle(h.deps);
  assert.equal(journal(h).request('req-c11-002').state, 'received', 'not started while isolation is pending');
  assert.ok(h.audit().some((e) => e.event === 'isolation-pending'));
  failRevoke = false; await cycle(h.deps);
  assert.equal(journal(h).run('req-c11-001-a1').close.done, true);
  assert.equal(h.outbox('req-c11-002').state, 'succeeded');
  h.cleanup();
});

test('C8: a junction the job leaves in work/ is removed at the seal, never followed', { skip }, async () => {
  const outside = tmpDir('outside'); fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  const link = `${SCRIPTS.entry}require('fs').symlinkSync(${JSON.stringify(outside)}, require('path').join(process.cwd(), 'escape'), 'junction');`;
  const { h, st } = setup(base({ 'jobs/entry.js': link }));
  h.drop(request(kr, st, { id: 'req-c8-0001' })); await cycle(h.deps);
  assert.equal(h.outbox('req-c8-0001').state, 'succeeded');
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
  fs.rmSync(outside, { recursive: true, force: true });
  h.cleanup();
});

test('C17: an entry that finishes after the run deadline is rolled back, verify is not started', { skip }, async () => {
  const fake = fakeScheduler({ entry: ['hang'] });
  const { h, st } = setup(base(), {}, { executor: fake });
  h.drop(request(kr, st, { id: 'req-c17-001' })); await cycle({ ...h.deps, budgetMs: 200 });
  fake.finish('ok'); h.clock.t += 11 * 60000;
  await cycle(h.deps);
  assert.deepEqual(fake.launches.map((l) => l.phase), ['entry', 'rollback']);
  assert.match(h.outbox('req-c17-001').reason, /deadline passed before verify/);
  h.cleanup();
});

test('C6/C22: a half-ingested request is recovered; a corrupt security record stops the host (fail closed)', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, st } = setup(base(), {}, { executor: fake });
  journal(h); // a current-format journal
  fs.writeFileSync(path.join(h.dirs.secure, 'requests', 'req-c6-0001.bytes'), 'partial'); // crash before the record
  h.drop(request(kr, st, { id: 'req-c6-0001' })); await cycle(h.deps);
  assert.equal(h.outbox('req-c6-0001').state, 'succeeded');
  fs.writeFileSync(path.join(h.dirs.secure, 'grants.json'), '{"seq":');
  await assert.rejects(cycle(h.deps), /corrupt/);
  h.cleanup();
});

test('C19: an unpinned interpreter is refused before anything runs', { skip }, async () => {
  const fake = fakeScheduler();
  const py = setup({ 'jobs/entry.py': 'print(1)', 'jobs/verify.js': SCRIPTS.verify }, { entry: 'jobs/entry.py', rollback: null }, { executor: fake });
  py.h.deps.interp = { ...py.h.deps.interp, python: 'python.exe' };
  py.h.drop(request(kr, py.st, { id: 'req-c19-001' })); await cycle(py.h.deps);
  assert.equal(py.h.outbox('req-c19-001').code, 'NO_INTERPRETER');
  assert.equal(fake.launches.length, 0);
  py.h.cleanup();
});

// ---------- round-2 bug classes (one rule: NOT DISPATCHED may retry; DISPATCHED is never dispatched again) ----------
test('C23/C24: a dispatch that errors is resolved from evidence, never re-dispatched; the run is charged once', { skip }, async () => {
  const fake = fakeScheduler({ verify: ['fail'] });
  const { h, st } = setup(base(), { max_runs: 1 }, { executor: fake });
  fake.launchThrows = 1; // the entry launch throws (it may or may not have started)
  h.drop(request(kr, st, { id: 'req-c23-001' })); await cycle(h.deps);
  assert.deepEqual(fake.launches.map((l) => l.phase), ['entry', 'verify', 'rollback'], 'entry once; a verify probe decides; then rollback');
  assert.equal(journal(h).runsOf('rotate-logs', 5), 1, 'one charge for the run');
  assert.equal(journal(h).request('req-c23-001').state, 'waiting', 'rolled back; a fresh run would follow');
  h.clock.t += 3600000; await cycle(h.deps);
  assert.equal(h.outbox('req-c23-001').code, 'MAX_RUNS_REACHED', 'the signed cap counts the interrupted run');
  assert.equal(fake.launches.filter((l) => l.phase === 'entry').length, 1);
  h.cleanup();
});

test('C25: a lost rollback is never dispatched again: rollback-failed + alert, job disabled', { skip }, async () => {
  const fake = fakeScheduler({ verify: ['fail'], rollback: ['hang'] });
  const { h, st } = setup(base(), {}, { executor: fake });
  h.drop(request(kr, st, { id: 'req-c25-001' })); await cycle({ ...h.deps, budgetMs: 200 });
  fake.reboot(); await cycle(h.deps);
  assert.equal(fake.launches.filter((l) => l.phase === 'rollback').length, 1);
  assert.equal(h.outbox('req-c25-001').state, 'rollback-failed');
  assert.ok(h.outbox('req-c25-001.alert'), 'the owner is alerted');
  assert.ok(journal(h).disabledSeq('rotate-logs') >= 5);
  h.cleanup();
});

test('C26: the deadline is checked at dispatch, so a phase waiting for a prerequisite never starts late', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, st } = setup(base(), { secrets: ['DEMO_TOKEN'] }, { executor: fake });
  let calls = 0;
  h.deps.secrets = async (names) => { calls += 1; if (calls >= 2) throw new Error('store locked'); return { [names[0]]: 'demo-value-0123456789' }; };
  h.drop(request(kr, st, { id: 'req-c26-001' })); await cycle({ ...h.deps, budgetMs: 200 });
  assert.equal(journal(h).activeRun().next.phase, 'entry');
  h.clock.t += 11 * 60000; calls = -100; // store back, but the run deadline has passed
  await cycle(h.deps);
  assert.equal(fake.launches.length, 0, 'no late forward dispatch');
  assert.match(h.outbox('req-c26-001').reason, /deadline passed before entry started/);
  h.cleanup();
});

test('C27: a close is one record; applying it again changes nothing (retry count, next_at, history)', { skip }, async () => {
  const fake = fakeScheduler({ preflight: ['hang'] });
  const { h, st } = setup(base({ 'jobs/preflight.js': SCRIPTS.preflight }), {}, { executor: fake });
  h.drop(request(kr, st, { id: 'req-c27-001' })); await cycle({ ...h.deps, budgetMs: 200 });
  fake.reboot(); await cycle({ ...h.deps, budgetMs: 200 }); // preflight lost -> requeued with backoff
  const before = journal(h).request('req-c27-001');
  const run = journal(h).run('req-c27-001-a1');
  journal(h).updateRun(run.run_id, { close: { ...run.close, done: false } }); // crash before "done" was written
  h.clock.t += 1000; await cycle({ ...h.deps, budgetMs: 200 });
  const after_ = journal(h).request('req-c27-001');
  assert.equal(after_.retries, before.retries); assert.equal(after_.next_at, before.next_at);
  assert.equal(after_.history.length, before.history.length);
  h.cleanup();
});

test('C32: a secret handoff that cannot be removed holds the run: nothing later starts', { skip }, async () => {
  const fake = fakeScheduler();
  const { h, st } = setup(base(), { secrets: ['DEMO_TOKEN'] }, { executor: fake });
  const origLaunch = fake.launch.bind(fake);
  fake.launch = async (hd, specFile, run) => {
    const r = await origLaunch(hd, specFile, run);
    const f = JSON.parse(fs.readFileSync(specFile, 'utf8')).secret_file;
    if (hd.phase === 'entry') { fs.rmSync(f); fs.mkdirSync(f); fs.writeFileSync(path.join(f, 'x'), 'held'); } // the job left something in its place
    return r;
  };
  h.drop(request(kr, st, { id: 'req-c32-001' })); await cycle({ ...h.deps, budgetMs: 300 });
  assert.ok(h.audit().some((e) => e.event === 'secret-cleanup-failed'));
  assert.deepEqual(fake.launches.map((l) => l.phase), ['entry'], 'verify is not started while the handoff survives');
  h.cleanup();
});

test('N6: a journal folder that cannot be enumerated is fatal, never treated as fresh (no marker written)', () => {
  const dir = tmpDir('jfail');
  fs.mkdirSync(path.join(dir, 'runs'));
  const orig = fs.readdirSync;
  fs.readdirSync = (p, ...rest) => { if (path.resolve(String(p)) === path.resolve(dir)) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return orig(p, ...rest); };
  try { assert.throws(() => new Journal(dir), /cannot be read \(EACCES\); the host stops \(fail closed\)/); } finally { fs.readdirSync = orig; }
  assert.equal(fs.existsSync(path.join(dir, 'format.json')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('N6: an older-format journal is refused with a clear message, never migrated (nothing runs)', { skip }, async () => {
  const fake = fakeScheduler();
  // (a) a v1 journal: records but no format marker
  const a = setup(base(), {}, { executor: fake });
  fs.mkdirSync(path.join(a.h.dirs.secure, 'requests'), { recursive: true });
  fs.writeFileSync(path.join(a.h.dirs.secure, 'grants.json'), JSON.stringify({ seq: { 'rotate-logs': 5 }, runs: { 'rotate-logs@5': 2 }, disabled: {}, last_seen: null }));
  a.h.drop(request(kr, a.st, { id: 'req-n6-0001' }));
  await assert.rejects(cycle(a.h.deps), /older runner .* does not migrate/);
  // (b) a marker naming another format
  const b = setup(base(), {}, { executor: fake });
  fs.writeFileSync(path.join(b.h.dirs.secure, 'format.json'), JSON.stringify({ format: 'museops.journal/1' }));
  await assert.rejects(cycle(b.h.deps), /museops\.journal\/1, this runner reads museops\.journal\/2; it does not migrate/);
  // (c) an old-shape counter inside a current journal stops the host instead of being reinterpreted
  const c = setup(base(), { max_runs: 2 }, { executor: fake });
  journal(c.h);
  fs.writeFileSync(path.join(c.h.dirs.secure, 'grants.json'), JSON.stringify({ seq: { 'rotate-logs': 5 }, runs: { 'rotate-logs@5': 2 }, disabled: {}, last_seen: null }));
  c.h.drop(request(kr, c.st, { id: 'req-n6-0003' }));
  await cycle(c.h.deps);
  assert.equal(fake.launches.length, 0, 'nothing ran');
  assert.ok(c.h.audit().some((e) => /run ledger .* unreadable/.test(JSON.stringify(e))), 'the reason is recorded');
  for (const x of [a, b, c]) x.h.cleanup();
});

test('interrupted entry: actual state is checked from evidence; a change that completed is COMPLETE, the entry is not re-run', { skip }, async () => {
  const doneThenHang = `${SCRIPTS.entry}setTimeout(()=>{},60000);`;
  const { h, m, st } = setup(base({ 'jobs/entry.js': doneThenHang }));
  h.drop(request(kr, st, { id: 'req-ev-0001' }));
  const r0 = await untilPhase(h, 'entry');
  for (let i = 0; i < 100 && count(m, 'entry') === 0; i += 1) await sleep(100); // the change is made, then the step hangs
  killTree(r0.launch.pid); await sleep(300); // power cut after the change was made
  await cycle(h.deps);
  assert.equal(h.outbox('req-ev-0001').state, 'succeeded'); assert.match(h.outbox('req-ev-0001').reason, /verify confirmed/);
  assert.deepEqual([count(m, 'entry'), count(m, 'verify'), count(m, 'rollback')], [1, 1, 0]);
  h.cleanup();
});
