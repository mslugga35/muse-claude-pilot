// P0-1218 Phase B, broker side (docs/architecture/EXEC-CONTRACT.md): the job, the result checks, publishing, the outbox entry, triage and
// the whole checkOnce path for an [EXEC] task. Fakes only: no network, no real schtasks, git or board.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareExec, readExecResult, validateExecResult, runExec, writeExecOutbox, execOutboxDir, execRepo, EXEC_LIMITS } from '../exec-broker.js';
import { publishResults } from '../dev-run.js';
import { parseOutbox } from '../isolation.js';
import { resolveProfile } from '../lib.js';
import { checkOnce, runNotices } from '../worker.js';
import { Crosswalk } from '../../wake-poller/poller.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'exec-'));
const ID = 'abc123'; const NONCE = 'f'.repeat(32); const SHA = 'a'.repeat(40); const PSHA = 'b'.repeat(40);
const EXEC = { enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC1-exec', task: 'MuseOps-PC1Exec', limitMinutes: 45, budgetUsd: 5 };
const SECRET = ['gh', 'p_', 'Q'.repeat(36)].join(''); // a key shape, built at run time
const sandbox = () => { const base = tmp(); fs.mkdirSync(path.join(base, 'in')); fs.mkdirSync(path.join(base, 'out')); return base; };
/** What the sandbox runner writes: out\<id>\ first, out\<id>.json last. */
function answer(base, raw, { summary, files = {}, patch, extra = {} } = {}) {
  const dir = path.join(base, 'out', raw.taskId || ID);
  if (summary !== undefined || Object.keys(files).length || patch !== undefined) fs.mkdirSync(dir, { recursive: true });
  if (summary !== undefined) fs.writeFileSync(path.join(dir, 'summary.md'), summary);
  for (const [rel, c] of Object.entries(files)) { const p = path.join(dir, 'files', ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); }
  if (patch !== undefined) fs.writeFileSync(path.join(dir, 'change.patch'), patch);
  for (const [rel, c] of Object.entries(extra)) fs.writeFileSync(path.join(dir, rel), c);
  fs.writeFileSync(path.join(base, 'out', `${raw.taskId || ID}.json`), JSON.stringify(raw));
}
const ok = (o = {}) => ({ taskId: ID, nonce: NONCE, status: 'DONE', reason: '', seconds: 12, files: [], hasPatch: false, ...o });
const PATCH = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';
/** Fake git/schtasks: records every call; checkout-index writes one file; rev-parse gives a sha; schtasks runs the fake sandbox. */
function fakeTool({ onSchtasks, emptyCheckout = false, failSchtasks = false } = {}) {
  const calls = [];
  const run = async (exe, args) => {
    calls.push([exe, ...args]);
    if (exe === 'schtasks') { if (failSchtasks) throw new Error('schtasks failed'); if (onSchtasks) await onSchtasks(); return ''; }
    const pre = args.find((a) => typeof a === 'string' && a.startsWith('--prefix='));
    if (pre && !emptyCheckout) { const d = pre.slice(9); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'README.md'), 'project'); }
    if (args.includes('rev-parse')) return `${SHA}\n`;
    return '';
  };
  return { run, calls, pushes: () => calls.filter((c) => c.includes('push')).map((c) => c.at(-1)) };
}
function fakeBoard() {
  const b = { reviews: [], results: [], triage: [], released: [] };
  Object.assign(b, {
    requestChangeReview: async (r) => { b.reviews.push(r); return { url: 'u', review: 'rev001' }; },
    requestResultsReview: async (r) => { b.results.push(r); return 'rev002'; },
    addExecTriage: async (r) => { b.triage.push(r); return 'added'; },
    releaseTask: async (id) => { b.released.push(id); },
  });
  return b;
}
const job = (repo = '') => ({ taskId: ID, nonce: NONCE, title: '[EXEC] t', details: 'd', repo, limitMinutes: 45, budgetUsd: 5, createdAt: '2026-12-18T15:00:00.000Z' });
const outbox = (home) => { try { return JSON.parse(fs.readFileSync(path.join(execOutboxDir(home), `${ID}.json`), 'utf8')); } catch { return null; } };

// ---------- the job ----------
test('job.json is written per the contract: exact fields, a 32-hex nonce, renamed from job.tmp; no src\\ when no repo is named', async () => {
  const base = sandbox(); const home = tmp(); const t = fakeTool();
  const p = await prepareExec({ home, workDir: tmp(), base, taskId: ID, task: { title: '[EXEC] write a report', details: 'no repo here' }, repos: ['x'], machine: 'PC1', exec: EXEC,
    prepare: async () => { throw new Error('no clone without a repo'); }, run: t.run, now: new Date('2026-12-18T15:00:00Z') });
  const dir = path.join(base, 'in', ID);
  assert.deepEqual(fs.readdirSync(dir), ['job.json'], 'no job.tmp left, no src');
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8'));
  assert.deepEqual(Object.keys(j), ['taskId', 'nonce', 'title', 'details', 'repo', 'limitMinutes', 'budgetUsd', 'createdAt']);
  assert.match(j.nonce, /^[0-9a-f]{32}$/);
  assert.deepEqual([j.taskId, j.title, j.details, j.repo, j.limitMinutes, j.budgetUsd, j.createdAt], [ID, '[EXEC] write a report', 'no repo here', '', 45, 5, '2026-12-18T15:00:00.000Z']);
  assert.equal(p.nonce, j.nonce); assert.equal(p.clone, null);
  const q = await prepareExec({ home, workDir: tmp(), base, taskId: ID, task: { title: '[EXEC] again' }, repos: ['x'], machine: 'PC1', exec: EXEC, prepare: async () => null, run: t.run });
  assert.notEqual(q.nonce, p.nonce, 'every job a new nonce');
});

test('src\\ only when exactly one listed repo is named: the broker\'s own clone copied by checkout-index; never an empty src\\', async () => {
  const base = sandbox(); const home = tmp(); const clones = [];
  const prepare = async (o) => { clones.push(o.repo); return { dir: path.join(tmp(), 'clone'), base: 'c0', head: `pc1/${o.taskId}`, config: '' }; };
  const t = fakeTool();
  const one = await prepareExec({ home, workDir: tmp(), base, taskId: ID, task: { title: '[EXEC] fix tests', details: 'in mslugga35/x please' }, repos: ['x', 'y'], machine: 'PC1', exec: EXEC, prepare, run: t.run });
  assert.deepEqual([clones, one.job.repo, fs.readdirSync(path.join(base, 'in', ID, 'src'))], [['x'], 'x', ['README.md']]);
  assert.ok(t.calls.some((c) => c.includes('checkout-index') && c.includes('-C')), 'files only, by git');
  const two = await prepareExec({ home, workDir: tmp(), base, taskId: ID, task: { title: '[EXEC] compare', details: 'mslugga35/x and mslugga35/y' }, repos: ['x', 'y'], machine: 'PC1', exec: EXEC, prepare, run: t.run });
  assert.deepEqual([two.job.repo, fs.existsSync(path.join(base, 'in', ID, 'src')), clones.length], ['', false, 1], 'two repos named: no copy');
  const unlisted = await prepareExec({ home, workDir: tmp(), base, taskId: ID, task: { title: '[EXEC] z', details: 'mslugga35/notlisted' }, repos: ['x'], machine: 'PC1', exec: EXEC, prepare, run: t.run });
  assert.equal(unlisted.job.repo, '');
  const empty = await prepareExec({ home, workDir: tmp(), base, taskId: ID, task: { title: '[EXEC] fix', details: 'mslugga35/x' }, repos: ['x'], machine: 'PC1', exec: EXEC, prepare, run: fakeTool({ emptyCheckout: true }).run });
  assert.deepEqual([empty.job.repo, empty.clone, fs.existsSync(path.join(base, 'in', ID, 'src'))], ['', null, false], 'an empty copy = no src at all');
  assert.equal(execRepo({ title: '[EXEC] a', details: 'mslugga35/x' }, ['x']), 'x');
});

test('no in\\ folder = exec not installed; a bad id or machine is refused before anything is written', async () => {
  const opts = { home: tmp(), workDir: tmp(), task: { title: '[EXEC] a' }, repos: [], exec: EXEC, prepare: async () => null, run: fakeTool().run };
  await assert.rejects(prepareExec({ ...opts, base: tmp(), taskId: ID, machine: 'PC1' }), /exec not installed/);
  await assert.rejects(prepareExec({ ...opts, base: sandbox(), taskId: '../x', machine: 'PC1' }), /bad exec job/);
  await assert.rejects(prepareExec({ ...opts, base: sandbox(), taskId: ID, machine: 'PC7' }), /bad exec job/);
});

// ---------- the result ----------
test('a result with another nonce answers an earlier job: not an answer yet; the matching one is', () => {
  const base = sandbox(); const f = path.join(base, 'out', `${ID}.json`);
  answer(base, ok({ nonce: '0'.repeat(32) }));
  assert.equal(readExecResult(f, { taskId: ID, nonce: NONCE }), null);
  answer(base, ok());
  assert.equal(readExecResult(f, { taskId: ID, nonce: NONCE }).status, 'DONE');
  fs.writeFileSync(f, JSON.stringify({ ...ok(), pad: 'x'.repeat(EXEC_LIMITS.result) }));
  assert.equal(readExecResult(f, { taskId: ID, nonce: NONCE }), null, 'oversized');
});

test('validation accepts a good result, the runner\'s stats and unknown fields, and failures with no output folder', () => {
  const base = sandbox();
  answer(base, ok({ files: ['report.md', 'data/t.csv'], stats: { tools: { Bash: 3, Read: 2 }, claudeSeconds: 40 }, futureField: 1 }), { summary: 'did it', files: { 'report.md': '# r', 'data/t.csv': 'a,b' } });
  const v = validateExecResult({ base, taskId: ID, nonce: NONCE, job: job(), raw: JSON.parse(fs.readFileSync(path.join(base, 'out', `${ID}.json`), 'utf8')), env: {} });
  assert.equal(v.ok, true, v.why);
  assert.deepEqual([v.summary, v.files.map((f) => f.rel).sort(), v.stats], ['did it', ['data/t.csv', 'report.md'], { toolCalls: 5, claudeSeconds: 40 }]);
  for (const status of ['FAILED', 'TIMED_OUT', 'ERROR', 'BLOCKED']) {
    const b = sandbox();
    assert.equal(validateExecResult({ base: b, taskId: ID, nonce: NONCE, job: job(), raw: ok({ status, reason: status === 'BLOCKED' ? 'needs: (not stated)' : 'x' }), env: {} }).ok, true, status);
  }
  const p = sandbox(); answer(p, ok({ hasPatch: true }), { patch: PATCH });
  assert.equal(validateExecResult({ base: p, taskId: ID, nonce: NONCE, job: job('x'), raw: ok({ hasPatch: true }), env: {} }).patch, PATCH);
});

const REJECTS = [
  ['wrong nonce', ok({ nonce: '1'.repeat(32) }), {}],
  ['wrong task', ok({ taskId: 'zzz999' }), {}],
  ['unknown status', ok({ status: 'MAYBE' }), {}],
  ['reason too long', ok({ reason: 'x'.repeat(201) }), {}],
  ['reason not text', ok({ reason: 5 }), {}],
  ['seconds missing', ok({ seconds: undefined }), {}],
  ['files not a list', ok({ files: 'a.md' }), {}],
  ['too many listed', ok({ files: Array.from({ length: 61 }, (_, i) => `f${i}.md`) }), {}],
  ['hasPatch not boolean', ok({ hasPatch: 'yes' }), {}],
  ['secret in the reason', ok({ status: 'FAILED', reason: `oops ${SECRET}` }), {}],
  ['output folder missing', ok({ files: ['a.md'] }), {}],
  ['unexpected entry', ok(), { summary: 's', extra: { 'run.log': 'x' } }],
  ['not a text extension', ok({ files: ['a.exe'] }), { files: { 'a.exe': 'MZ' } }],
  ['protected name', ok({ files: ['.env.md'] }), { files: { '.env.md': 'x' } }],
  ['protected folder', ok({ files: ['.github/w.yml'] }), { files: { '.github/w.yml': 'x' } }],
  ['binary content', ok({ files: ['a.txt'] }), { files: { 'a.txt': 'a\0b' } }],
  ['secret in a file', ok({ files: ['a.txt'] }), { files: { 'a.txt': `key ${SECRET}` } }],
  ['too many files', ok({ files: Array.from({ length: 60 }, (_, i) => `f${i}.md`) }), { files: Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`f${i}.md`, 'x'])) }],
  ['too large in total', ok({ files: ['a.txt', 'b.txt'] }), { files: { 'a.txt': 'x'.repeat(600 * 1024), 'b.txt': 'y'.repeat(600 * 1024) } }],
  ['a file not listed', ok({ files: ['a.md'] }), { files: { 'a.md': 'x', 'b.md': 'y' } }],
  ['a listed file missing', ok({ files: ['a.md', 'b.md'] }), { files: { 'a.md': 'x' } }],
  ['summary too large', ok(), { summary: 'x'.repeat(8 * 1024 + 1) }],
  ['secret in the summary', ok(), { summary: SECRET }],
  ['patch but hasPatch false', ok(), { summary: 's', patch: PATCH }],
  ['hasPatch but no patch', ok({ hasPatch: true }), { summary: 's' }],
  ['binary patch', ok({ hasPatch: true }), { patch: `${PATCH}GIT binary patch\nliteral 3\n` }],
  ['secret added by the patch', ok({ hasPatch: true }), { patch: `${PATCH}+${SECRET}\n` }],
];
for (const [why, raw, out] of REJECTS) {
  test(`validation rejects: ${why}`, () => {
    const base = sandbox(); answer(base, raw, out);
    const v = validateExecResult({ base, taskId: ID, nonce: NONCE, job: job('x'), raw, env: {} });
    assert.equal(v.ok, false); assert.equal(typeof v.why, 'string');
  });
}
test('validation rejects a patch when the job had no src\\, and the broker\'s own keys in any file', () => {
  const base = sandbox(); answer(base, ok({ hasPatch: true }), { patch: PATCH });
  assert.equal(validateExecResult({ base, taskId: ID, nonce: NONCE, job: job(''), raw: ok({ hasPatch: true }), env: {} }).ok, false);
  const b = sandbox(); answer(b, ok({ files: ['a.md'] }), { files: { 'a.md': 'the key is board-key-value-1234' } });
  assert.equal(validateExecResult({ base: b, taskId: ID, nonce: NONCE, job: job(), raw: ok({ files: ['a.md'] }), env: { CROSSWALK_EXEC_KEY: 'board-key-value-1234' } }).ok, false);
});
test('validation rejects links anywhere in the output (lstat, never followed)', (t) => {
  const base = sandbox(); const elsewhere = tmp(); fs.writeFileSync(path.join(elsewhere, 'secret.md'), 'x');
  answer(base, ok({ files: ['a.md'] }), { files: { 'a.md': 'x' } });
  try { fs.symlinkSync(elsewhere, path.join(base, 'out', ID, 'files', 'linked'), 'junction'); } catch { t.skip('no links here'); return; }
  assert.equal(validateExecResult({ base, taskId: ID, nonce: NONCE, job: job(), raw: ok({ files: ['a.md'] }), env: {} }).ok, false);
  const b = sandbox(); fs.mkdirSync(path.join(b, 'out', 'real'), { recursive: true }); fs.symlinkSync(path.join(b, 'out', 'real'), path.join(b, 'out', ID), 'junction');
  assert.equal(validateExecResult({ base: b, taskId: ID, nonce: NONCE, job: job(), raw: ok(), env: {} }).ok, false, 'the output folder itself');
});

// ---------- publishing ----------
test('results go to results/<pc>/<id> with summary.md + files/, never to a pc[12]/<id> ref', async () => {
  const t = fakeTool(); const workDir = tmp();
  const r = await publishResults({ home: tmp(), workDir, taskId: ID, machine: 'PC1', summary: 'S', files: [{ rel: 'r.md', content: 'R' }, { rel: 'd/x.csv', content: 'a' }], run: t.run });
  assert.deepEqual([r.ref, r.sha, t.pushes()], [`results/pc1/${ID}`, SHA, [`HEAD:refs/heads/results/pc1/${ID}`]]);
  const dir = path.join(workDir, 'results', ID);
  assert.deepEqual([fs.readFileSync(path.join(dir, 'summary.md'), 'utf8'), fs.readFileSync(path.join(dir, 'files', 'r.md'), 'utf8'), fs.readFileSync(path.join(dir, 'files', 'd', 'x.csv'), 'utf8')], ['S', 'R', 'a']);
  assert.ok(t.calls.every((c) => c[0] !== 'git' || c.includes('core.hooksPath=NUL')), 'SAFE git config on every call');
  await assert.rejects(publishResults({ home: tmp(), workDir, taskId: 'ABC', machine: 'PC1', run: t.run }), /bad results request/);
  await assert.rejects(publishResults({ home: tmp(), workDir, taskId: ID, machine: 'PC3', run: t.run }), /bad results request/);
  await assert.rejects(publishResults({ home: tmp(), workDir: tmp(), taskId: ID, machine: 'PC2', files: [{ rel: '../up.md', content: 'x' }], run: t.run }), /bad results path/);
});

// ---------- one run ----------
async function exec({ raw, out = {}, repo = '', priorFailures = 0, unassigned = false, task = { title: '[EXEC] write the report', details: 'd' }, publishResult = { sha: PSHA }, clock, failSchtasks = false, stale = false } = {}) {
  const base = sandbox(); const home = tmp(); const b = fakeBoard(); const published = []; const logs = [];
  const clone = repo ? { dir: path.join(tmp(), 'clone'), base: 'c0', head: `pc1/${ID}`, config: '' } : null;
  if (clone) fs.mkdirSync(clone.dir);
  fs.mkdirSync(path.join(base, 'in', ID)); fs.writeFileSync(path.join(base, 'in', ID, 'job.json'), '{}');
  if (stale) answer(base, ok({ nonce: '0'.repeat(32), status: 'ERROR' }));
  const t = fakeTool({ failSchtasks, onSchtasks: () => { if (raw) answer(base, raw, out); } });
  const res = await runExec({ home, base, exec: EXEC, machine: 'PC1', workDir: tmp(), taskId: ID, task, prep: { nonce: NONCE, job: job(repo), clone }, priorFailures, unassigned,
    board: async () => b, publish: async (o) => { published.push(o); return publishResult; }, run: t.run, pollMs: 1, sleep: async () => {}, clock, log: (e, d) => logs.push([e, d]), env: {} });
  return { res, base, home, b, t, published, logs, entry: outbox(home), progress: JSON.parse(fs.readFileSync(path.join(home, 'exec', 'progress.json'), 'utf8')) };
}

test('DONE, results only: published to results/, outbox entry parseOutbox accepts, DONE with the link; job folder removed; progress written', async () => {
  const r = await exec({ raw: ok({ files: ['report.md'] }), out: { summary: 'the summary', files: { 'report.md': '# report' } } });
  assert.deepEqual([r.res.status, r.res.outcome, r.res.finished], ['DONE', 'EXITED_OK', 1]);
  assert.deepEqual(r.t.pushes(), [`HEAD:refs/heads/results/pc1/${ID}`]);
  assert.equal(parseOutbox(JSON.stringify(r.entry), ID).ok, true);
  assert.equal(r.entry.status, 'DONE');
  assert.match(r.entry.brief, new RegExp(`role exec.*worker-changes/tree/${SHA}`));
  assert.match(r.entry.body, /Untrusted output/); assert.match(r.entry.body, /the summary/);
  assert.deepEqual([r.b.reviews, r.b.results, r.b.triage], [[], [], []], 'no review asked, no triage');
  assert.equal(fs.existsSync(path.join(r.base, 'in', ID)), false);
  assert.deepEqual([r.progress.taskId, r.progress.step], [ID, 'ended DONE']);
  assert.ok(r.t.calls.some((c) => c[0] === 'schtasks' && c.join(' ') === 'schtasks /Run /TN \\MuseOps-PC1Exec'), 'the broker only STARTS the sandbox task');
});

test('DONE with a patch: applied to the broker\'s clone, saved by the existing dev publish on pc1/<id>, review task filed, both links in the body', async () => {
  const r = await exec({ repo: 'x', raw: ok({ hasPatch: true }), out: { summary: 's', patch: PATCH } });
  assert.equal(r.res.status, 'DONE');
  assert.ok(r.t.calls.some((c) => c.includes('apply') && c.includes('core.hooksPath=NUL')));
  assert.deepEqual([r.published.length, r.published[0].repo, r.published[0].taskId, r.published[0].title], [1, 'x', ID, 'write the report']);
  assert.deepEqual(r.t.pushes(), [`HEAD:refs/heads/results/pc1/${ID}`], 'the results push is the only one here; pc1/<id> is publish() alone');
  assert.deepEqual(r.b.reviews, [{ machine: 'PC1', taskId: ID, repo: 'x', sha: PSHA, tests: null }]);
  assert.match(r.entry.body, new RegExp(`worker-changes/blob/${PSHA}/x\\.patch`)); assert.match(r.entry.body, /Review task: rev001/);
});

test('a patch the dev publish refuses: ERROR, nothing published, nothing posted (first failure)', async () => {
  const r = await exec({ repo: 'x', raw: ok({ hasPatch: true }), out: { summary: 's', patch: PATCH }, publishResult: { refused: 'protected file changed' } });
  assert.deepEqual([r.res.status, r.res.outcome, r.t.pushes(), r.entry], ['ERROR', 'EXITED_ERROR', [], null]);
});

test('results-only task that asks for an independent review: a results review task for Muse', async () => {
  const r = await exec({ raw: ok(), out: { summary: 's' }, task: { title: '[EXEC] research', details: 'then an independent review please' } });
  assert.deepEqual(r.b.results, [{ machine: 'PC1', taskId: ID, sha: SHA }]);
  assert.match(r.entry.body, /Review task: rev002/);
});

test('BLOCKED: outbox BLOCKED with the needs: note, one Muse triage task', async () => {
  const r = await exec({ raw: ok({ status: 'BLOCKED', reason: 'needs: (not stated)' }) });
  assert.deepEqual([r.res.status, r.res.outcome, r.entry.status], ['BLOCKED', 'EXITED_OK', 'BLOCKED']);
  assert.match(r.entry.brief, /needs: \(not stated\)/);
  assert.equal(parseOutbox(JSON.stringify(r.entry), ID).ok, true);
  assert.deepEqual(r.b.triage, [{ machine: 'PC1', taskId: ID, kind: 'BLOCKED', reason: 'needs: (not stated)' }]);
  assert.deepEqual(r.t.pushes(), [], 'nothing to publish without summary or files');
  const s = await exec({ raw: ok({ status: 'BLOCKED', reason: 'owner credentials' }), out: { summary: 'partial' } });
  assert.match(s.entry.brief, /needs: owner credentials/);
  assert.deepEqual(s.t.pushes(), [`HEAD:refs/heads/results/pc1/${ID}`]);
});

test('first failure (FAILED / TIMED_OUT / ERROR): nothing posted, a shared-queue claim is given back, an assigned one is kept; no triage', async () => {
  const a = await exec({ raw: ok({ status: 'FAILED', reason: 'claude ended with an error (exit 1)' }), unassigned: true });
  assert.deepEqual([a.res.status, a.res.outcome, a.entry, a.b.released, a.b.triage, a.t.pushes()], ['FAILED', 'EXITED_ERROR', null, [ID], [], []]);
  const b = await exec({ raw: ok({ status: 'TIMED_OUT', reason: 'time limit' }), unassigned: false });
  assert.deepEqual([b.entry, b.b.released], [null, []], 'release would drop the assignee');
  assert.ok(b.logs.some(([e]) => e === 'EXEC_RETRY_LATER'));
});

test('second failure in a row: BLOCKED with the failure note and one triage task; nothing published', async () => {
  const r = await exec({ raw: ok({ status: 'ERROR', reason: 'LEFTOVERS' }), priorFailures: 1, unassigned: true });
  assert.deepEqual([r.res.outcome, r.entry.status, r.b.triage.map((x) => x.kind), r.b.released, r.t.pushes()], ['EXITED_ERROR', 'BLOCKED', ['FAILED_TWICE'], [], []]);
  assert.match(r.entry.brief, /failed twice.*ERROR, LEFTOVERS/);
  assert.equal(parseOutbox(JSON.stringify(r.entry), ID).ok, true);
});

test('a result that fails the checks is ERROR: nothing published even when the run said DONE', async () => {
  const r = await exec({ raw: ok({ files: ['a.txt'] }), out: { summary: 's', files: { 'a.txt': `x ${SECRET}` } }, priorFailures: 1 });
  assert.deepEqual([r.res.status, r.t.pushes(), r.entry.status], ['ERROR', [], 'BLOCKED']);
  assert.ok(r.logs.some(([e]) => e === 'EXEC_REJECTED'));
});

test('no answer within limit + 5 min: TIMED_OUT; a stale answer to an earlier job is not taken; schtasks failing = ERROR', async () => {
  let now = 0; const clock = () => { now += 60000; return now; };
  const r = await exec({ raw: null, clock, stale: true });
  assert.deepEqual([r.res.status, r.entry], ['TIMED_OUT', null]);
  const s = await exec({ raw: ok(), out: { summary: 's' }, stale: true });
  assert.equal(s.res.status, 'DONE', 'the answer to this job replaced the stale one');
  const f = await exec({ raw: ok(), failSchtasks: true });
  assert.equal(f.res.status, 'ERROR');
});

test('writeExecOutbox refuses an entry parseOutbox would refuse', () => {
  const home = tmp();
  assert.throws(() => writeExecOutbox(home, { taskId: ID, status: 'MAYBE', brief: 'b', body: 'x' }), /refused/);
  assert.throws(() => writeExecOutbox(home, { taskId: ID, status: 'DONE', brief: 'b', body: 'x', extra: 1 }), /refused/);
  writeExecOutbox(home, { taskId: ID, status: 'DONE', brief: 'b', body: 'x' });
  assert.deepEqual(fs.readdirSync(execOutboxDir(home)), [`${ID}.json`]);
});

// ---------- board client ----------
test('Crosswalk: one triage task per title (idempotent), fixed words; requestChangeReview keeps reportChange\'s review text and done step', async () => {
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); const writes = []; let pages = [];
  cw.taskPage = async () => ({ open: pages }); cw.fixedWrite = async (name, args) => { writes.push(args); return 'Task #rev123 added'; };
  assert.equal(await cw.addExecTriage({ machine: 'PC1', taskId: ID, kind: 'BLOCKED', reason: 'needs: <b>owner</b> login' }), 'added');
  assert.deepEqual([writes.length, writes[0].for, writes[0].title], [1, 'Muse', `[TRIAGE] PC1 exec run of ${ID} blocked`]);
  assert.doesNotMatch(writes[0].details, /[<>]/);
  pages = [{ title: `[TRIAGE] PC1 exec run of ${ID} blocked` }];
  assert.equal(await cw.addExecTriage({ machine: 'PC1', taskId: ID, kind: 'BLOCKED' }), 'exists');
  assert.equal(writes.length, 1, 'never a second one');
  await assert.rejects(cw.addExecTriage({ machine: 'PC1', taskId: ID, kind: 'OTHER' }), /bad triage/);
  writes.length = 0;
  assert.equal(await cw.reportChange({ machine: 'PC1', taskId: ID, repo: 'x', sha: PSHA, tests: null }), 'rev123');
  assert.deepEqual(writes.map((w) => w.action), ['add', 'done']);
  assert.match(writes[0].details, /^Independent review of https:\/\/github\.com\/mslugga35\/worker-changes\/blob\/b{40}\/x\.patch, written by the PC1 worker/);
  assert.match(writes[1].note, /Review task: rev123/);
  writes.length = 0;
  assert.equal(await cw.requestResultsReview({ machine: 'PC2', taskId: ID, sha: SHA }), 'rev123');
  assert.match(writes[0].details, new RegExp(`worker-changes/tree/${SHA}`));
});

test('notices of the exec role say "exec run" and carry the role; the review role\'s wording is unchanged', async () => {
  const said = []; const board = async () => ({ postNotice: async (n) => { said.push(n); return true; }, getTask: async () => ({ status: 'done' }) });
  const n = runNotices({ board, home: tmp(), machine: 'PC1', taskId: ID, startedAt: Date.now(), everyMs: 20, role: 'exec' });
  await new Promise((r) => { setTimeout(r, 70); }); n.stop();
  await n.ended({ outcome: 'EXITED_OK', status: 'DONE', seconds: 9 });
  assert.match(said.find((x) => x.kind === 'PROGRESS').text, /^exec run \(role exec\) still running after/);
  assert.equal(said.at(-1).text, 'exec run (role exec) done after 9 s; task closed');
  said.length = 0;
  const r = runNotices({ board, home: tmp(), machine: 'PC1', taskId: ID, startedAt: Date.now(), everyMs: 0 });
  await r.ended({ outcome: 'EXITED_OK', seconds: 9 });
  assert.equal(said.at(-1).text, 'run exited ok after 9 s; task closed');
});

// ---------- checkOnce, end to end ----------
async function withEnv(home, fn) {
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try { await fn(); } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
}
function rig({ execKey = 'exec-key', config = { exec: EXEC }, sandboxStatus = 'DONE' } = {}) {
  const home = tmp(); const base = sandbox();
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]'); fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const row = { id: ID, status: 'open', by: 'you', via: 'Muse', for: 'Exec Worker PC1', title: '[EXEC] write the report', details: 'Write a short report.', created_at: '2026-12-18T14:00:00Z', updated_at: '2026-12-18T14:00:00Z' };
  const boards = {}; const jobs = []; const spawned = [];
  const mk = (key) => {
    const done = new Set(); const b = { key, claims: [], notices: [], posts: [], closes: [] };
    Object.assign(b, {
      claimTask: async (id, minutes) => { b.claims.push([id, minutes]); return true; }, getTask: async (id) => ({ ...row, id, status: done.has(id) ? 'done' : 'open' }),
      postNotice: async (n) => { b.notices.push(n); return true; }, taskState: async (id) => ({ task: await b.getTask(id) }),
      postResult: async (p) => { b.posts.push(p); return true; }, closeTask: async (c) => { b.closes.push(c); done.add(c.taskId); return 'ok'; }, blockClaimed: async () => 'ok',
      requestChangeReview: async () => ({ review: '' }), requestResultsReview: async () => '', addExecTriage: async () => 'added', releaseTask: async () => {}, blockTask: async () => {},
    });
    return b;
  };
  const tool = async (exe, args) => {
    if (exe === 'schtasks') {
      const j = JSON.parse(fs.readFileSync(path.join(base, 'in', ID, 'job.json'), 'utf8')); jobs.push(j);
      answer(base, { taskId: ID, nonce: j.nonce, status: sandboxStatus, reason: sandboxStatus === 'DONE' ? '' : 'x', seconds: 30, files: ['report.md'], hasPatch: false, stats: { tools: { Write: 2 }, claudeSeconds: 25 } }, { summary: 'Report written.', files: { 'report.md': '# Report' } });
      return '';
    }
    return args.includes('rev-parse') ? `${SHA}\n` : '';
  };
  const check = () => checkOnce({ home, now: new Date('2026-12-18T15:00:00Z'), env: { CROSSWALK_POLLER_KEY: 'review-key', ...(execKey ? { CROSSWALK_EXEC_KEY: execKey } : {}) }, readTasks: async () => [row],
    freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10, canSee: async () => true, profile: resolveProfile('PC1'), postDaily: async () => false,
    devImpl: { board: async ({ key }) => (boards[key] ||= mk(key)) },
    spawnImpl: () => { spawned.push(1); throw new Error('the broker never spawns Claude for an exec task'); },
    execImpl: { prepare: (o) => prepareExec({ ...o, base }), run: (o) => runExec({ ...o, base, pollMs: 1, sleep: async () => {} }), tool } });
  return { home, base, boards, jobs, spawned, check, log: () => fs.readFileSync(path.join(home, 'worker.log'), 'utf8'), state: () => JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')) };
}

test('checkOnce: an [EXEC] task is claimed with the exec key, run in the sandbox (never by spawning Claude), published, posted and closed through the outbox', async () => {
  const r = rig();
  await withEnv(r.home, async () => {
    const res = await r.check();
    assert.deepEqual([res.outcome, res.taskId, r.spawned.length], ['EXITED_OK', ID, 0]);
    const ex = r.boards['exec-key']; const rev = r.boards['review-key'];
    assert.deepEqual(ex.claims, [[ID, EXEC.limitMinutes + 45]], 'lease = run limit + 45 min, with the exec key');
    assert.ok(!rev || rev.claims.length === 0, 'the review key never claims it');
    assert.deepEqual([r.jobs.length, r.jobs[0].title, r.jobs[0].repo, r.jobs[0].budgetUsd], [1, '[EXEC] write the report', '', 5]);
    assert.match(ex.notices.find((n) => n.kind === 'ACK').text, /exec run \(role exec\)/);
    assert.match(ex.notices.find((n) => n.kind === 'ENDED').text, /^exec run \(role exec\) done after \d+ s; task closed$/);
    assert.equal(ex.posts.length, 1); assert.match(ex.posts[0].brief, new RegExp(`^\\[HARNESS PC1\\] DONE ${ID} - exec run done \\(role exec\\)`));
    assert.deepEqual(ex.closes.map((c) => c.taskId), [ID]);
    assert.deepEqual(fs.readdirSync(execOutboxDir(r.home)).filter((f) => f.endsWith('.json')), [], 'delivered and moved to sent/');
    const run = r.state().runs.at(-1);
    assert.deepEqual([run.role, run.execStatus, run.outcome, run.finished], ['exec', 'DONE', 'EXITED_OK', 1]);
    assert.match(r.log(), /"event":"EXEC_STATS","taskId":"abc123","toolCalls":2,"claudeSeconds":25/);
  });
});

test('checkOnce: a first sandbox failure is recorded as a failed run with nothing posted; the second one blocks through the outbox', async () => {
  const r = rig({ sandboxStatus: 'FAILED' });
  await withEnv(r.home, async () => {
    assert.equal((await r.check()).outcome, 'EXITED_ERROR');
    assert.equal(r.boards['exec-key'].posts.length, 0);
    assert.match(r.log(), /EXEC_RETRY_LATER/);
    const s = r.state(); s.runs.at(-1).startedAt = '2026-12-18T00:00:00Z'; s.attempts[ID].lastAt = '2026-12-18T00:00:00.000Z'; fs.writeFileSync(path.join(r.home, 'state.json'), JSON.stringify(s));
    assert.equal((await r.check()).outcome, 'EXITED_ERROR');
    assert.equal(r.boards['exec-key'].posts.length, 1);
    assert.match(r.boards['exec-key'].posts[0].brief, /BLOCKED abc123 - exec run failed twice/);
    assert.match(r.log(), /"event":"EXEC_TRIAGE","taskId":"abc123","kind":"FAILED_TWICE"/);
  });
});

test('checkOnce: exec off (no exec key, or no valid exec object) = never claimed, refused EXEC_NOT_INSTALLED', async () => {
  for (const o of [{ execKey: '' }, { config: {} }, { config: { exec: { ...EXEC, task: 'MuseOps-PC2Exec' } } }]) {
    const r = rig(o);
    await withEnv(r.home, async () => {
      const res = await r.check();
      assert.notEqual(res.taskId, ID);
      assert.ok(!Object.values(r.boards).some((b) => b.claims.length), 'nothing claimed');
      assert.match(r.log(), /"refused":\[\{"id":"abc123","by":"you","via":"Muse","why":"EXEC_NOT_INSTALLED"\}\]/);
      assert.deepEqual(r.jobs, []);
    });
  }
});
