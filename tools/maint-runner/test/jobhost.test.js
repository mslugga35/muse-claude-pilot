// Round-1 review fixes: the dedicated job identity's host (job-host.js), the broker's endpoint executor (Start/Stop-ApprovedJob,
// backstop deadline), strict JSON at the approval boundary, policy floors, typed fields, and recovery that never trusts a
// changed stored manifest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hostRun } from '../job-host.js';
import { prepareRun } from '../gate-cli.js';
import { cycle, dirSource } from '../broker.js';
import { checkJob } from '../gate.js';
import { manifestHash, parseJson } from '../canon.js';
import { manifestErrors } from '../manifest.js';
import { Journal } from '../journal.js';
import { defaultInterpreters } from '../runner.js';
import { policy, scriptManifest, FakeBoard, codexVerdict, verdictReader, record, approveRoutine, tmpDir, NOW } from '../testkit/helpers.js';

const node = (code) => ({ interpreter: 'node', source: { inline: code } });
async function prepared(m, secrets, { attempt = 1, recover = false } = {}) {
  const runDir = tmpDir('run');
  await prepareRun({ verified: { manifest: m, hash: manifestHash(m) }, outDir: runDir, fetchRepo: async () => { throw new Error('no repo'); }, interp: defaultInterpreters(), attempt, recover });
  if (secrets) fs.writeFileSync(path.join(runDir, 'secrets.json'), JSON.stringify(secrets));
  return runDir;
}
const status = (runDir) => JSON.parse(fs.readFileSync(path.join(runDir, 'work', 'status.json'), 'utf8'));

test('job host: runs the prepared steps, reads the secrets file once and deletes it', async () => {
  const out = tmpDir('hostout');
  const m = scriptManifest({ id: 'host-job', secrets: ['DEMO_TOKEN'], steps: { run: node(`require('fs').appendFileSync(${JSON.stringify(path.join(out, 'n').replace(/\\/g, '/'))}, String(process.env.DEMO_TOKEN.length))`) } });
  const runDir = await prepared(m, { DEMO_TOKEN: 'placeholder value 123' });
  const r = await hostRun(runDir, { tickMs: 200 });
  assert.equal(r.state, 'succeeded'); assert.equal(status(runDir).state, 'succeeded');
  assert.ok(!fs.existsSync(path.join(runDir, 'secrets.json')), 'secrets file deleted after reading');
  assert.equal(fs.readFileSync(path.join(out, 'n'), 'utf8'), '21');
});

test('job host recovery (endpoint says the last start never finished): rolls back first, retries only when allowed and the rollback verified', async () => {
  const out = tmpDir('hostcrash');
  const p = (f) => JSON.stringify(path.join(out, f).replace(/\\/g, '/'));
  for (const retry of [true, false]) {
    const m = scriptManifest({ id: `crash-${retry}`, retry_on_interrupt: retry, max_attempts: 2, steps: { run: node(`require('fs').appendFileSync(${p(`run-${retry}`)}, 'r')`), rollback: node(`require('fs').appendFileSync(${p(`rb-${retry}`)}, 'b')`) } });
    const runDir = await prepared(m, null, { attempt: 2, recover: true });
    const r = await hostRun(runDir, { tickMs: 200 });
    assert.equal(fs.readFileSync(path.join(out, `rb-${retry}`), 'utf8'), 'b');
    if (retry) { assert.equal(r.state, 'succeeded'); assert.equal(r.attempt, 2); assert.equal(fs.readFileSync(path.join(out, `run-${retry}`), 'utf8'), 'r'); } else { assert.equal(r.state, 'rolled-back'); assert.ok(!fs.existsSync(path.join(out, `run-${retry}`))); }
  }
  // R2-05: a failed rollback never leads to a retry
  const bad = scriptManifest({ id: 'crash-rbfail', retry_on_interrupt: true, max_attempts: 3, steps: { run: node(`require('fs').appendFileSync(${p('run-rbfail')}, 'r')`), rollback: node('process.exit(4)') } });
  const r2 = await hostRun(await prepared(bad, null, { attempt: 2, recover: true }), { tickMs: 200 });
  assert.equal(r2.state, 'rollback-failed'); assert.ok(!fs.existsSync(path.join(out, 'run-rbfail')));
  // a job-writable status claiming "running" changes nothing: only the admin-written spec decides recovery
  const plain = scriptManifest({ id: 'crash-forged', steps: { run: node(`require('fs').appendFileSync(${p('run-forged')}, 'r')`), rollback: node(`require('fs').appendFileSync(${p('rb-forged')}, 'b')`) } });
  const dir = await prepared(plain);
  fs.mkdirSync(path.join(dir, 'work'), { recursive: true }); fs.writeFileSync(path.join(dir, 'work', 'status.json'), JSON.stringify({ hash: manifestHash(plain), state: 'running', attempt: 1 }));
  assert.equal((await hostRun(dir, { tickMs: 200 })).state, 'succeeded'); assert.ok(!fs.existsSync(path.join(out, 'rb-forged')));
});

function endpointBroker(tag, start) {
  const root = tmpDir(tag);
  const jobs = path.join(root, 'jobs'); const vdir = path.join(root, 'verdicts'); const data = path.join(root, 'state'); const runs = path.join(root, 'runs');
  fs.mkdirSync(jobs, { recursive: true });
  const board = new FakeBoard();
  const calls = [];
  const pol = policy({ data_dir: data, runs_dir: runs });
  const run = (extra = {}) => cycle({ policy: pol, dataDir: data, sources: [dirSource(jobs)], getTask: board.getTask, readVerdictFile: verdictReader(vdir), fetchRepo: async () => { throw new Error('x'); }, secrets: async () => ({}), scriptExecutor: 'endpoint', tickMs: 100,
    privileged: async (op, hash) => {
      calls.push(op);
      if (op === 'Stop-ApprovedJob') { let st = null; try { st = JSON.parse(fs.readFileSync(path.join(runs, hash, 'work', 'status.json'), 'utf8')); } catch { /* none */ } return { state: 'stopped', result: st && st.finished_at ? st.state : 'interrupted', reason: 'fake exit code' }; }
      return start(hash, runs, data);
    }, ...extra });
  return { root, jobs, vdir, data, runs, board, calls, run, j: () => new Journal(data) };
}

test('broker endpoint executor: Start-ApprovedJob runs the job as the job identity; the broker only watches; Stop always follows', async () => {
  const e = endpointBroker('ep', async (hash, runs, data) => {
    const b = JSON.parse(fs.readFileSync(path.join(data, 'inbox', `${hash}.json`), 'utf8'));
    const runDir = path.join(runs, hash);
    await prepareRun({ verified: { manifest: b.manifest, hash }, outDir: runDir, fetchRepo: async () => { throw new Error('x'); }, interp: defaultInterpreters() });
    setTimeout(() => hostRun(runDir, { tickMs: 100 }), 50); // the task scheduler would start it as museops-job-<pc>
    return { state: 'started', reason: 'running as job user', attempt: 1 };
  });
  const m = scriptManifest({ id: 'ep-job', steps: { run: node('setTimeout(()=>{}, 600)') } });
  fs.writeFileSync(path.join(e.jobs, 'ep-job.json'), JSON.stringify(m));
  fs.writeFileSync(path.join(e.jobs, 'ep-job.approval.json'), JSON.stringify(approveRoutine(e.board, e.vdir, m)));
  await e.run();
  const st = e.j().read(manifestHash(m));
  assert.equal(st.state, 'succeeded', st.reason); assert.deepEqual(e.calls, ['Start-ApprovedJob', 'Stop-ApprovedJob']);
});

test('broker endpoint executor: a host that stops beating is stopped and queued for recovery (rollback first) on the next start', async () => {
  const e = endpointBroker('ephung', async (hash, runs) => {
    const w = path.join(runs, hash, 'work'); fs.mkdirSync(w, { recursive: true });
    fs.writeFileSync(path.join(w, 'status.json'), JSON.stringify({ hash, state: 'running', attempt: 1, heartbeat_at: new Date(Date.now() - 60000).toISOString() }));
    return { state: 'started', reason: 'x', attempt: 1 };
  });
  const m = scriptManifest({ id: 'ep-hung', steps: { run: node('1') } });
  fs.writeFileSync(path.join(e.jobs, 'ep-hung.json'), JSON.stringify(m));
  fs.writeFileSync(path.join(e.jobs, 'ep-hung.approval.json'), JSON.stringify(approveRoutine(e.board, e.vdir, m)));
  await e.run({ hostGraceMs: 500 });
  const st = e.j().read(manifestHash(m));
  assert.equal(st.state, 'queued'); assert.match(st.reason, /stopped beating/); assert.deepEqual(e.calls, ['Start-ApprovedJob', 'Stop-ApprovedJob']);
});

test('strict JSON: duplicate keys and invalid UTF-8 are refused at the approval boundary', () => {
  assert.throws(() => parseJson('{"id":"a","id":"b"}'), /duplicate key/);
  assert.throws(() => parseJson('{"a":{"x":1,"x":2}}'), /duplicate key/);
  assert.deepEqual(parseJson('{"a":[{"x":1},{"x":2}],"b":"x\\"x"}'), { a: [{ x: 1 }, { x: 2 }], b: 'x"x' });
  assert.throws(() => parseJson(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])));
});

test('policy floors and typed fields: a weakened policy or a coerced value never lowers the bar', async () => {
  const vdir = tmpDir('floors'); const b = new FakeBoard(); const m = scriptManifest(); const h = manifestHash(m);
  const weak = policy({ required: { routine: { agents: 0, owner: 0 }, privileged: { agents: 0, owner: 0 } } });
  const r = await checkJob({ manifest: m, record: record(h, [b.agentApproval(h)]), policy: weak, now: NOW, getTask: b.getTask, readVerdictFile: verdictReader(vdir) });
  assert.equal(r.ok, false); assert.match(r.reason, /needs 2/);
  const pm = { schema: 'museops.job/1', id: 'restart-x', description: 'x', author: 'PC2', machines: ['PC2'], risk_class: 'privileged', privilege: 'system', kind: 'operation', expires: '2026-12-31T00:00:00Z', operation: { name: 'Restart-WorkerTask', params: { task: 'MuseOps-PC2Worker' } } };
  const ph = manifestHash(pm);
  const r2 = await checkJob({ manifest: pm, record: record(ph, [b.agentApproval(ph), codexVerdict(vdir, ph)]), policy: weak, now: NOW, getTask: b.getTask, readVerdictFile: verdictReader(vdir) });
  assert.equal(r2.ok, false); assert.match(r2.reason, /owner/);
  assert.ok(manifestErrors({ ...m, id: ['demo-job'] }).includes('id'));
  assert.ok(manifestErrors({ ...m, machines: [['PC2']] }).includes('machines'));
  assert.ok(manifestErrors({ ...pm, operation: { name: 'constructor', params: {} } }).length);
  const t = b.agentApproval(h); b.tasks[t.task].done_via = ['Claude Code PC1 session 1a2b3c4d (interactive)'];
  const r3 = await checkJob({ manifest: m, record: record(h, [t, codexVerdict(vdir, h)]), policy: policy(), now: NOW, getTask: b.getTask, readVerdictFile: verdictReader(vdir) });
  assert.equal(r3.ok, false, 'a non-string label is not a trusted label');
});

test('recovery never runs a stored copy whose hash changed', async () => {
  const root = tmpDir('changed'); const data = path.join(root, 'state'); const out = tmpDir('changedout');
  const m = scriptManifest({ id: 'changed-job', steps: { run: node('1'), rollback: node(`require('fs').writeFileSync(${JSON.stringify(path.join(out, 'evil').replace(/\\/g, '/'))}, 'x')`) } });
  const h = manifestHash(m);
  const j = new Journal(data);
  fs.mkdirSync(path.join(j.jobDir(h), 'work', 'steps'), { recursive: true });
  fs.writeFileSync(path.join(j.jobDir(h), 'manifest.json'), JSON.stringify({ ...m, description: 'swapped' }));
  fs.writeFileSync(path.join(j.jobDir(h), 'work', 'steps', 'rollback.cjs'), m.steps.rollback.source.inline);
  j.write(h, { hash: h, id: m.id, state: 'running', attempts: 1 });
  await cycle({ policy: policy({ data_dir: data }), dataDir: data, sources: [], getTask: async () => null, readVerdictFile: async () => Buffer.from(''), fetchRepo: async () => Buffer.from(''), secrets: async () => ({}), privileged: async () => ({ state: 'refused' }) });
  assert.equal(j.read(h).state, 'failed'); assert.match(j.read(h).reason, /missing or changed/);
  assert.ok(!fs.existsSync(path.join(out, 'evil')));
});

test('broker endpoint executor: the result is the endpoint exit-code verdict, not the job-written status', async () => {
  const e = endpointBroker('epforge', async (hash, runs) => {
    const w = path.join(runs, hash, 'work'); fs.mkdirSync(w, { recursive: true });
    fs.writeFileSync(path.join(w, 'status.json'), JSON.stringify({ hash, state: 'succeeded', attempt: 1, finished_at: 'x', heartbeat_at: new Date().toISOString() }));
    return { state: 'started', reason: 'x', attempt: 1 };
  });
  const m = scriptManifest({ id: 'ep-forged', steps: { run: node('1') } });
  fs.writeFileSync(path.join(e.jobs, 'ep-forged.json'), JSON.stringify(m));
  fs.writeFileSync(path.join(e.jobs, 'ep-forged.approval.json'), JSON.stringify(approveRoutine(e.board, e.vdir, m)));
  await e.run({ privileged: async (op, hash) => {
    if (op === 'Stop-ApprovedJob') return { state: 'stopped', result: 'interrupted', reason: 'host still running (exit 267009)' };
    const w = path.join(e.runs, hash, 'work'); fs.mkdirSync(w, { recursive: true }); // the job forges a finished status
    fs.writeFileSync(path.join(w, 'status.json'), JSON.stringify({ hash, state: 'succeeded', attempt: 1, finished_at: 'x', heartbeat_at: new Date().toISOString() }));
    return { state: 'started', attempt: 1 };
  } });
  assert.equal(e.j().read(manifestHash(m)).state, 'queued', 'a forged "succeeded" file does not count');
});

test('JEA adapter command: lifecycle functions allowed on Windows; anything else or a bad hash refused', async () => {
  const { jeaCommand } = await import('../broker.js');
  const h = 'a'.repeat(64);
  for (const op of ['Start-ApprovedJob', 'Stop-ApprovedJob', 'Restart-WorkerTask', 'Install-WorkerRelease', 'Register-ApprovedTask']) assert.match(jeaCommand(op, h), new RegExp(`Create\\('${op} -ManifestSha256 ${h}'\\)`));
  for (const [op, hh] of [['Get-ChildItem', h], ['Start-ApprovedJob', 'x'], ["Start-ApprovedJob'; calc; '", h], ['Start-ApprovedJob', `${h}'; calc`]]) assert.equal(jeaCommand(op, hh), null);
});

test('strict UTF-8 scripts: UTF-16 or NUL-bearing sources are refused before anything runs', async () => {
  const { strictText } = await import('../runner.js');
  assert.throws(() => strictText(Buffer.from([0xff, 0xfe, 0x41, 0x00])), /UTF-16/);
  assert.throws(() => strictText(Buffer.from('a\u0000b')), /NUL/);
  assert.throws(() => strictText(Buffer.from([0xc3, 0x28])));
  assert.equal(strictText(Buffer.from('\uFEFFok')), 'ok');
});

test('job host: a host failure exits 20 (not a job verdict), so the endpoint keeps the run pending recovery', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../job-host.js', import.meta.url)), path.join(tmpDir('nohost'), 'missing')], { encoding: 'utf8' });
  assert.equal(r.status, 20);
});
