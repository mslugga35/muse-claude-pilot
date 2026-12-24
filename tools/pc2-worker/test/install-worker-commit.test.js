// The installer for one reviewed commit: worker folder AND sandbox folder, settings untouched, rollback gives back every byte.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = path.join(REPO, 'tools', 'pc2-worker', 'ops', 'install-worker-commit.cjs');
const HEAD = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const inCommit = (f) => execFileSync('git', ['-C', REPO, 'show', `${HEAD}:tools/pc2-worker/${f}`], { maxBuffer: 64 << 20 });

function root() {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'inst-'));
  const put = (p, t) => { fs.mkdirSync(path.dirname(path.join(r, p)), { recursive: true }); fs.writeFileSync(path.join(r, p), t); };
  put('PC2/app/pc2-worker/worker.js', 'old worker'); put('PC2/app/wake-poller/lib.js', 'old lib'); put('PC2-tests/app/suite-runner.js', 'old suite');
  put('PC2-exec/app/exec-runner.js', 'old runner'); put('PC2-exec/app/exec.json', '{"limitMinutes":45,"budgetUsd":5}'); put('PC2-exec/app/claude.exe', 'binary');
  return { r, run: (...a) => execFileSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8', env: { ...process.env, P0_ROOT: r, MACHINE: 'PC2', REPO }, stdio: ['ignore', 'pipe', 'ignore'] }), read: (p) => fs.readFileSync(path.join(r, p)) };
}

test('dry run changes nothing and names the sandbox file; --apply updates it; settings and claude.exe stay; rollback restores', () => {
  const x = root();
  assert.match(x.run(HEAD), /UPDATE PC2-exec\/app\/exec-runner\.js[\s\S]*DRY RUN/);
  assert.equal(String(x.read('PC2-exec/app/exec-runner.js')), 'old runner');
  const out = x.run(HEAD, '--apply');
  assert.match(out, /INSTALLED \+ VERIFIED/);
  assert.deepEqual(x.read('PC2-exec/app/exec-runner.js'), inCommit('exec-runner.js'));
  assert.deepEqual(x.read('PC2/app/pc2-worker/worker.js'), inCommit('worker.js'));
  assert.equal(String(x.read('PC2-exec/app/exec.json')), '{"limitMinutes":45,"budgetUsd":5}'); assert.equal(String(x.read('PC2-exec/app/claude.exe')), 'binary');
  assert.deepEqual(fs.readdirSync(path.join(x.r, 'PC2-exec', 'app')).sort(), ['claude.exe', 'exec-runner.js', 'exec.json'], 'only files that were there already');
  assert.match(x.run('--rollback', /Backup: (.+)/.exec(out)[1].trim()), /ROLLED BACK/);
  assert.equal(String(x.read('PC2-exec/app/exec-runner.js')), 'old runner'); assert.equal(String(x.read('PC2/app/pc2-worker/worker.js')), 'old worker');
});

test('a PC without a sandbox still installs', () => {
  const x = root(); fs.renameSync(path.join(x.r, 'PC2-exec'), path.join(x.r, 'gone'));
  assert.match(x.run(HEAD, '--apply'), /INSTALLED \+ VERIFIED/); assert.equal(fs.existsSync(path.join(x.r, 'PC2-exec')), false);
});
