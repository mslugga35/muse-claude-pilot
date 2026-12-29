// Linux reference runner: maint-op (the sudoers-limited JEA analogue) in test mode, with the real verifyBundle() through the
// fake gate and a fake systemctl. Runs natively on Linux (CI) and through WSL on Windows; skipped when neither has bash+node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { manifestHash } from '../canon.js';
import { policy, opManifest, FakeBoard, codexVerdict, record, tmpDir, IS_WIN, has, hasWslBash } from '../testkit/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wsl = (p) => p.replace(/^([A-Za-z]):[\\/]/, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');
const P = (p) => (IS_WIN ? wsl(p) : p);
const nodeOk = IS_WIN ? hasWslBash() && spawnSync('wsl.exe', ['-e', 'node', '--version']).status === 0 : has('bash') && has('node');
const skip = !nodeOk ? 'needs bash + node (Linux, or WSL on Windows)' : (!IS_WIN && process.getuid?.() === 0 ? 'running as root: maint-op refuses test mode as root by design' : false);

function sh(env, args) {
  const pairs = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  const r = IS_WIN
    ? spawnSync('wsl.exe', ['-u', 'nobody', '-e', 'env', ...pairs, 'bash', P(path.join(here, '..', 'linux', 'maint-op')), ...args], { encoding: 'utf8' })
    : spawnSync('env', [...pairs, 'bash', path.join(here, '..', 'linux', 'maint-op'), ...args], { encoding: 'utf8' });
  const line = String(r.stdout).trim().split('\n').pop();
  let json = null; try { json = JSON.parse(line); } catch { /* none */ }
  return { code: r.status, json, raw: `${r.stdout}${r.stderr}` };
}

function setup({ owner = true, restartFails = false } = {}) {
  const root = tmpDir('linux');
  for (const d of ['state/inbox', 'secure', 'verdicts']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const pol = policy({ verdict_dir: path.join(root, 'verdicts'), data_dir: path.join(root, 'state') });
  // The fake gate runs under Linux node: it needs Linux paths.
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ ...pol, verdict_dir: P(path.join(root, 'verdicts')) }));
  const b = new FakeBoard();
  const m = opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' });
  const h = manifestHash(m);
  const approvals = [b.agentApproval(h), codexVerdict(path.join(root, 'verdicts'), h)];
  if (owner) approvals.push(b.ownerTap(h));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify(b.tasks));
  fs.writeFileSync(path.join(root, 'state', 'inbox', `${h}.json`), JSON.stringify({ manifest: m, approval: record(h, approvals) }));
  fs.writeFileSync(path.join(root, 'systemctl'), `#!/bin/bash\necho "$*" >> "$(dirname "$0")/systemctl.log"\ncase "$1" in\n  cat) exit 0 ;;\n  is-active) [ -f "$(dirname "$0")/active" ] && exit 0 || exit 3 ;;\n  restart) ${restartFails ? 'exit 1' : 'touch "$(dirname "$0")/active"; exit 0'} ;;\n  stop) rm -f "$(dirname "$0")/active"; exit 0 ;;\nesac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'active'), '');
  const env = { MAINT_OP_TEST_ROOT: P(root), MAINT_OP_GATE: P(path.join(here, '..', 'testkit', 'fake-gate.mjs')), MAINT_OP_SYSTEMCTL: P(path.join(root, 'systemctl')), FAKE_TASKS: P(path.join(root, 'tasks.json')), MAINT_OP_SETTLE: '0' };
  return { root, h, env, log: () => { try { return fs.readFileSync(path.join(root, 'systemctl.log'), 'utf8'); } catch { return ''; } } };
}

test('maint-op refuses anything that is not a named operation with a hash', { skip }, () => {
  const s = setup();
  for (const args of [['bash', '-c'], ['rm', s.h], ['restart-worker-task', 'nothex'], ['restart-worker-task', s.h, 'extra'], []]) {
    const r = sh(s.env, args);
    assert.equal(r.json?.state, 'refused', `${args.join(' ')}: ${r.raw}`); assert.equal(r.code, 64);
  }
  assert.equal(s.log(), '', 'systemctl never called');
});

test('maint-op re-checks approval itself: no owner tap -> refused; tampered bundle -> refused', { skip }, () => {
  const s = setup({ owner: false });
  const r = sh(s.env, ['restart-worker-task', s.h]);
  assert.equal(r.json?.state, 'refused', r.raw); assert.match(r.json.reason, /owner/);
  const s2 = setup();
  const f = path.join(s2.root, 'state', 'inbox', `${s2.h}.json`);
  const b = JSON.parse(fs.readFileSync(f, 'utf8')); b.manifest.description = 'changed'; fs.writeFileSync(f, JSON.stringify(b));
  const r2 = sh(s2.env, ['restart-worker-task', s2.h]);
  assert.equal(r2.json?.state, 'refused'); assert.match(r2.json.reason, /tampered/);
  assert.equal(s.log() + s2.log(), '');
});

test('maint-op runs the approved named operation; a failed restart is rolled back', { skip }, () => {
  const s = setup();
  const r = sh(s.env, ['restart-worker-task', s.h]);
  assert.equal(r.json?.state, 'succeeded', r.raw); assert.match(s.log(), /restart museops-worker\.service/);
  const f = setup({ restartFails: true });
  const r2 = sh(f.env, ['restart-worker-task', f.h]);
  assert.equal(r2.json?.state, 'rolled-back', r2.raw);
});

test('maint-op: operations not implemented on Linux fail closed', { skip }, () => {
  const s = setup();
  const r = sh(s.env, ['install-worker-release', s.h]);
  assert.equal(r.json?.state, 'refused'); // the bundle is a Restart-WorkerTask manifest: the gate refuses the mismatch first
});

test('systemd + sudoers reference files say what they must', () => {
  const dir = path.join(here, '..', 'linux');
  const sudo = fs.readFileSync(path.join(dir, 'sudoers-museops-maint'), 'utf8');
  const rules = sudo.split('\n').filter((l) => l.trim() && !l.startsWith('#'));
  assert.deepEqual(rules.filter((l) => /NOPASSWD/.test(l)), ['museops-maint ALL=(root) NOPASSWD: /opt/museops/maint/bin/maint-op']);
  assert.ok(!/ALL\s*$|\*|\/bin\/(ba)?sh/.test(rules.join('\n')), 'no wildcard or shell in sudoers');
  assert.match(sudo, /env_reset/);
  const timer = fs.readFileSync(path.join(dir, 'museops-maint.timer'), 'utf8');
  assert.match(timer, /OnBootSec=/); assert.match(timer, /OnUnitActiveSec=5min/); assert.match(timer, /Persistent=true/);
  const svc = fs.readFileSync(path.join(dir, 'museops-maint.service'), 'utf8');
  assert.match(svc, /User=museops-maint/); assert.match(svc, /broker\.js --cycle --config/);
});

test('maint-op test mode is refused as root (WSL root)', { skip: (!IS_WIN || !nodeOk) && 'Windows + WSL only (CI runs as a normal user)' }, () => {
  const s = setup();
  const pairs = Object.entries(s.env).map(([k, v]) => `${k}=${v}`);
  const r = spawnSync('wsl.exe', ['-u', 'root', '-e', 'env', ...pairs, 'bash', P(path.join(here, '..', 'linux', 'maint-op')), 'restart-worker-task', s.h], { encoding: 'utf8' });
  assert.match(String(r.stdout), /test mode is refused as root/);
  assert.equal(s.log(), '');
});
