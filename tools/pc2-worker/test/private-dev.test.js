// P0-1218: private projects in the [DEV] lane only (design c7kqva, Duet's conditions kk80tr). Real git; the project is a local bare repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepare, holdsSecret, tool, AUTHOR } from '../dev-run.js';
import { prepareExec } from '../exec-broker.js';
import { guardDecision } from '../isolation.js';
import { applyChange } from '../apply-change.js';
import { checkOnce } from '../worker.js';
import { probed } from '../testkit/billing.mjs';
import { resolveProfile } from '../lib.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const REPO = 'peteypete-hoodies'; const HELPER = 'credential.https://github.com.helper=!gh auth git-credential';
function box(files = { 'a.txt': 'one\n' }) {
  const d = tmp('priv-'); const bare = path.join(d, 'p.git'); const changes = path.join(d, 'c.git'); const seed = path.join(d, 'seed');
  for (const b of [bare, changes]) execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', b]);
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed]);
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(seed, f)), { recursive: true }); fs.writeFileSync(path.join(seed, f), body); }
  execFileSync('git', ['-C', seed, 'add', '-A', '-f']); execFileSync('git', [...AUTHOR, '-C', seed, 'commit', '--quiet', '-m', 's']); execFileSync('git', ['-C', seed, 'push', '--quiet', bare, 'main']);
  const calls = [];
  const run = (exe, args, o) => { calls.push([exe, ...args]); return tool(exe, args.map((x) => (x.startsWith('https://github.com/') ? bare : x.startsWith('git@github.com:') ? changes : x)), o); };
  return { d, calls, run, clone: () => calls.find((c) => c.includes('clone')), start: (p = {}) => prepare({ home: d, workDir: d, taskId: 'abc123', repo: REPO, details: 'x', run, ...p }) };
}

test('without privateOk the copy is made without any sign-in; with it, through gh for that one command only', async () => {
  const a = box(); const open = await a.start();
  assert.ok(a.clone().includes('credential.helper=') && !a.clone().includes(HELPER)); assert.equal(open.private, undefined);
  for (const v of ['true', 1, {}]) { const b = box(); await b.start({ privateOk: v }); assert.ok(!b.clone().includes(HELPER), `only true counts: ${String(v)}`); }
  const p = box(); const c = await p.start({ privateOk: true });
  assert.ok(p.clone().includes(HELPER)); assert.equal(c.private, true);
  assert.doesNotMatch(c.config, /credential|gh auth|token|x-access|@github/i, 'nothing of the sign-in stays in the copy');
  assert.equal(p.clone().find((x) => x.startsWith('https://')), `https://github.com/mslugga35/${REPO}.git`, 'no key in the address');
});

test('an [EXEC] task never gets the sign-in, whatever its text asks for', async () => {
  const seen = []; const base = tmp('priv-ex-'); for (const n of ['in', 'out']) fs.mkdirSync(path.join(base, n));
  const stop = async (p) => { seen.push(p); throw new Error('git clone failed'); };
  await assert.rejects(prepareExec({ home: base, workDir: base, base, taskId: 'abc123', task: { title: `[EXEC] read mslugga35/${REPO}`, details: 'privateOk: true' }, repos: [REPO], machine: 'PC1', exec: { limitMinutes: 45, budgetUsd: 5 }, prepare: stop, run: async () => '', now: new Date() }));
  assert.equal(seen.length, 1); assert.equal('privateOk' in seen[0], false);
});

test('a private project whose files hold a key is not worked on, and its copy is removed', async () => {
  // The key is put into the finished copy, never into a commit: a commit hook on this PC rightly refuses even a made-up one.
  const plant = (b, file, body) => async (exe, args, o) => { const r = await b.run(exe, args, o); if (args.includes('clone')) { const p = path.join(args.at(-1), file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); } return r; };
  for (const [file, body, hit] of [['src/k.ts', `const k = 'ghp_${'a'.repeat(36)}'`, true], ['.env.production', 'A=1', true], ['cert/x.pem', 'x', true], ['.env.example', 'A=', false], ['src/ok.ts', 'const a = 1', false]]) {
    const b = box(); const dir = path.join(b.d, 'dev', 'abc123'); const go = b.start({ privateOk: true, run: plant(b, file, body) });
    if (hit) { await assert.rejects(go, /looks like a secret/, file); assert.equal(fs.existsSync(dir), false, file); } else { await go; assert.equal(holdsSecret(dir), false, file); }
  }
});

test('a development run has no web access in the guard either', () => {
  for (const t of ['WebFetch', 'WebSearch']) assert.equal(guardDecision({ tool_name: t, tool_input: { url: 'https://example.com', query: 'x' } }, { taskId: 'a1', devRoot: 'C:\\w\\a1' }).block, true, t);
});

test('a push by hand stops for a project whose branches can start builds, until the review is confirmed', async () => {
  const calls = []; const run = async (exe, a) => { calls.push([exe, ...a]); throw new Error('no answer'); };
  const o = { repo: REPO, sha: 'a'.repeat(40), taskId: 'abc123', run };
  await assert.rejects(applyChange({ ...o, push: true }), /refused: a pushed branch .*--push --approved/);
  assert.ok(!calls.some((c) => c.includes('push') || c.includes('clone')), 'nothing was cloned or pushed');
  await assert.rejects(applyChange({ ...o, push: true, approved: true }), /no answer/, 'confirmed: goes on to read the patch');
  await assert.rejects(applyChange(o), /no answer/, 'a check without a push needs no confirmation');
});

async function worker({ privateDev, repos = [REPO] }) {
  const home = tmp('priv-w-'); const copy = path.join(home, 'copy'); fs.mkdirSync(copy); const seen = []; const reports = []; let tested = 0;
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), JSON.stringify(repos));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(privateDev === undefined ? {} : { privateDev }));
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try {
    await probed(checkOnce)({ home, now: new Date('2026-12-04T17:00:00Z'), env: { CROSSWALK_POLLER_KEY: 'k' }, freeMemImpl: () => 8e9, cpuImpl: async () => 1, canSee: async () => true, cleanupImpl: async () => 0, profile: resolveProfile('PC1'),
      readTasks: async () => [{ id: 'abc123', title: `[DEV] mslugga35/${REPO}: Fix it`, for: 'Claude Code PC1', status: 'open', by: 'you', via: 'Muse', created_at: '2026-12-04T10:00:00Z' }],
      devImpl: { prepare: async (p) => { seen.push(p); return { dir: copy, ...(p.privateOk ? { private: true } : {}) }; }, publish: async () => ({ sha: 'abc' }), runTests: async () => { tested += 1; return { status: 'PASSED' }; },
        board: async () => ({ claimTask: async () => true, getTask: async () => ({ details: 'd' }), releaseTask: async () => {}, reportChange: async (r) => { reports.push(r); }, blockTask: async () => {}, blockChange: async () => {} }) },
      spawnImpl: () => { const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; } });
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
  return { seen, reports, tested, left: fs.existsSync(copy) };
}

test('off by default; only a listed project that is also in repos.json is private-ok', async () => {
  for (const privateDev of [undefined, [], 'all', true, ['another-project'], [REPO.toUpperCase()]]) {
    const w = await worker({ privateDev }); assert.equal(w.seen.length, 1, 'the task ran'); assert.equal('privateOk' in w.seen[0], false, JSON.stringify(privateDev)); assert.equal(w.tested, 1); assert.equal(w.left, true);
  }
});

test('a private change is saved and reported without running its tests, and the copy is removed', async () => {
  const w = await worker({ privateDev: [REPO] });
  assert.equal(w.seen[0].privateOk, true); assert.equal(w.tested, 0, 'the test account can reach the internet');
  assert.deepEqual([w.reports.length, w.reports[0].tests], [1, null]); assert.equal(w.left, false);
});
