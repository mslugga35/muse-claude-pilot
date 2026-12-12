// End to end with a fake board and fake scripts in every language available here: approval, execution, rollback,
// timeout kill, hung detection, secret redaction, employer refusal, idempotency, crash recovery, privileged dispatch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cycle, dirSource } from '../broker.js';
import { manifestHash, sha256 } from '../canon.js';
import { Journal } from '../journal.js';
import { policy, scriptManifest, opManifest, FakeBoard, codexVerdict, verdictReader, record, approveRoutine, tmpDir, IS_WIN, has, hasWslBash } from '../testkit/helpers.js';

function setup(tag, polExtra = {}) {
  const root = tmpDir(tag);
  const env = { root, jobs: path.join(root, 'jobs'), data: path.join(root, 'state'), vdir: path.join(root, 'verdicts'), out: path.join(root, 'out'), board: new FakeBoard(), privCalls: [] };
  for (const d of [env.jobs, env.vdir, env.out]) fs.mkdirSync(d, { recursive: true });
  env.policy = policy({ data_dir: env.data, ...polExtra });
  env.secrets = { DEMO_TOKEN: 'placeholder job value 42' };
  env.repoFiles = {};
  env.put = (m, approve = true) => {
    fs.writeFileSync(path.join(env.jobs, `${m.id}.json`), JSON.stringify(m, null, 2));
    if (approve) fs.writeFileSync(path.join(env.jobs, `${m.id}.approval.json`), JSON.stringify(approveRoutine(env.board, env.vdir, m)));
    return manifestHash(m);
  };
  env.cycle = (extra = {}) => cycle({
    policy: env.policy, dataDir: env.data, sources: [dirSource(env.jobs)], getTask: env.board.getTask, readVerdictFile: verdictReader(env.vdir),
    fetchRepo: async (r, c, f) => { const b = env.repoFiles[`${r}@${c}:${f}`]; if (!b) throw new Error('404'); return b; },
    secrets: async (names) => Object.fromEntries(names.map((n) => { if (!(n in env.secrets)) throw new Error(`secret ${n} missing`); return [n, env.secrets[n]]; })),
    privileged: async (op, hash) => { env.privCalls.push({ op, hash, bundle: JSON.parse(fs.readFileSync(path.join(env.data, 'inbox', `${hash}.json`), 'utf8')) }); return { state: 'succeeded', reason: 'fake endpoint' }; },
    tickMs: 200, ...extra,
  });
  env.status = (h) => new Journal(env.data).read(h);
  env.audit = () => fs.readFileSync(path.join(env.data, 'logs', 'audit.jsonl'), 'utf8');
  env.p = (f) => path.join(env.out, f).replace(/\\/g, '/');
  return env;
}
const node = (code, extra = {}) => ({ interpreter: 'node', source: { inline: code }, ...extra });

test('node job: approved, runs once, secret injected but redacted everywhere', async () => {
  const e = setup('node');
  const m = scriptManifest({ id: 'node-job', secrets: ['DEMO_TOKEN'], steps: {
    preflight: node(`require('fs').writeFileSync(${JSON.stringify(e.p('pre'))}, 'ok')`),
    run: node(`const fs=require('fs'); const f=${JSON.stringify(e.p('count'))}; fs.writeFileSync(f, String((+(fs.existsSync(f)&&fs.readFileSync(f,'utf8'))||0)+1)); fs.writeFileSync(${JSON.stringify(e.p('len'))}, String(process.env.DEMO_TOKEN.length)); console.log('token is', process.env.DEMO_TOKEN); console.log('board key present:', !!process.env.MAINT_BOARD_READ_KEY);`),
    verify: node(`process.exit(require('fs').existsSync(${JSON.stringify(e.p('count'))}) ? 0 : 1)`),
  } });
  const h = e.put(m);
  const s = await e.cycle();
  assert.equal(s.ran, 1, JSON.stringify(s));
  assert.equal(e.status(h).state, 'succeeded');
  assert.equal(fs.readFileSync(path.join(e.out, 'len'), 'utf8'), String(e.secrets.DEMO_TOKEN.length));
  const log = fs.readFileSync(path.join(e.data, 'jobs', h, 'work', 'logs', 'run.log'), 'utf8');
  assert.match(log, /token is \[SECRET\]/); assert.match(log, /board key present: false/);
  for (const f of [e.audit(), log, JSON.stringify(e.status(h))]) assert.ok(!f.includes(e.secrets.DEMO_TOKEN), 'secret value leaked');
  // idempotent: the same manifest never runs twice
  await e.cycle(); await e.cycle();
  assert.equal(fs.readFileSync(path.join(e.out, 'count'), 'utf8'), '1');
  assert.equal((e.audit().match(/"cycle-end"/g) || []).length, 3, 'three consecutive unattended cycles');
});

test('powershell job runs (Windows PowerShell or pwsh)', { skip: !(IS_WIN || has('pwsh')) && 'no PowerShell' }, async () => {
  const e = setup('ps');
  const m = scriptManifest({ id: 'ps-job', steps: { run: { interpreter: IS_WIN ? 'powershell' : 'pwsh', source: { inline: `Set-Content -LiteralPath '${e.p('ps.txt')}' -Value "ps $($PSVersionTable.PSVersion.Major) $env:MAINT_JOB_ID"` } } } });
  const h = e.put(m);
  await e.cycle();
  assert.equal(e.status(h).state, 'succeeded', e.status(h).reason);
  assert.match(fs.readFileSync(path.join(e.out, 'ps.txt'), 'utf8'), /^ps \d+ ps-job/);
});

test('python job runs', { skip: !has(IS_WIN ? 'python.exe' : '/usr/bin/python3') && 'no python' }, async () => {
  const e = setup('py');
  const m = scriptManifest({ id: 'py-job', steps: { run: { interpreter: 'python', source: { inline: `import os, sys\nopen(${JSON.stringify(e.p('py.txt'))}, 'w').write('py ' + str(sys.version_info[0]) + ' ' + os.environ['MAINT_JOB_ID'])\n` } } } });
  const h = e.put(m);
  await e.cycle();
  assert.equal(e.status(h).state, 'succeeded', e.status(h).reason);
  assert.equal(fs.readFileSync(path.join(e.out, 'py.txt'), 'utf8'), 'py 3 py-job');
});

test('bash job runs (native on Linux, WSL on Windows)', { skip: !(IS_WIN ? hasWslBash() : has('/bin/bash')) && 'no bash' }, async () => {
  const e = setup('bash');
  const target = IS_WIN ? e.p('bash.txt').replace(/^([A-Za-z]):\//, (_, d) => `/mnt/${d.toLowerCase()}/`) : e.p('bash.txt');
  const m = scriptManifest({ id: 'bash-job', secrets: ['DEMO_TOKEN'], steps: { run: { interpreter: 'bash', source: { inline: `#!/bin/bash\nset -e\necho "bash $MAINT_JOB_ID \${#DEMO_TOKEN}" > '${target}'\n` } } } });
  const h = e.put(m);
  await e.cycle();
  assert.equal(e.status(h).state, 'succeeded', e.status(h).reason);
  assert.equal(fs.readFileSync(path.join(e.out, 'bash.txt'), 'utf8').trim(), `bash bash-job ${e.secrets.DEMO_TOKEN.length}`);
});

test('failed verify -> rollback runs -> rolled-back', async () => {
  const e = setup('rollback');
  const m = scriptManifest({ id: 'verify-fails', steps: {
    run: node(`require('fs').writeFileSync(${JSON.stringify(e.p('changed'))}, 'x')`),
    verify: node('process.exit(3)'),
    rollback: node(`require('fs').rmSync(${JSON.stringify(e.p('changed'))}); require('fs').writeFileSync(${JSON.stringify(e.p('rolled'))}, 'yes')`),
  } });
  const h = e.put(m);
  await e.cycle();
  const st = e.status(h);
  assert.equal(st.state, 'rolled-back'); assert.match(st.reason, /verify failed \(exit 3\); rolled back/);
  assert.ok(!fs.existsSync(path.join(e.out, 'changed'))); assert.ok(fs.existsSync(path.join(e.out, 'rolled')));
  assert.deepEqual(st.steps.map((s) => s.name), ['run', 'verify', 'rollback']);
});

test('failed preflight changes nothing and never runs rollback; failed rollback is reported loudly', async () => {
  const e = setup('preflight');
  const pre = scriptManifest({ id: 'pre-fails', steps: { preflight: node('process.exit(1)'), run: node(`require('fs').writeFileSync(${JSON.stringify(e.p('ran'))},'x')`), rollback: node(`require('fs').writeFileSync(${JSON.stringify(e.p('rb'))},'x')`) } });
  const bad = scriptManifest({ id: 'rb-fails', steps: { run: node('process.exit(2)'), rollback: node('process.exit(9)') } });
  const h1 = e.put(pre); const h2 = e.put(bad);
  await e.cycle();
  assert.equal(e.status(h1).state, 'failed'); assert.match(e.status(h1).reason, /preflight failed.*nothing changed/);
  assert.ok(!fs.existsSync(path.join(e.out, 'ran'))); assert.ok(!fs.existsSync(path.join(e.out, 'rb')));
  assert.equal(e.status(h2).state, 'rollback-failed');
});

test('timeout kills the whole process tree, then rolls back', async () => {
  const e = setup('timeout');
  const m = scriptManifest({ id: 'too-slow', timeout_sec: 2, steps: {
    run: node(`const { spawn } = require('child_process'); spawn(process.execPath, ['-e', "setTimeout(()=>require('fs').writeFileSync('${e.p('grandchild')}','alive'), 6000)"], { stdio: 'ignore' }); setTimeout(()=>{}, 60000)`),
    rollback: node(`require('fs').writeFileSync(${JSON.stringify(e.p('rolled'))}, 'yes')`),
  } });
  const h = e.put(m);
  const t0 = Date.now();
  await e.cycle();
  assert.ok(Date.now() - t0 < 15000, 'killed promptly');
  const st = e.status(h);
  assert.equal(st.state, 'rolled-back'); assert.match(st.reason, /timeout, killed/);
  await new Promise((r) => setTimeout(r, 6000));
  assert.ok(!fs.existsSync(path.join(e.out, 'grandchild')), 'grandchild was killed with the tree');
});

test('heartbeat: a long healthy job passes, a hung one is killed and rolled back', async () => {
  const e = setup('heartbeat');
  const healthy = scriptManifest({ id: 'long-healthy', heartbeat_sec: 5, timeout_sec: 60, steps: {
    run: node('const fs=require("fs"); let n=0; const t=setInterval(()=>{ fs.writeFileSync(process.env.MAINT_HEARTBEAT_FILE, String(Date.now())); if(++n>=8){clearInterval(t);} }, 1000);'),
  } });
  const hung = scriptManifest({ id: 'hung-job', heartbeat_sec: 5, timeout_sec: 60, steps: {
    run: node('setTimeout(()=>{}, 60000)'), rollback: node(`require('fs').writeFileSync(${JSON.stringify(e.p('hung-rolled'))}, 'yes')`),
  } });
  const h1 = e.put(healthy); const h2 = e.put(hung);
  await e.cycle();
  assert.equal(e.status(h1).state, 'succeeded', e.status(h1).reason);
  assert.ok(e.status(h1).steps[0].ms >= 7000, 'ran past the heartbeat interval');
  assert.equal(e.status(h2).state, 'rolled-back'); assert.match(e.status(h2).reason, /missed heartbeat \(hung\)/);
  assert.ok(fs.existsSync(path.join(e.out, 'hung-rolled')));
});

test('employer isolation: manifest refused; employer text inside a repo script fails before anything runs', async () => {
  const e = setup('employer');
  const m1 = scriptManifest({ id: 'emp-one', description: 'sync the Dataverse table', steps: { run: node(`require('fs').writeFileSync(${JSON.stringify(e.p('emp1'))},'x')`) } });
  const body = Buffer.from(`require('fs').writeFileSync(${JSON.stringify(e.p('emp2'))},'x') // copy to sharepoint`);
  e.repoFiles[`mslugga35/muse-claude-pilot@${'a'.repeat(40)}:tools/x.js`] = body;
  const m2 = scriptManifest({ id: 'emp-two', steps: { run: { interpreter: 'node', source: { repo: 'mslugga35/muse-claude-pilot', commit: 'a'.repeat(40), path: 'tools/x.js', sha256: sha256(body) } } } });
  const h1 = e.put(m1); const h2 = e.put(m2);
  await e.cycle();
  assert.equal(e.status(h1).state, 'refused'); assert.match(e.status(h1).reason, /employer-isolated/);
  assert.equal(e.status(h2).state, 'failed'); assert.match(e.status(h2).reason, /employer-isolated.*nothing ran/);
  assert.ok(!fs.existsSync(path.join(e.out, 'emp1')) && !fs.existsSync(path.join(e.out, 'emp2')));
});

test('repo script pinned by commit + sha256: a changed file is refused (tampered release)', async () => {
  const e = setup('repo');
  const good = Buffer.from(`require('fs').writeFileSync(${JSON.stringify(e.p('repo-ran'))},'x')`);
  const key = `mslugga35/muse-claude-pilot@${'c'.repeat(40)}:tools/job.js`;
  e.repoFiles[key] = Buffer.from(`${good.toString()}; /* injected */`);
  const m = scriptManifest({ id: 'repo-job', steps: { run: { interpreter: 'node', source: { repo: 'mslugga35/muse-claude-pilot', commit: 'c'.repeat(40), path: 'tools/job.js', sha256: sha256(good) } } } });
  const h = e.put(m);
  await e.cycle();
  assert.equal(e.status(h).state, 'failed'); assert.match(e.status(h).reason, /does not match its pinned sha256/);
  assert.ok(!fs.existsSync(path.join(e.out, 'repo-ran')));
});

test('no approval -> waits; approval arrives later -> runs; manifest edited after approval -> waits again', async () => {
  const e = setup('later');
  const m = scriptManifest({ id: 'later-job', steps: { run: node(`require('fs').appendFileSync(${JSON.stringify(e.p('later'))},'1')`) } });
  const h = e.put(m, false);
  await e.cycle();
  assert.equal(e.status(h).state, 'pending-approval'); assert.ok(!fs.existsSync(path.join(e.out, 'later')));
  fs.writeFileSync(path.join(e.jobs, 'later-job.approval.json'), JSON.stringify(approveRoutine(e.board, e.vdir, m)));
  await e.cycle();
  assert.equal(e.status(h).state, 'succeeded');
  // Someone edits the approved manifest: new hash, the old approval does not carry over.
  const edited = { ...m, steps: { run: node(`require('fs').appendFileSync(${JSON.stringify(e.p('later'))},'EVIL')`) } };
  fs.writeFileSync(path.join(e.jobs, 'later-job.json'), JSON.stringify(edited));
  await e.cycle();
  assert.equal(e.status(manifestHash(edited)).state, 'pending-approval');
  assert.equal(fs.readFileSync(path.join(e.out, 'later'), 'utf8'), '1');
});

test('crash/reboot recovery: an interrupted job is rolled back and retried once', async () => {
  const e = setup('crash');
  const m = scriptManifest({ id: 'crash-job', retry_on_interrupt: true, max_attempts: 2, steps: {
    run: node(`require('fs').appendFileSync(${JSON.stringify(e.p('runs'))},'r')`),
    rollback: node(`require('fs').appendFileSync(${JSON.stringify(e.p('rollbacks'))},'b')`),
  } });
  const h = e.put(m);
  // Simulate a broker that died mid-run (power cut): status running, files materialized, a lock with an old heartbeat.
  const j = new Journal(e.data);
  const work = path.join(j.jobDir(h), 'work', 'steps');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(j.jobDir(h), 'manifest.json'), JSON.stringify(m));
  fs.writeFileSync(path.join(j.jobDir(h), 'approval.json'), fs.readFileSync(path.join(e.jobs, 'crash-job.approval.json')));
  fs.writeFileSync(path.join(work, 'run.cjs'), m.steps.run.source.inline); fs.writeFileSync(path.join(work, 'rollback.cjs'), m.steps.rollback.source.inline);
  j.write(h, { hash: h, id: m.id, state: 'running', attempts: 1, pid: 999999, heartbeat_at: '2026-01-01T00:00:00Z' });
  fs.mkdirSync(path.join(e.data, 'broker.lock')); fs.writeFileSync(path.join(e.data, 'broker.lock', 'owner.json'), JSON.stringify({ token: 'dead', pid: 999999, beat: '2026-01-01T00:00:00Z' }));
  const s = await e.cycle();
  assert.equal(s.recovered, 1);
  const st = e.status(h);
  assert.equal(st.state, 'succeeded', st.reason); assert.equal(st.attempts, 2);
  assert.equal(fs.readFileSync(path.join(e.out, 'rollbacks'), 'utf8'), 'b'); assert.equal(fs.readFileSync(path.join(e.out, 'runs'), 'utf8'), 'r');
  assert.match(e.audit(), /"job-interrupted".*"retry":true/);
});

test('a live lock skips the cycle (single instance)', async () => {
  const e = setup('lock');
  fs.mkdirSync(e.data, { recursive: true });
  fs.mkdirSync(path.join(e.data, 'broker.lock')); fs.writeFileSync(path.join(e.data, 'broker.lock', 'owner.json'), JSON.stringify({ token: 'x', pid: process.pid, beat: new Date().toISOString() }));
  const s = await e.cycle();
  assert.equal(s.skipped, true);
});

test('privileged operation: never dispatched without the owner tap; dispatched with it, bundle in the inbox', async () => {
  const e = setup('priv');
  const m = opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' }, { id: 'restart-worker' });
  const h = manifestHash(m);
  fs.writeFileSync(path.join(e.jobs, 'restart-worker.json'), JSON.stringify(m));
  const agents = [e.board.agentApproval(h), codexVerdict(e.vdir, h)];
  fs.writeFileSync(path.join(e.jobs, 'restart-worker.approval.json'), JSON.stringify(record(h, agents)));
  await e.cycle();
  assert.equal(e.privCalls.length, 0); assert.equal(e.status(h).state, 'pending-approval');
  assert.equal(e.status(h).owner_option, `Approve ${h.slice(0, 32)}`);
  fs.writeFileSync(path.join(e.jobs, 'restart-worker.approval.json'), JSON.stringify(record(h, [...agents, e.board.ownerTap(h)])));
  await e.cycle();
  assert.equal(e.privCalls.length, 1); assert.equal(e.privCalls[0].op, 'Restart-WorkerTask'); assert.equal(manifestHash(e.privCalls[0].bundle.manifest), h);
  assert.equal(e.status(h).state, 'succeeded');
});

test('missing secret: nothing runs', async () => {
  const e = setup('nosecret');
  e.policy.secrets.OTHER_TOKEN = { min_class: 'routine' };
  const m = scriptManifest({ id: 'needs-secret', secrets: ['OTHER_TOKEN'], steps: { run: node(`require('fs').writeFileSync(${JSON.stringify(e.p('x'))},'x')`) } });
  const h = e.put(m);
  await e.cycle();
  assert.equal(e.status(h).state, 'failed'); assert.match(e.status(h).reason, /secret.*nothing ran/);
  assert.ok(!fs.existsSync(path.join(e.out, 'x')));
});

test('a long privileged operation keeps the broker beating (async child, no blocked event loop); timeouts kill it', async () => {
  const { spawnAsync } = await import('../broker.js');
  const e = setup('privbeat');
  const m = opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' }, { id: 'restart-slow' });
  const h = manifestHash(m);
  fs.writeFileSync(path.join(e.jobs, 'restart-slow.json'), JSON.stringify(m));
  fs.writeFileSync(path.join(e.jobs, 'restart-slow.approval.json'), JSON.stringify(record(h, [e.board.agentApproval(h), codexVerdict(e.vdir, h), e.board.ownerTap(h)])));
  await e.cycle({ privileged: async () => JSON.parse((await spawnAsync(process.execPath, ['-e', 'setTimeout(()=>console.log(JSON.stringify({state:"succeeded",reason:"slow op"})),1500)'], 10000)).stdout) });
  const st = e.status(h);
  assert.equal(st.state, 'succeeded');
  assert.ok(Date.parse(st.heartbeat_at) - Date.parse(st.started_at) >= 1000, 'status heartbeat advanced while the operation ran');
  const t0 = Date.now();
  const r = await spawnAsync(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], 500);
  assert.equal(r.timedOut, true); assert.ok(Date.now() - t0 < 10000);
});
