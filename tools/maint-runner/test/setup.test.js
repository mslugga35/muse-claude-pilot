// One-time setup v2 in -TestMode (temp folders only: no account, no ACL change, no task). Findings H2 (owner key required),
// M3 (no remoting endpoint), M5 (employer DENY planned), and the pinned file shapes the host loads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadAllowedSigners } from '../trust.js';
import { policyProblems } from '../production.js';
import { tmpDir, IS_WIN, KEYGEN } from '../testkit/helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SETUP = path.join(HERE, '..', 'setup-runner.ps1');
const skip = IS_WIN && fs.existsSync(KEYGEN) ? false : 'Windows PowerShell 5.1 + OpenSSH only';

function pub(dir, n) {
  spawnSync(KEYGEN, ['-q', '-t', 'ed25519', '-N', '', '-C', n, '-f', path.join(dir, n)]);
  return fs.readFileSync(path.join(dir, `${n}.pub`), 'utf8').trim();
}
/** The post-check inputs (N8): a stand-in drift checker and settings file, outside the test root. */
function postCheckArgs() {
  const d = tmpDir('pcin');
  fs.writeFileSync(path.join(d, 'drift.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(d, 'cfg.json'), JSON.stringify({ permissions: { defaultMode: ['bypass', 'Permissions'].join('') } }));
  return `-DriftScript '${path.join(d, 'drift.mjs')}' -ClaudeSettingsFiles @('${path.join(d, 'cfg.json')}') -ProtectedFiles @('${path.join(d, 'pin.json')}')`;
}
function setup(root, args, { machine = 'PC2', postCheck = true } = {}) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    `& '${SETUP}' -Machine ${machine} -TestMode -TestRoot '${root}' -NodeExe '${process.execPath}' ${postCheck ? postCheckArgs() : ''} ${args}`], { encoding: 'utf8', timeout: 120000 });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

test('M3: setup opens no remoting endpoint and touches no Claude configuration (static)', () => {
  const t = fs.readFileSync(SETUP, 'utf8').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  for (const re of [/Enable-PSRemoting/i, /PSSessionConfiguration/i, /WSMan/i, /Set-Service\s+WinRM/i, /-SkipNetworkProfileCheck/i]) assert.ok(!re.test(t), `setup uses ${re}`);
});

test('H2: setup refuses to install without the owner\'s public key, with too few reviewer keys, or with a reused key', { skip }, () => {
  const k = tmpDir('setupkeys');
  const [o, a, b] = ['museops-owner', 'reviewer-pc1', 'reviewer-pc2'].map((n) => pub(k, n));
  const r1 = setup(tmpDir('s1'), `-ReviewerKeys @{ 'reviewer-pc1' = '${a}'; 'reviewer-pc2' = '${b}' }`);
  assert.equal(r1.code, 1); assert.match(r1.out, /-OwnerPublicKey is required/); assert.match(r1.out, /NOT INSTALLED \(nothing was changed\)/);
  const r2 = setup(tmpDir('s2'), `-OwnerPublicKey '${o}' -ReviewerKeys @{ 'reviewer-pc1' = '${a}' }`);
  assert.match(r2.out, /needs at least 2 reviewer keys/);
  const r3 = setup(tmpDir('s3'), `-OwnerPublicKey '${o}' -ReviewerKeys @{ 'reviewer-pc1' = '${o}'; 'reviewer-pc2' = '${b}' }`);
  assert.match(r3.out, /every key must be different/);
  const r4 = setup(tmpDir('s4'), `-OwnerPublicKey 'ssh-rsa AAAAB3Nza' -ReviewerKeys @{ 'reviewer-pc1' = '${a}'; 'reviewer-pc2' = '${b}' }`);
  assert.match(r4.out, /-OwnerPublicKey is required/);
  fs.rmSync(k, { recursive: true, force: true });
});

test('setup -TestMode: pins allowed_signers + a valid policy, plans employer DENY ACEs and the SYSTEM task; -Uninstall removes it', { skip }, () => {
  const k = tmpDir('setupkeys');
  const [o, a, b] = ['museops-owner', 'reviewer-pc1', 'reviewer-pc2'].map((n) => pub(k, n));
  const root = tmpDir('s5'); const prof = path.join(root, 'profile');
  for (const d of ['SharePoint', 'wjg-forms', 'pickleball']) fs.mkdirSync(path.join(prof, d), { recursive: true });
  const r = setup(root, `-OwnerPublicKey '${o}' -ReviewerKeys @{ 'reviewer-pc1' = '${a}'; 'reviewer-pc2' = '${b}' } -TestProfile '${prof}'`);
  assert.equal(r.code, 0, r.out); assert.match(r.out, /RESULT: INSTALLED/);
  const data = path.join(root, 'ProgramData', 'MuseOps', 'Runner');
  const signers = loadAllowedSigners(path.join(data, 'trust', 'allowed_signers'));
  assert.deepEqual(signers.map((e) => e.principal).sort(), ['museops-owner', 'reviewer-pc1', 'reviewer-pc2']);
  const policy = JSON.parse(fs.readFileSync(path.join(data, 'trust', 'policy.json'), 'utf8'));
  assert.deepEqual(policyProblems(policy), []);
  assert.equal(policy.reviewers_required, 1);
  const plan = JSON.parse(fs.readFileSync(path.join(data, 'setup-plan.json'), 'utf8'));
  assert.deepEqual(plan.employer_roots.map((p) => path.basename(p)).sort(), ['SharePoint', 'wjg-forms']);
  for (const root_ of plan.employer_roots) assert.ok(plan.plan.some((l) => l.includes(root_) && l.includes(`/deny *${plan.job_sid}:(OI)(CI)F`)), root_);
  assert.ok(plan.plan.some((l) => /^task MuseOps-ZZTEST-Runner-PC2 SYSTEM: .*host\.js" --cycle --config/.test(l)));
  assert.ok(plan.plan.some((l) => l.includes(path.join(data, 'secure')) && l.includes('/inheritance:r') && !/S-1-5-21-/.test(l.split('/grant:r')[1] || '')), 'secure\\ is Administrators + SYSTEM only');
  const u = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `& '${SETUP}' -Machine PC2 -TestMode -TestRoot '${root}' -Uninstall`], { encoding: 'utf8' });
  assert.match(u.stdout, /RESULT: REMOVED/);
  assert.equal(fs.existsSync(path.join(data, 'trust')), false);
  fs.rmSync(k, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true });
});

test('C29: a pre-existing node_modules guard is refused, never adopted', { skip }, () => {
  const k = tmpDir('setupkeys');
  const [o, a, b] = ['museops-owner', 'reviewer-pc1', 'reviewer-pc2'].map((n) => pub(k, n));
  const root = tmpDir('s6');
  fs.mkdirSync(path.join(root, 'node_modules', 'planted'), { recursive: true });
  const r = setup(root, `-OwnerPublicKey '${o}' -ReviewerKeys @{ 'reviewer-pc1' = '${a}'; 'reviewer-pc2' = '${b}' }`);
  assert.equal(r.code, 1); assert.match(r.out, /node_modules already exists; it is not adopted/);
  fs.rmSync(k, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true });
});

test('C30: every DACL setup changes that it did not create is saved first (one code path: Add-EmployerDeny)', () => {
  const t = fs.readFileSync(SETUP, 'utf8');
  const denies = t.split('\n').filter((l) => /'\/deny'/.test(l));
  assert.equal(denies.length, 1, 'exactly one /deny call site');
  const fn = t.slice(t.indexOf('function Add-EmployerDeny'), t.indexOf('$script:denyN = 0'));
  assert.ok(fn.indexOf("'/save'") > 0 && fn.indexOf("'/save'") < fn.indexOf("'/deny'"), 'the DACL is saved before the deny');
  assert.ok(fn.includes('$rec.employer +=') && fn.indexOf('$rec.employer +=') < fn.indexOf("'/deny'"), 'and recorded for undo before the change');
  assert.ok(!/Invoke-Icacls @\(\$x, '\/deny'/.test(t), 'children go through Add-EmployerDeny too');
});

test('N1: every module the host loads is in APP_FILES (trust-file check) and in setup\'s copy list', async () => {
  const { APP_FILES } = await import('../production.js');
  const dir = path.join(HERE, '..');
  const seen = new Set(); const todo = ['host.js', 'production.js', 'step-shim.js'];
  while (todo.length) {
    const f = todo.pop(); if (seen.has(f)) continue; seen.add(f);
    for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/from '(\.{1,2}\/[^']+)'/g)) todo.push(path.normalize(path.join(path.dirname(f), m[1])));
  }
  const setupText = fs.readFileSync(SETUP, 'utf8');
  for (const f of seen) {
    assert.ok(APP_FILES.map((x) => path.normalize(x)).includes(f), `${f} is loaded by the host but not ACL-checked (APP_FILES)`);
    const rel = f.startsWith('..') ? f.replace(/^\.\.[\\/]/, '') : `maint-runner\\${f}`;
    assert.ok(setupText.includes(`'${rel.replace(/\//g, '\\')}'`), `${rel} is loaded by the host but setup does not copy it`);
  }
  assert.ok(seen.has('policy.js') && seen.has('postcheck.js'));
});

test('N9: no PC1/PC2 allowlist anywhere in the runner (hosts are names in the policy)', () => {
  const dir = path.join(HERE, '..');
  for (const f of fs.readdirSync(dir).filter((x) => /\.(js|ps1)$/.test(x))) {
    const t = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const re of [/ValidateSet\([^)]*PC1/i, /pc\[12\]/i, /-notin\s+'PC1'/i]) assert.ok(!re.test(t), `${f} has ${re}`);
  }
});

test('N5 + N9: a host named BUILD-07; a signing key must bind to a pinned key, be owner-only, and cover this host\'s reviewers', { skip }, () => {
  const k = tmpDir('setupkeys');
  const [o, a, b] = ['museops-owner', 'reviewer-pc1', 'reviewer-b07'].map((n) => pub(k, n));
  pub(k, 'stranger'); // a key file whose .pub is not pinned
  const sp = path.join(k, 'standing.json');
  fs.writeFileSync(sp, JSON.stringify({ reviewers: { 'reviewer-b07': { identity: 'b07', host: 'BUILD-07' }, 'reviewer-pc1': { identity: 'pc1', host: 'PC1' } } }));
  fs.writeFileSync(`${sp}.sig`, 'x');
  const me = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  const r = setup(tmpDir('s7'), `-OwnerPublicKey '${o}' -ReviewerKeys @{ 'reviewer-pc1' = '${a}'; 'reviewer-b07' = '${b}' } -StandingPolicyFile '${sp}' -SigningKeys @{ '${path.join(k, 'stranger')}' = '${me}' }`, { machine: 'BUILD-07' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /stranger : its public key is not one of the pinned keys/);
  assert.match(r.out, /reviewer reviewer-b07 signs on BUILD-07: list its private key/);
  assert.doesNotMatch(r.out, /-Machine|ValidatePattern|Cannot validate/);
  const r2 = setup(tmpDir('s8'), `-OwnerPublicKey '${o}' -ReviewerKeys @{ 'reviewer-pc1' = '${a}'; 'reviewer-b07' = '${b}' } -StandingPolicyFile '${sp}' -SigningKeys @{ '${path.join(k, 'reviewer-b07')}' = '${me}' }`, { machine: 'BUILD-07' });
  assert.match(r2.out, /signing key .*reviewer-b07 : UNSAFE: .*can access it/, 'a default temp-file ACL lets others read it: refused');
  assert.doesNotMatch(r2.out, /signs on BUILD-07/, 'bound: the challenge (sign a nonce, verify against the pinned key) passed');
  // a private key whose .pub was swapped for a pinned key: the challenge fails, it is never bound
  const fake = path.join(k, 'impostor'); pub(k, 'impostor'); fs.writeFileSync(`${fake}.pub`, `${b}\n`);
  const r3 = setup(tmpDir('s9'), `-OwnerPublicKey '${o}' -ReviewerKeys @{ 'reviewer-pc1' = '${a}'; 'reviewer-b07' = '${b}' } -StandingPolicyFile '${sp}' -SigningKeys @{ '${fake}' = '${me}' }`, { machine: 'BUILD-07' });
  assert.equal(r3.code, 1); assert.match(r3.out, /impostor : the private key does not prove possession of the pinned key for reviewer-b07/);
  assert.match(r3.out, /reviewer reviewer-b07 signs on BUILD-07/, 'not bound');
  // K5: a PUBLIC key handed over as the key file (ssh-keygen would ask the agent) is refused: only a private key file proves
  const pubOnly = path.join(k, 'pubonly'); fs.writeFileSync(pubOnly, `${b}\n`); fs.writeFileSync(`${pubOnly}.pub`, `${b}\n`);
  const r4 = setup(tmpDir('s10'), `-OwnerPublicKey '${o}' -ReviewerKeys @{ 'reviewer-pc1' = '${a}'; 'reviewer-b07' = '${b}' } -StandingPolicyFile '${sp}' -SigningKeys @{ '${pubOnly}' = '${me}' }`, { machine: 'BUILD-07' });
  assert.match(r4.out, /pubonly : the private key does not prove possession/);
  fs.rmSync(k, { recursive: true, force: true });
});

test('N1: the host and production modules load from a tree built ONLY from setup\'s copy list', async () => {
  const m = /\$need = @\(([^)]*)\)/.exec(fs.readFileSync(SETUP, 'utf8'));
  const need = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1].replace(/\\/g, '/'));
  const app = tmpDir('apptree');
  for (const f of need) { const dst = path.join(app, 'tools', f); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(HERE, '..', '..', f), dst); }
  fs.writeFileSync(path.join(app, 'package.json'), '{ "type": "module", "private": true }');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL(`file:///${path.join(app, 'tools', 'maint-runner', 'production.js').replace(/\\/g, '/')}`).href)});console.log('loaded');`], { encoding: 'utf8', cwd: app });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /loaded/);
  fs.rmSync(app, { recursive: true, force: true });
});
