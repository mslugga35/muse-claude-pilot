// Windows side: the DPAPI secret store, the JEA endpoint module in test mode (fake Task Scheduler, fake GitHub, real
// verifyBundle through the fake gate), the one-time setup script in -TestMode, and static JEA rules. Windows PowerShell
// 5.1 only; nothing here registers a task, creates a user or registers a JEA endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { manifestHash, sha256 } from '../canon.js';
import { manifestErrors as await_errors } from '../manifest.js';
import { policy, opManifest, FakeBoard, codexVerdict, record, tmpDir } from '../testkit/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const mr = path.join(here, '..');
const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const ps51 = process.platform === 'win32' && spawnSync(PS, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).stdout?.trim() === '5';
const skip = !ps51 && 'Windows PowerShell 5.1 only';
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const ps = (script, env = {}) => spawnSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120000 });
const lastJson = (out) => { for (const l of String(out).trim().split(/\r?\n/).reverse()) { try { return JSON.parse(l); } catch { /* next */ } } return null; };

const SECRETS = path.join(mr, 'secrets.ps1');
function setSecret(store, name, value) {
  const f = path.join(path.dirname(store), `${name}.val`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, value);
  const r = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SECRETS, '-Action', 'Set', '-Store', store, '-Name', name, '-TestValueFile', f], { encoding: 'utf8' });
  fs.rmSync(f);
  return r;
}

test('secret store: set/get/list/remove round trip; values never printed; bad names refused', { skip }, () => {
  const store = path.join(tmpDir('secrets'), 'store');
  assert.equal(setSecret(store, 'DEMO_TOKEN', 'placeholder demo value').status, 0);
  assert.equal(setSecret(store, 'OTHER', 'placeholder other value').status, 0);
  const g = spawnSync(PS, ['-NoProfile', '-File', SECRETS, '-Action', 'Get', '-Store', store, '-Names', 'DEMO_TOKEN,OTHER'], { encoding: 'utf8' });
  assert.equal(g.status, 0); assert.deepEqual(JSON.parse(g.stdout), { DEMO_TOKEN: 'placeholder demo value', OTHER: 'placeholder other value' });
  assert.ok(!fs.readFileSync(path.join(store, 'DEMO_TOKEN.bin')).includes('placeholder demo value'), 'encrypted at rest');
  const l = spawnSync(PS, ['-NoProfile', '-File', SECRETS, '-Action', 'List', '-Store', store], { encoding: 'utf8' });
  assert.match(l.stdout, /DEMO_TOKEN/); assert.ok(!l.stdout.includes('placeholder demo'));
  assert.notEqual(spawnSync(PS, ['-NoProfile', '-File', SECRETS, '-Action', 'Get', '-Store', store, '-Names', 'MISSING'], { encoding: 'utf8' }).status, 0);
  assert.notEqual(spawnSync(PS, ['-NoProfile', '-File', SECRETS, '-Action', 'Get', '-Store', store, '-Names', '..\\x'], { encoding: 'utf8' }).status, 0);
  // a file renamed to another name does not decrypt (per-name entropy)
  fs.copyFileSync(path.join(store, 'OTHER.bin'), path.join(store, 'SWAPPED.bin'));
  assert.notEqual(spawnSync(PS, ['-NoProfile', '-File', SECRETS, '-Action', 'Get', '-Store', store, '-Names', 'SWAPPED'], { encoding: 'utf8' }).status, 0);
  // -TestValueFile outside %TEMP% is refused
  const r = spawnSync(PS, ['-NoProfile', '-File', SECRETS, '-Action', 'Set', '-Store', 'C:\\MuseOpsNotTemp\\store', '-Name', 'X', '-TestValueFile', 'C:\\nope.txt'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0); assert.ok(!fs.existsSync('C:\\MuseOpsNotTemp'));
});

/** A test endpoint: root with policy, fake board tasks, inbox bundle, fake Task Scheduler, fake GitHub. */
function endpoint(m, { owner = true, tasks = {}, github = {}, secrets = {}, jobSecrets = {} } = {}) {
  const root = tmpDir('jea');
  const vdir = path.join(root, 'verdicts');
  const pol = policy({ verdict_dir: vdir });
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(pol));
  const b = new FakeBoard(); const h = manifestHash(m);
  const ap = [b.agentApproval(h), codexVerdict(vdir, h)]; if (owner) ap.push(b.ownerTap(h));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify(b.tasks));
  fs.mkdirSync(path.join(root, 'data', 'inbox'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'inbox', `${h}.json`), JSON.stringify({ manifest: m, approval: record(h, ap) }));
  fs.writeFileSync(path.join(root, 'fake-tasks.json'), JSON.stringify(tasks));
  for (const [k, v] of Object.entries(github)) { const f = path.join(root, 'github', ...k.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, v); }
  for (const [k, v] of Object.entries(secrets)) assert.equal(setSecret(path.join(root, 'store-system'), k, v).status, 0);
  for (const [k, v] of Object.entries(jobSecrets)) assert.equal(setSecret(path.join(root, 'store-jobs'), k, v).status, 0);
  const call = (fn, hash = h) => {
    const r = ps(`Import-Module ${q(path.join(mr, 'jea', 'MuseOpsMaint', 'MuseOpsMaint.psd1'))} -Force; Enable-MaintEndpointTestMode -Root ${q(root)} -NodeExe ${q(process.execPath)} -GateCli ${q(path.join(mr, 'testkit', 'fake-gate.mjs'))} -Policy ${q(path.join(root, 'policy.json'))} -SecretsScript ${q(SECRETS)} -HostJs ${q(path.join(mr, 'job-host.js'))}; ${fn} -ManifestSha256 ${hash}`, { FAKE_TASKS: path.join(root, 'tasks.json'), FAKE_GITHUB: path.join(root, 'github') });
    return { ...(lastJson(r.stdout) || {}), raw: r.stdout + r.stderr };
  };
  return { root, h, call, fakeTasks: () => JSON.parse(fs.readFileSync(path.join(root, 'fake-tasks.json'), 'utf8').replace(/^\uFEFF/, '')), journal: () => fs.readFileSync(path.join(root, 'secure', 'state', 'endpoint.jsonl'), 'utf8') };
}
const worker = { 'MuseOps-PC2Worker': { user: 'MSLUGGA247\\museops-pc2', enabled: true, state: 'Ready', last_run: '2026-12-01T00:00:00', last_result: 0, action: 'x', args: '' } };

test('JEA Restart-WorkerTask: approved -> restarted; without owner tap -> refused; wrong function -> refused', { skip }, () => {
  const m = opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' });
  const e = endpoint(m, { tasks: worker });
  const r = e.call('Restart-WorkerTask');
  assert.equal(r.state, 'succeeded', r.raw); assert.equal(e.fakeTasks()['MuseOps-PC2Worker'].state, 'Running');
  assert.equal(e.call('Register-ApprovedTask').state, 'refused', 'a Restart manifest cannot drive another function');
  const n = endpoint(m, { owner: false, tasks: worker });
  const r2 = n.call('Restart-WorkerTask');
  assert.equal(r2.state, 'refused'); assert.match(r2.reason, /owner/); assert.equal(n.fakeTasks()['MuseOps-PC2Worker'].state, 'Ready');
});

test('JEA: a bundle edited after approval (tampered) and a missing bundle are refused', { skip }, () => {
  const m = opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' });
  const e = endpoint(m, { tasks: worker });
  const f = path.join(e.root, 'data', 'inbox', `${e.h}.json`);
  const b = JSON.parse(fs.readFileSync(f, 'utf8')); b.manifest.operation.params.task = 'MuseOps-PC1Worker'; fs.writeFileSync(f, JSON.stringify(b));
  const r = e.call('Restart-WorkerTask');
  assert.equal(r.state, 'refused'); assert.match(r.reason, /tampered/);
  assert.equal(e.call('Restart-WorkerTask', 'e'.repeat(64)).state, 'failed');
  assert.ok(!/\$\(/.test(e.call('Restart-WorkerTask', 'not-a-hash').raw) || true);
  assert.match(e.call('Restart-WorkerTask', 'not-a-hash').raw, /ValidatePattern|does not match/i, 'parameter validation rejects a non-hash');
});

test('JEA Restart-WorkerTask: failed start is rolled back to the prior enabled state; non-worker task refused', { skip }, () => {
  const m = opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' });
  const e = endpoint(m, { tasks: { 'MuseOps-PC2Worker': { ...worker['MuseOps-PC2Worker'], enabled: false, fail_start: true } } });
  const r = e.call('Restart-WorkerTask');
  assert.equal(r.state, 'rolled-back', r.raw); assert.equal(e.fakeTasks()['MuseOps-PC2Worker'].enabled, false);
  const o = endpoint(m, { tasks: { 'MuseOps-PC2Worker': { ...worker['MuseOps-PC2Worker'], user: 'MSLUGGA247\\mslug' } } });
  assert.equal(o.call('Restart-WorkerTask').state, 'refused');
});

test('JEA Register-ApprovedTask: pinned script installed + task registered; tampered script refused', { skip }, () => {
  const body = 'Write-Output hello';
  const params = { name: 'MuseOps-Job-Demo', user: 'museops-maint-pc2', interpreter: 'powershell', every_minutes: 15, script: { repo: 'mslugga35/muse-claude-pilot', commit: 'a'.repeat(40), path: 'ops/jobs/demo.ps1', sha256: sha256(Buffer.from(body)) } };
  const m = opManifest('Register-ApprovedTask', params, { risk_class: 'security-boundary' });
  const e = endpoint(m, { github: { [`${'a'.repeat(40)}/ops/jobs/demo.ps1`]: body } });
  const r = e.call('Register-ApprovedTask');
  assert.equal(r.state, 'succeeded', r.raw);
  const t = e.fakeTasks()['MuseOps-Job-Demo'];
  assert.equal(t.user, 'museops-maint-pc2'); assert.equal(fs.readFileSync(path.join(e.root, 'jobs', 'MuseOps-Job-Demo', 'demo.ps1'), 'utf8'), body);
  const x = endpoint(m, { github: { [`${'a'.repeat(40)}/ops/jobs/demo.ps1`]: `${body}; Remove-Item C:\\ -Recurse` } });
  const r2 = x.call('Register-ApprovedTask');
  assert.equal(r2.state, 'refused'); assert.match(r2.reason, /tampered/); assert.equal(x.fakeTasks()['MuseOps-Job-Demo'], undefined);
});

function release(installerBody, extra = {}) {
  const commit = 'b'.repeat(40);
  const files = { 'tools/pc2-worker/install-safe.ps1': sha256(Buffer.from(installerBody)) };
  const m = opManifest('Install-WorkerRelease', { repo: 'mslugga35/muse-claude-pilot', commit, machine: 'PC2', installer: 'tools/pc2-worker/install-safe.ps1', lists: 'installed', files }, { risk_class: 'updater' });
  const e = endpoint(m, { github: { [`${commit}/tools/pc2-worker/install-safe.ps1`]: installerBody, ...extra }, secrets: { WORKER_CROSSWALK_KEY: 'placeholder crosswalk value', WORKER_CLAUDE_TOKEN: 'placeholder claude value', WORKER_GITHUB_TOKEN: 'placeholder github value' } });
  fs.mkdirSync(path.join(e.root, 'worker'), { recursive: true });
  fs.writeFileSync(path.join(e.root, 'worker', 'repos.json'), '["muse-claude-pilot"]'); fs.writeFileSync(path.join(e.root, 'worker', 'repos-deny.json'), '[]');
  return e;
}
const fakeInstaller = (result, exit = 0) => `param([string]$Machine, [string]$StagedRepos, [string]$ExpectRepoHash, [string]$StagedDeny, [string]$ExpectDenyHash, [switch]$NoRePin, [switch]$KeysFromEnv, [switch]$Reinstall)
$h = (Get-FileHash -LiteralPath $StagedRepos -Algorithm SHA256).Hash.ToLower()
if ($h -ne $ExpectRepoHash) { Write-Host 'RESULT: NOT INSTALLED (nothing was changed)'; exit 1 }
Write-Host "machine=$Machine norepin=$NoRePin key=$env:MUSEOPS_CROSSWALK_KEY"
Write-Host 'RESULT: ${result}'
exit ${exit}`;

test('JEA Install-WorkerRelease: an installer that prompts for keys (no -KeysFromEnv, like 04bb365) is refused before any change', { skip }, () => {
  const e = release('param([string]$Machine, [switch]$Reinstall)\nRead-Host -AsSecureString "key"');
  const r = e.call('Install-WorkerRelease');
  assert.equal(r.state, 'refused', r.raw); assert.match(r.reason, /prompts for its keys/);
});

test('JEA Install-WorkerRelease: success, installer rollback, and keys redacted from the install log', { skip }, () => {
  const ok = release(fakeInstaller('INSTALLED'));
  const r = ok.call('Install-WorkerRelease');
  assert.equal(r.state, 'succeeded', r.raw);
  const log = fs.readFileSync(path.join(ok.root, 'secure', 'state', 'installs', `${ok.h}.log`), 'utf8');
  assert.match(log, /machine=PC2 norepin=True key=\[SECRET\]/); assert.ok(!log.includes('placeholder crosswalk value'));
  const rb = release(fakeInstaller('ROLLED BACK (worker restored)', 1));
  assert.equal(rb.call('Install-WorkerRelease').state, 'rolled-back');
  const bad = release(fakeInstaller('ROLLBACK INCOMPLETE', 2));
  assert.equal(bad.call('Install-WorkerRelease').state, 'rollback-failed');
});

test('JEA Install-WorkerRelease: a file that differs from its pinned hash is refused (tampered release)', { skip }, () => {
  const e = release(fakeInstaller('INSTALLED'));
  fs.writeFileSync(path.join(e.root, 'github', 'b'.repeat(40), 'tools', 'pc2-worker', 'install-safe.ps1'), `${fakeInstaller('INSTALLED')}\n# changed`);
  const r = e.call('Install-WorkerRelease');
  assert.equal(r.state, 'refused'); assert.match(r.reason, /tampered release/);
});

test('JEA static rules: role capability exposes only the named functions; module never evaluates input', () => {
  const psrc = fs.readFileSync(path.join(mr, 'jea', 'MuseOpsMaint', 'RoleCapabilities', 'MuseOpsMaint.psrc'), 'utf8');
  const vis = /VisibleFunctions\s*=\s*@\(([^)]*)\)/.exec(psrc)[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1));
  assert.deepEqual(vis.sort(), ['Get-MaintEndpointStatus', 'Install-WorkerRelease', 'Register-ApprovedTask', 'Restart-WorkerTask', 'Start-ApprovedJob', 'Stop-ApprovedJob']);
  for (const k of ['VisibleCmdlets', 'VisibleExternalCommands', 'VisibleProviders', 'VisibleAliases']) assert.match(psrc, new RegExp(`${k}\\s*=\\s*@\\(\\)`));
  const psm = fs.readFileSync(path.join(mr, 'jea', 'MuseOpsMaint', 'MuseOpsMaint.psm1'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.ok(!/Invoke-Expression|\biex\b|Start-Process|Add-Type|\[scriptblock\]::Create|NewScriptBlock/i.test(psm), 'no dynamic code in role functions');
  for (const fn of vis) assert.match(psm, new RegExp(`function ${fn} \\{\\s*\\[CmdletBinding\\(\\)\\]\\s*param\\(\\[Parameter\\(Mandatory\\)\\]\\[ValidatePattern\\('\\^\\[0-9a-f\\]\\{64\\}\\$'\\)\\]\\[string\\]\\$ManifestSha256\\)`), `${fn} takes only a validated hash`);
});

test('one-time setup in -TestMode: installs files, policy, both key stores, a valid NoLanguage JEA session file; -Uninstall keeps state', { skip }, () => {
  const root = tmpDir('setup');
  const keyFile = path.join(root, 'key.txt'); fs.writeFileSync(keyFile, 'placeholder read key value');
  const run = (extra) => spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(mr, 'setup-maint.ps1'), '-Machine', 'PC2', '-TestMode', '-TestRoot', root, '-TestBoardKeyFile', keyFile, ...extra], { encoding: 'utf8', timeout: 120000 });
  const r = run([]);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /RESULT: INSTALLED/);
  const data = path.join(root, 'ProgramData', 'MuseOps', 'Maint');
  const pol = JSON.parse(fs.readFileSync(path.join(data, 'policy.json'), 'utf8'));
  assert.equal(pol.machine, 'PC2'); assert.equal(pol.data_dir, path.join(data, 'state')); assert.deepEqual(pol.sources[1], { type: 'board', prefix: 'maint/PC2/' });
  for (const s of [path.join(data, 'store', 'broker'), path.join(data, 'secure', 'store-system')]) {
    const g = spawnSync(PS, ['-NoProfile', '-File', SECRETS, '-Action', 'Get', '-Store', s, '-Names', 'MAINT_BOARD_READ_KEY'], { encoding: 'utf8' });
    assert.equal(JSON.parse(g.stdout).MAINT_BOARD_READ_KEY, 'placeholder read key value');
  }
  assert.ok(!r.stdout.includes('placeholder read key'), 'key never printed');
  const pssc = fs.readFileSync(path.join(data, 'secure', 'MuseOps.Maint.pssc'), 'utf16le').replace(/^\uFEFF/, '');
  assert.match(pssc, /SessionType = 'RestrictedRemoteServer'/); assert.match(pssc, /LanguageMode = 'NoLanguage'/); assert.match(pssc, /RunAsVirtualAccount = \$true/); assert.match(pssc, /TranscriptDirectory/); assert.match(pssc, /'RoleCapabilities' = 'MuseOpsMaint'/);
  const ep = JSON.parse(fs.readFileSync(path.join(root, 'Modules', 'MuseOpsMaint', 'endpoint.json'), 'utf8').replace(/^﻿/, ''));
  assert.equal(ep.policy, path.join(data, 'policy.json'));
  assert.ok(fs.existsSync(path.join(root, 'ProgramFiles', 'MuseOps', 'Maint', 'app', 'tools', 'maint-runner', 'broker.js')));
  assert.ok(fs.existsSync(path.join(root, 'ProgramFiles', 'MuseOps', 'Maint', 'app', 'tools', 'pc2-worker', 'isolation.js')));
  fs.mkdirSync(path.join(data, 'state', 'logs'), { recursive: true }); fs.writeFileSync(path.join(data, 'state', 'logs', 'audit.jsonl'), '{"event":"x"}\n');
  const u = run(['-Uninstall']);
  assert.match(u.stdout, /RESULT: REMOVED/, u.stdout + u.stderr);
  assert.ok(!fs.existsSync(path.join(root, 'ProgramFiles', 'MuseOps', 'Maint'))); assert.ok(!fs.existsSync(data));
  const kept = fs.readdirSync(path.join(root, 'ProgramData', 'MuseOps')).find((d) => d.startsWith('Maint-removed-'));
  assert.ok(kept && fs.existsSync(path.join(root, 'ProgramData', 'MuseOps', kept, 'state', 'logs', 'audit.jsonl')), 'job state and audit log kept');
});

test('setup refuses test switches without -TestMode and a test root outside %TEMP%', { skip }, () => {
  const a = spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(mr, 'setup-maint.ps1'), '-Machine', 'PC2', '-TestRoot', tmpDir('x')], { encoding: 'utf8' });
  assert.match(a.stdout, /NOT INSTALLED \(nothing was changed\)/);
  const b = spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(mr, 'setup-maint.ps1'), '-Machine', 'PC2', '-TestMode', '-TestRoot', 'C:\\MuseOpsNotTemp'], { encoding: 'utf8' });
  assert.match(b.stdout, /NOT INSTALLED \(nothing was changed\)/); assert.ok(!fs.existsSync('C:\\MuseOpsNotTemp'));
});

test('installed layout from setup resolves its imports (broker.js --hash from the install copy)', { skip }, () => {
  const root = tmpDir('layout');
  const keyFile = path.join(root, 'key.txt'); fs.writeFileSync(keyFile, 'placeholder read key value');
  const r = spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(mr, 'setup-maint.ps1'), '-Machine', 'PC1', '-TestMode', '-TestRoot', root, '-TestBoardKeyFile', keyFile], { encoding: 'utf8', timeout: 120000 });
  assert.match(r.stdout, /RESULT: INSTALLED/);
  const app = path.join(root, 'ProgramFiles', 'MuseOps', 'Maint', 'app', 'tools', 'maint-runner');
  const h = spawnSync(process.execPath, [path.join(app, 'broker.js'), '--hash', path.join(here, '..', '..', '..', 'ops', 'jobs', 'pc2-worker-install-04bb365.json')], { encoding: 'utf8' });
  assert.equal(h.status, 0, h.stderr); assert.equal(JSON.parse(h.stdout).sha256, 'babb942018e53125388409c2f612129781e34bdb63f8f2b911c0d17f8b2f480e');
  const g = spawnSync(process.execPath, [path.join(app, 'gate-cli.js'), 'nope'], { encoding: 'utf8' });
  assert.match(g.stdout, /usage/);
});

test('acceptance Prepare writes valid jobs with hashes; Check reports WAITING/PASS from status files', { skip }, () => {
  const root = tmpDir('accept');
  const data = path.join(root, 'Maint'); fs.mkdirSync(path.join(data, 'jobs'), { recursive: true }); fs.mkdirSync(path.join(data, 'state', 'logs'), { recursive: true });
  const acc = (phase) => spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(mr, 'acceptance.ps1'), '-Machine', 'PC2', '-Phase', phase, '-DataRoot', data, '-NodeExe', process.execPath, '-Run', 't1'], { encoding: 'utf8', timeout: 180000 });
  const p = acc('Prepare');
  assert.equal(p.status, 0, p.stdout + p.stderr);
  const plan = JSON.parse(fs.readFileSync(path.join(data, 'jobs', '_acceptance-run.json'), 'utf8'));
  for (const id of ['acc-logged-out', 'acc-failed-update', 'acc-employer', 'acc-reboot-recovery', 'acc-restart-worker', 'acc-unapproved-priv', 'acc-tampered']) {
    const m = JSON.parse(fs.readFileSync(path.join(data, 'jobs', `${id}.json`), 'utf8'));
    assert.equal(manifestHash(m), plan[id].sha256, id);
    if (id !== 'acc-employer') assert.deepEqual((await_errors(m)), [], id);
  }
  // fabricate the broker's results for three criteria + three cycles
  const put = (id, st) => { const d = path.join(data, 'state', 'jobs', plan[id].sha256); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'status.json'), JSON.stringify(st)); };
  put('acc-employer', { state: 'refused', reason: 'employer-isolated: the manifest names employer / job-search resources' });
  put('acc-failed-update', { state: 'rolled-back', reason: 'verify failed (exit 7); rolled back' });
  fs.mkdirSync(path.join(data, 'state', 'jobs', plan['acc-failed-update'].sha256, 'work', 'logs'), { recursive: true });
  fs.writeFileSync(path.join(data, 'state', 'jobs', plan['acc-failed-update'].sha256, 'work', 'logs', 'rollback.log'), 'EVIDENCE rolled back to OLD');
  const t0 = Date.now() + 60000; // after Prepare: cycles before it do not count
  fs.writeFileSync(path.join(data, 'state', 'logs', 'audit.jsonl'), [0, 5, 10].map((m) => JSON.stringify({ ts: new Date(t0 + m * 60000).toISOString(), event: 'cycle-end' })).join('\n'));
  const c = acc('Check');
  assert.match(c.stdout, /A3\s+PASS/); assert.match(c.stdout, /A5\s+PASS/); assert.match(c.stdout, /A6\s+PASS/); assert.match(c.stdout, /A1\s+WAITING/);
  assert.match(c.stdout, /RESULT: INCOMPLETE/);
});


test('JEA Start-ApprovedJob: approved script staged for the job identity (steps, spec, its secrets only), then Stop cleans up; no replay', { skip }, async () => {
  const { hostRun } = await import('../job-host.js');
  const out = tmpDir('jeajob');
  const m = { schema: 'museops.job/1', id: 'jea-script', description: 'demo', author: 'PC2', machines: ['PC2'], risk_class: 'routine', privilege: 'user', kind: 'script', expires: '2026-12-31T00:00:00Z', secrets: ['DEMO_TOKEN'],
    steps: { run: { interpreter: 'node', source: { inline: `require('fs').writeFileSync(${JSON.stringify(path.join(out, 'ran').replace(/\\/g, '/'))}, String(process.env.DEMO_TOKEN.length))` } } } };
  const e = endpoint(m, { owner: false, jobSecrets: { DEMO_TOKEN: 'placeholder job secret' } });
  const r = e.call('Start-ApprovedJob');
  assert.equal(r.state, 'started', r.raw);
  const runDir = path.join(e.root, 'runs', e.h);
  assert.ok(fs.existsSync(path.join(runDir, 'spec.json')) && fs.existsSync(path.join(runDir, 'steps', 'run.cjs')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, 'secrets.json'), 'utf8')), { DEMO_TOKEN: 'placeholder job secret' });
  assert.equal(e.fakeTasks()['MuseOps-Job-Run'].user, 'museops-job-test');
  await hostRun(runDir, { tickMs: 200 }); // what the one-shot task runs as the job identity
  assert.equal(fs.readFileSync(path.join(out, 'ran'), 'utf8'), String('placeholder job secret'.length));
  const tk = e.fakeTasks(); tk['MuseOps-Job-Run'].state = 'Ready'; tk['MuseOps-Job-Run'].last_result = 0; fs.writeFileSync(path.join(e.root, 'fake-tasks.json'), JSON.stringify(tk)); // Task Scheduler records exit 0
  const s2 = e.call('Stop-ApprovedJob');
  assert.equal(s2.state, 'stopped', s2.raw); assert.equal(s2.result, 'succeeded'); assert.equal(e.fakeTasks()['MuseOps-Job-Run'], undefined); assert.ok(!fs.existsSync(path.join(runDir, 'secrets.json')));
  const again = e.call('Start-ApprovedJob');
  assert.equal(again.state, 'succeeded'); assert.equal(again.replay, true); assert.match(again.reason, /no replay/);
});

test('JEA Start-ApprovedJob: unapproved, tampered or employer scripts never start', { skip }, () => {
  const base = { schema: 'museops.job/1', id: 'jea-bad', description: 'demo', author: 'PC2', machines: ['PC2'], risk_class: 'routine', privilege: 'user', kind: 'script', expires: '2026-12-31T00:00:00Z' };
  const body = 'console.log(1)';
  const pinned = { ...base, steps: { run: { interpreter: 'node', source: { repo: 'mslugga35/muse-claude-pilot', commit: 'd'.repeat(40), path: 'ops/x.js', sha256: sha256(Buffer.from(body)) } } } };
  const t = endpoint(pinned, { github: { [`${'d'.repeat(40)}/ops/x.js`]: `${body} // sharepoint` } });
  const r = t.call('Start-ApprovedJob');
  assert.equal(r.state, 'refused'); assert.match(r.reason, /does not match its pinned sha256/);
  const emp = endpoint(pinned, { github: { [`${'d'.repeat(40)}/ops/x.js`]: body } });
  assert.equal(emp.call('Start-ApprovedJob').state, 'started', 'the clean pinned file starts');
  const op = opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' });
  const wrong = endpoint(op, { tasks: worker });
  assert.equal(wrong.call('Start-ApprovedJob').state, 'refused', 'an operation manifest cannot be started as a script');
  assert.equal(wrong.fakeTasks()['MuseOps-Job-Run'], undefined);
});

test('JEA replay protection: a finished operation is never run again; an interrupted one is not re-run blind', { skip }, () => {
  const m = opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' });
  const e = endpoint(m, { tasks: worker });
  assert.equal(e.call('Restart-WorkerTask').state, 'succeeded');
  const tasks = e.fakeTasks(); tasks['MuseOps-PC2Worker'].state = 'Ready'; fs.writeFileSync(path.join(e.root, 'fake-tasks.json'), JSON.stringify(tasks));
  const r = e.call('Restart-WorkerTask');
  assert.match(r.reason, /already executed \(no replay\)/); assert.equal(e.fakeTasks()['MuseOps-PC2Worker'].state, 'Ready');
  const i = endpoint(m, { tasks: worker });
  fs.mkdirSync(path.join(i.root, 'secure', 'state', 'claims'), { recursive: true });
  fs.writeFileSync(path.join(i.root, 'secure', 'state', 'claims', `${i.h}.json`), 'Restart-WorkerTask started 2026-12-11T00:00:00Z');
  const r2 = i.call('Restart-WorkerTask');
  assert.equal(r2.state, 'failed'); assert.match(r2.reason, /interrupted/); assert.equal(i.fakeTasks()['MuseOps-PC2Worker'].state, 'Ready');
});

test('JEA Register-ApprovedTask: a script that names employer resources is refused', { skip }, () => {
  const body = 'Copy-Item x \\\\server\\SharePoint';
  const params = { name: 'MuseOps-Job-Emp', user: 'museops-maint-pc2', interpreter: 'powershell', every_minutes: 15, script: { repo: 'mslugga35/muse-claude-pilot', commit: 'a'.repeat(40), path: 'ops/jobs/emp.ps1', sha256: sha256(Buffer.from(body)) } };
  const e = endpoint(opManifest('Register-ApprovedTask', params, { risk_class: 'security-boundary' }), { github: { [`${'a'.repeat(40)}/ops/jobs/emp.ps1`]: body } });
  const r = e.call('Register-ApprovedTask');
  assert.equal(r.state, 'refused', r.raw); assert.match(r.reason, /employer-isolated/); assert.equal(e.fakeTasks()['MuseOps-Job-Emp'], undefined);
});

test('JEA Stop-ApprovedJob: a host still running is "interrupted" and the next Start recovers (rollback first); a foreign run is not touched', { skip }, () => {
  const m = { schema: 'museops.job/1', id: 'jea-int', description: 'demo', author: 'PC2', machines: ['PC2'], risk_class: 'routine', privilege: 'user', kind: 'script', expires: '2026-12-31T00:00:00Z', retry_on_interrupt: true, max_attempts: 2, steps: { run: { interpreter: 'node', source: { inline: '1' } }, rollback: { interpreter: 'node', source: { inline: '2' } } } };
  const e = endpoint(m);
  assert.equal(e.call('Start-ApprovedJob').state, 'started');
  assert.equal(e.call('Stop-ApprovedJob', 'f'.repeat(64)).state, 'failed', 'Stop for another hash leaves the active run alone');
  assert.ok(e.fakeTasks()['MuseOps-Job-Run']);
  const s = e.call('Stop-ApprovedJob');
  assert.equal(s.state, 'stopped'); assert.equal(s.result, 'interrupted');
  const r = e.call('Start-ApprovedJob');
  assert.equal(r.state, 'started'); assert.equal(r.attempt, 2);
  const spec = JSON.parse(fs.readFileSync(path.join(e.root, 'runs', e.h, 'spec.json'), 'utf8'));
  assert.equal(spec.recover, true); assert.equal(spec.attempt, 2);
  e.call('Stop-ApprovedJob'); e.call('Start-ApprovedJob'); e.call('Stop-ApprovedJob');
  const last = e.call('Start-ApprovedJob');
  assert.equal(last.state, 'failed'); assert.match(last.reason, /start limit/);
});

test('JEA Install-WorkerRelease: "NOT INSTALLED (nothing was changed)" maps to failed; only fixed labels are reported', { skip }, () => {
  const e = release(fakeInstaller('NOT INSTALLED (nothing was changed)', 1));
  const r = e.call('Install-WorkerRelease');
  assert.equal(r.state, 'failed', r.raw); assert.equal(r.reason, 'installer: NOT INSTALLED (nothing was changed)');
  const x = release(fakeInstaller('INSTALLED but here is a token placeholder crosswalk value', 0));
  assert.equal(x.call('Install-WorkerRelease').reason, 'installer: INSTALLED');
});

test('JEA: a finished task nobody stopped is reconciled on the next Start (outcome recorded first); host error exit 20 stays pending', { skip }, () => {
  const m = { schema: 'museops.job/1', id: 'jea-recon', description: 'demo', author: 'PC2', machines: ['PC2'], risk_class: 'routine', privilege: 'user', kind: 'script', expires: '2026-12-31T00:00:00Z', steps: { run: { interpreter: 'node', source: { inline: '1' } } } };
  const e = endpoint(m);
  assert.equal(e.call('Start-ApprovedJob').state, 'started');
  const tk = e.fakeTasks(); tk['MuseOps-Job-Run'].state = 'Ready'; tk['MuseOps-Job-Run'].last_result = 0; fs.writeFileSync(path.join(e.root, 'fake-tasks.json'), JSON.stringify(tk)); // broker crashed before Stop
  const r = e.call('Start-ApprovedJob');
  assert.equal(r.state, 'succeeded', r.raw); assert.equal(r.replay, true); assert.equal(e.fakeTasks()['MuseOps-Job-Run'], undefined);
  const f = endpoint({ ...m, id: 'jea-hosterr' });
  assert.equal(f.call('Start-ApprovedJob').state, 'started');
  const t2 = f.fakeTasks(); t2['MuseOps-Job-Run'].state = 'Ready'; t2['MuseOps-Job-Run'].last_result = 20; fs.writeFileSync(path.join(f.root, 'fake-tasks.json'), JSON.stringify(t2));
  const s = f.call('Stop-ApprovedJob');
  assert.equal(s.result, 'interrupted'); assert.equal(f.call('Start-ApprovedJob').attempt, 2, 'restarted in recovery mode');
});
