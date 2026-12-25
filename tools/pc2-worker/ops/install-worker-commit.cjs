// P0-1218 worker install (PC1 or PC2: MACHINE env, default PC1; REPO env = the muse-claude-pilot checkout) (runbook §4: "the files of one reviewed commit are copied after a verified backup, and compared with
// that commit afterwards"). Usage: node install-pc1.cjs <full commit sha> [--apply]. Without --apply: prints the plan, changes nothing.
// Needs an elevated session (ProgramData\MuseOps is admins/SYSTEM write). Rollback: node install-pc1.cjs --rollback <backup dir>.
const fs = require('fs'); const path = require('path'); const crypto = require('crypto'); const { execFileSync } = require('child_process');
const MACHINE = /^PC[12]$/.test(process.env.MACHINE || '') ? process.env.MACHINE : 'PC1';
const REPO = process.env.REPO || path.resolve(__dirname, '..', '..', '..');
const ROOT = process.env.P0_ROOT || 'C:/ProgramData/MuseOps'; // P0_ROOT: a scratch copy, for the rollback test
const TARGETS = { app: `${ROOT}/${MACHINE}/app`, tests: `${ROOT}/${MACHINE}-tests/app`, exec: `${ROOT}/${MACHINE}-exec/app` };
const TEST_FILES = ['run-suite.ps1', 'suite-runner.js', 'suite-job.ps1', 'suite-ports.cjs', 'suite-proof.ps1', 'proof-lib.ps1']; // setup-test-account.ps1:129
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { maxBuffer: 64 << 20 });
const args = process.argv.slice(2);

if (args[0] === '--rollback') {
  const bak = args[1]; if (!bak || !fs.existsSync(path.join(bak, 'MANIFEST.json'))) throw new Error('backup dir with MANIFEST.json required');
  const m = JSON.parse(fs.readFileSync(path.join(bak, 'MANIFEST.json'), 'utf8'));
  for (const e of m.files) { const src = path.join(bak, e.rel); fs.copyFileSync(src, e.target); if (sha(fs.readFileSync(e.target)) !== e.sha) throw new Error(`rollback mismatch ${e.target}`); }
  for (const t of m.added || []) if (fs.existsSync(t)) fs.renameSync(t, `${t}.removed-by-rollback`);
  console.log(`ROLLED BACK ${m.files.length} files from ${bak}`); process.exit(0);
}

const commit = args[0]; const apply = args.includes('--apply');
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('full 40-char commit sha required');
git('cat-file', '-e', `${commit}^{commit}`);
const show = (p) => git('show', `${commit}:${p}`);
const exists = (p) => { try { git('cat-file', '-e', `${commit}:${p}`); return true; } catch { return false; } };

// Transitive local imports from worker.js (ESM static imports) inside tools/.
const need = new Set(); const queue = ['tools/pc2-worker/worker.js'];
while (queue.length) {
  const p = queue.shift(); if (need.has(p)) continue; need.add(p);
  if (!p.endsWith('.js')) continue;
  const src = show(p).toString('utf8');
  for (const m of src.matchAll(/(?:import|export)[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|new URL\(\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(p), m[1] || m[2] || m[3]));
    if (exists(rel)) queue.push(rel);
  }
}
// Everything already installed stays in step (never leave a stale copy), plus the root scripts the task runs.
const plan = [];
const add = (srcRel, target) => { if (!plan.some((e) => e.target === target)) plan.push({ srcRel, target }); };
for (const p of need) {
  const sub = p.startsWith('tools/pc2-worker/') ? 'pc2-worker/' + p.slice('tools/pc2-worker/'.length) : p.startsWith('tools/wake-poller/') ? 'wake-poller/' + p.slice('tools/wake-poller/'.length) : null;
  if (sub) add(p, `${TARGETS.app}/${sub}`);
}
for (const dir of ['pc2-worker', 'wake-poller']) for (const f of fs.readdirSync(`${TARGETS.app}/${dir}`)) {
  const srcRel = `tools/${dir}/${f}`; if (exists(srcRel)) add(srcRel, `${TARGETS.app}/${dir}/${f}`); else if (!['profile.json', 'package.json'].includes(f)) console.log(`WARN installed file not in commit, left as is: ${dir}/${f}`);
}
for (const f of ['run-worker.ps1', 'worker-gate.ps1']) add(`tools/pc2-worker/${f}`, `${TARGETS.app}/${f}`);
for (const f of TEST_FILES) add(`tools/pc2-worker/${f}`, `${TARGETS.tests}/${f}`);
// The sandbox runs its own copies (PC<n>-exec/app). Left out until 2026-12-24, so a fix in exec-runner.js could be "installed" and never run (P0-1218).
// Only files that are there already; its settings (exec.json, package.json, wsl-targets.json) and claude.exe are not in the repository and stay.
if (fs.existsSync(TARGETS.exec)) for (const f of fs.readdirSync(TARGETS.exec)) if (exists(`tools/pc2-worker/${f}`)) add(`tools/pc2-worker/${f}`, `${TARGETS.exec}/${f}`);

for (const e of plan) { e.bytes = show(e.srcRel); e.newSha = sha(e.bytes); e.existed = fs.existsSync(e.target); e.oldSha = e.existed ? sha(fs.readFileSync(e.target)) : null; }
const changed = plan.filter((e) => e.newSha !== e.oldSha);
console.log(`commit ${commit}: ${plan.length} files in scope, ${changed.length} differ (${changed.filter((e) => !e.existed).length} new)`);
for (const e of changed) console.log(`  ${e.existed ? 'UPDATE' : 'ADD   '} ${e.target.replace(ROOT + '/', '')}`);
if (!apply) { console.log('DRY RUN: nothing changed. Re-run with --apply.'); process.exit(0); }

// The worker must not be mid-check, and the sandbox not mid-run: refuse while either process is alive.
const busy = process.env.P0_ROOT ? '0' : execFileSync('powershell', ['-NoProfile', '-Command', `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'MuseOps\\\\${MACHINE}(\\\\app\\\\pc2-worker\\\\worker.js|-exec\\\\app\\\\)' }).Count`], { encoding: 'utf8' }).trim();
if (busy !== '0') { console.log(`REFUSED: worker process running (${busy}); try again between checks.`); process.exit(2); }

const stamp = new Date().toISOString().replace(/[:.]/g, '-'); const bak = `${ROOT}/${MACHINE}-backup-p0-1218-${stamp}`;
const manifest = { commit, at: new Date().toISOString(), files: [], added: [] };
for (const [i, e] of changed.entries()) {
  if (e.existed) { const rel = `f${i}-${path.basename(e.target)}`; fs.mkdirSync(bak, { recursive: true }); fs.copyFileSync(e.target, path.join(bak, rel)); manifest.files.push({ rel, target: e.target, sha: e.oldSha }); }
  else manifest.added.push(e.target);
}
fs.mkdirSync(bak, { recursive: true }); fs.writeFileSync(path.join(bak, 'MANIFEST.json'), JSON.stringify(manifest, null, 1));
for (const m of manifest.files) if (sha(fs.readFileSync(path.join(bak, m.rel))) !== m.sha) throw new Error(`backup verify failed ${m.rel}: nothing installed`);
for (const e of changed) { fs.mkdirSync(path.dirname(e.target), { recursive: true }); fs.writeFileSync(`${e.target}.p0new`, e.bytes); fs.renameSync(`${e.target}.p0new`, e.target); }
const bad = plan.filter((e) => sha(fs.readFileSync(e.target)) !== e.newSha);
console.log(bad.length ? `VERIFY FAILED: ${bad.map((e) => e.target).join(', ')} -> run --rollback ${bak}` : `INSTALLED + VERIFIED: all ${plan.length} in-scope files equal commit ${commit}. Backup: ${bak}`);
process.exit(bad.length ? 1 : 0);
