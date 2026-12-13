// N2 / B3 / B4 / U1 / U2: the ROUTINE boundary is the OS, proven by a REAL-TOKEN probe run as the job account
// (DESIGN-v2.md 4.5). The probe asks Windows for each native access right separately; ANY result other than "granted" or
// "access denied" fails the proof. Here it runs under the test's own account (no real ACL is changed): everything this
// account can reach must be reported, by name and by right.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { probeArgv, probeBoundary, probeTargets } from '../boundary.js';
import { employerProblems } from '../production.js';
import { processExecutor } from '../executor.js';
import { defaultPowershell } from '../trust.js';
import { tmpDir, JOB_SID, IS_WIN } from '../testkit/helpers.js';

const skip = IS_WIN ? false : 'Windows PowerShell 5.1 only';
const PS = defaultPowershell();
const elevated = IS_WIN && spawnSync(PS, ['-NoProfile', '-Command', '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(544)'], { encoding: 'utf8' }).stdout.trim() === 'True';
const probe = (targets) => {
  const d = tmpDir('probe'); const f = path.join(d, 't.json'); fs.writeFileSync(f, JSON.stringify(targets));
  const [exe, ...args] = probeArgv(PS, f);
  const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 120000 });
  fs.rmSync(d, { recursive: true, force: true });
  return r;
};
const deps = (runs, over = {}) => ({ executor: processExecutor({ evidenceDir: path.join(runs, 'ev') }), node: process.execPath, runsDir: runs, jobSid: JOB_SID, applyAcl: () => {}, pollMs: 50, timeoutMs: 60000, ...over });

test('N2: every write right is tested on its own, and a creatable missing path counts as REACHED, never as denied', { skip }, () => {
  const d = tmpDir('prot'); const pin = path.join(d, 'pin.json'); fs.writeFileSync(pin, '{"x":1}');
  const r = probe([{ path: pin, deny: 'rw' }, { path: path.join(d, 'not-yet', 'x.json'), deny: 'w' }]);
  assert.equal(r.status, 3, r.stdout);
  for (const right of ['READ_DATA', 'WRITE_DATA', 'APPEND_DATA', 'WRITE_EA', 'WRITE_ATTRIBUTES', 'DELETE', 'WRITE_DAC', 'WRITE_OWNER']) assert.match(r.stdout, new RegExp(`REACHED (READ|WRITE) ${right} .*pin\\.json`), right);
  assert.match(r.stdout, /REACHED CREATE-IN\(.*not-yet.*\) ADD_FILE/, 'a missing file that could be created is a reach');
  assert.equal(fs.readFileSync(pin, 'utf8'), '{"x":1}', 'nothing is read, written or created');
  assert.deepEqual(fs.readdirSync(d), ['pin.json']);
  fs.rmSync(d, { recursive: true, force: true });
});

test('N2: any result other than granted/denied FAILS (an error is never a denial); a broken list fails; denied = proven', { skip }, () => {
  const r = probe([{ path: 'C:\\bad|name\\x', deny: 'rw' }]);
  assert.equal(r.status, 6, r.stdout); assert.match(r.stdout, /UNKNOWN .*bad\|name/);
  assert.equal(probe([{ path: 'relative\\x', deny: 'r' }]).status, 6, 'a relative path is unknown');
  const bad = tmpDir('probe-bad'); const f = path.join(bad, 't.json'); fs.writeFileSync(f, 'not json');
  const [exe, ...args] = probeArgv(PS, f);
  assert.equal(spawnSync(exe, args).status, 4);
  const d = tmpDir('ctl');
  assert.equal(probe([{ path: path.join(d, 'no-such-dir', 'sub'), expect: 'w' }]).status, 5, 'positive control: cannot add a file to its own folder');
  if (!elevated) {
    const hosts = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts');
    assert.equal(probe([{ path: hosts, deny: 'w' }]).status, 0, 'a file this standard account cannot write in any way: proven');
  }
  fs.rmSync(bad, { recursive: true, force: true }); fs.rmSync(d, { recursive: true, force: true });
});

test('U2: a folder the host cannot list fails the proof; only an absent ROOT is accepted', () => {
  const root = tmpDir('walk'); fs.mkdirSync(path.join(root, 'locked')); fs.writeFileSync(path.join(root, 'locked', 'f'), 'x');
  const orig = fs.readdirSync;
  fs.readdirSync = (p, ...rest) => { if (String(p).endsWith('locked')) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return orig(p, ...rest); };
  try { assert.match(probeTargets({ noReadTrees: [root] }).problems.join(), /locked: cannot be listed \(EACCES\).*fail closed/); } finally { fs.readdirSync = orig; }
  assert.deepEqual(probeTargets({ noReadTrees: [path.join(root, 'absent')] }).problems, [], 'an absent root: probed by name only');
  assert.match(probeTargets({ noReadTrees: [root], cap: 1 }).problems.join(), /too large to prove/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('B4: a planted Allow on a DEEP file fails the proof (the host walks the tree; the file is probed by name)', { skip }, async () => {
  const runs = tmpDir('bruns'); const root = tmpDir('employer');
  const deep = path.join(root, 'a', 'b', 'c', 'payroll.xlsx'); fs.mkdirSync(path.dirname(deep), { recursive: true }); fs.writeFileSync(deep, 'x');
  assert.ok(probeTargets({ noReadTrees: [root] }).targets.some((t) => t.path === deep && t.deny === 'r'));
  const p = await probeBoundary({ ...deps(runs), spec: { noReadTrees: [root] } });
  assert.ok(p.some((x) => x.includes(`READ_DATA ${deep}`)), p.join('\n'));
  fs.rmSync(runs, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true });
});

test('U1 + controls: every folder the ACL plan names exists before it is applied; the canary is refused-or-reported and removed', { skip }, async () => {
  const runs = tmpDir('bruns'); const canaryDir = tmpDir('secure');
  const applied = [];
  const applyAcl = (plan) => { for (const e of plan) { assert.ok(fs.existsSync(e.path), `${e.path} exists before icacls`); applied.push(e.path); } };
  const p = await probeBoundary({ ...deps(runs, { applyAcl }), spec: { noAccess: [path.join(canaryDir, 'missing', 'x')] }, canaryDir });
  assert.ok(applied.some((x) => x.endsWith('secret')), 'the secret folder of the plan is created too');
  assert.ok(p.some((x) => /READ_DATA .*\.canary/.test(x)), `as this (non-job) account the canary is readable: must fail. ${p.join('\n')}`);
  assert.deepEqual(fs.readdirSync(canaryDir), [], 'the canary is removed');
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
  assert.match((await probeBoundary({ ...base, executor: exec({ inspect: async () => ({ state: 'exited', code: 6 }) }) })).join(), /exited 6: not proven/);
  fs.rmSync(runs, { recursive: true, force: true });
});

test('B3: every employer root must carry the inherited DENY; a missing or unreadable one is a problem', () => {
  const deny = { owner: 'S-1-5-32-544', rules: [{ sid: JOB_SID, type: 'Deny', rights: 2032127, inherit: 'ContainerInherit, ObjectInherit' }] };
  const read = (m) => (f) => m[f];
  assert.deepEqual(employerProblems({ employerRoots: ['E1', 'E2'], jobSid: JOB_SID, readAclFn: read({ E1: deny, E2: deny }) }), []);
  assert.match(employerProblems({ employerRoots: ['E1', 'E2'], jobSid: JOB_SID, readAclFn: read({ E1: deny, E2: { owner: 'x', rules: [] } }) }).join(), /employer root E2: no inherited DENY/);
  assert.match(employerProblems({ employerRoots: ['E1'], jobSid: JOB_SID, readAclFn: read({ E1: null }) }).join(), /ACL unreadable/);
});
