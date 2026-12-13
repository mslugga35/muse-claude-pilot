// N2 / B3 / B4: the ROUTINE boundary is the OS, proven by a REAL-TOKEN probe run as the job account (DESIGN-v2.md 4.5).
// Here the probe runs under the test's own account through the process executor: everything that account can reach must
// be reported (by name, including deep files), the controls must hold, and a probe that cannot run, never finishes or
// crashes must fail closed. No real ACL is changed: the "planted Allow" is simply a deep file this account can open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROBE, probeBoundary, probeTargets } from '../boundary.js';
import { boundaryCheck } from '../production.js';
import { processExecutor } from '../executor.js';
import { tmpDir, JOB_SID } from '../testkit/helpers.js';

const probe = (targets) => {
  const d = tmpDir('probe'); const f = path.join(d, 't.json'); fs.writeFileSync(f, JSON.stringify(targets));
  const r = spawnSync(process.execPath, [PROBE, f], { encoding: 'utf8' });
  fs.rmSync(d, { recursive: true, force: true });
  return r;
};
const deps = (runs) => ({ executor: processExecutor({ evidenceDir: path.join(runs, 'ev') }), node: process.execPath, runsDir: runs, jobSid: JOB_SID, applyAcl: () => {}, pollMs: 50, timeoutMs: 20000 });

test('probe.js ATTEMPTS read and write: any success is reported and exits non-zero; nothing reachable exits 0', () => {
  const d = tmpDir('prot'); const pin = path.join(d, 'pin.json'); fs.writeFileSync(pin, '{"x":1}');
  const r = probe([{ path: pin, deny: 'rw' }, { path: d, deny: 'w' }]);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /REACHED READ .*pin\.json/); assert.match(r.stdout, /REACHED WRITE .*pin\.json/); assert.match(r.stdout, /REACHED WRITE .*prot/);
  assert.equal(fs.readFileSync(pin, 'utf8'), '{"x":1}', 'the probe never changes what it tests');
  assert.deepEqual(fs.readdirSync(d), ['pin.json'], 'its folder write test leaves nothing behind');
  const gone = path.join(d, 'no-such-dir', 'f.json');
  assert.equal(probe([{ path: gone, deny: 'rw' }]).status, 0, 'cannot read or create it: refused = proven');
  assert.equal(fs.existsSync(gone), false);
  assert.equal(probe([{ path: path.join(d, 'no-such-dir', 'sub'), expect: 'w' }]).status, 5, 'positive control: a probe that cannot write its own folder proves nothing');
  const bad = tmpDir('probe-bad'); const f = path.join(bad, 't.json'); fs.writeFileSync(f, 'not json');
  assert.equal(spawnSync(process.execPath, [PROBE, f]).status, 4, 'an unreadable target list fails');
  fs.rmSync(d, { recursive: true, force: true }); fs.rmSync(bad, { recursive: true, force: true });
});

test('B4: a planted Allow on a DEEP file fails the proof (the host walks the tree; the file is probed by name)', async () => {
  const runs = tmpDir('bruns'); const root = tmpDir('employer');
  const deep = path.join(root, 'a', 'b', 'c', 'payroll.xlsx'); fs.mkdirSync(path.dirname(deep), { recursive: true }); fs.writeFileSync(deep, 'x');
  const { targets } = probeTargets({ noReadTrees: [root] });
  assert.ok(targets.some((t) => t.path === deep && t.deny === 'r'), 'the deep file is an explicit target');
  const p = await probeBoundary({ ...deps(runs), spec: { noReadTrees: [root] } });
  assert.ok(p.some((x) => x.includes(`can READ ${deep}`)), p.join('\n'));
  assert.match(probeTargets({ noReadTrees: [root], cap: 2 }).problems.join(), /too large to prove \(fail closed\)/);
  fs.rmSync(runs, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true });
});

test('B4 controls: the probe writes its own work folder (positive) and a canary is created, probed and removed (negative)', async () => {
  const runs = tmpDir('bruns'); const canaryDir = tmpDir('secure');
  const missing = path.join(canaryDir, 'missing', 'x');
  // as the test account the canary IS readable: a probe that reaches it must fail (an admin-only canary must be refused)
  const p = await probeBoundary({ ...deps(runs), spec: { noAccess: [missing] }, canaryDir });
  assert.ok(p.some((x) => /can READ .*\.canary/.test(x)), p.join('\n'));
  assert.deepEqual(fs.readdirSync(canaryDir), [], 'the canary is removed');
  assert.deepEqual(await probeBoundary({ ...deps(runs), spec: { noAccess: [missing] } }), [], 'nothing reachable + own folder writable = proven');
  assert.deepEqual(fs.readdirSync(runs).filter((n) => n.startsWith('boundary-probe-')), [], 'nothing left behind');
  fs.rmSync(runs, { recursive: true, force: true }); fs.rmSync(canaryDir, { recursive: true, force: true });
});

test('fail closed: a probe that cannot launch, never finishes, or exits oddly is NOT proven', async () => {
  const runs = tmpDir('bruns2');
  const base = { node: process.execPath, runsDir: runs, jobSid: JOB_SID, applyAcl: () => {}, pollMs: 20, spec: { noWrite: [runs] } };
  const exec = (over) => ({ handleFor: () => ({ name: 'p' }), launch: async (h) => h, inspect: async () => ({ state: 'running' }), cleanup: async () => ({ ok: true }), ...over });
  assert.match((await probeBoundary({ ...base, executor: exec({ launch: async () => { throw new Error('task refused'); } }) })).join(), /could not run \(task refused\)/);
  assert.match((await probeBoundary({ ...base, timeoutMs: 50, executor: exec({}) })).join(), /did not complete \(running\)/);
  assert.match((await probeBoundary({ ...base, executor: exec({ inspect: async () => ({ state: 'lost' }) }) })).join(), /did not complete \(lost\)/);
  assert.match((await probeBoundary({ ...base, executor: exec({ inspect: async () => ({ state: 'exited', code: 5 }) }) })).join(), /positive control failed/);
  assert.match((await probeBoundary({ ...base, executor: exec({ inspect: async () => ({ state: 'exited', code: 1 }) }) })).join(), /exited 1: not proven/);
  fs.rmSync(runs, { recursive: true, force: true });
});

test('B3: at host start every employer root must carry the inherited DENY; a missing one is a boundary problem', async () => {
  const deny = { owner: 'S-1-5-32-544', rules: [{ sid: JOB_SID, type: 'Deny', rights: 2032127, inherit: 'ContainerInherit, ObjectInherit' }] };
  const read = (m) => (f) => m[f];
  assert.deepEqual(await boundaryCheck({ employerRoots: ['E1', 'E2'], jobSid: JOB_SID, readAclFn: read({ E1: deny, E2: deny }), probe: async () => [] }), []);
  assert.match((await boundaryCheck({ employerRoots: ['E1', 'E2'], jobSid: JOB_SID, readAclFn: read({ E1: deny, E2: { owner: 'x', rules: [] } }), probe: async () => [] })).join(), /employer root E2: no inherited DENY/);
  assert.match((await boundaryCheck({ employerRoots: ['E1'], jobSid: JOB_SID, readAclFn: read({ E1: null }), probe: async () => [] })).join(), /ACL unreadable/);
  assert.match((await boundaryCheck({ employerRoots: [], jobSid: JOB_SID, probe: async () => { throw new Error('boom'); } })).join(), /probe crashed/);
});
