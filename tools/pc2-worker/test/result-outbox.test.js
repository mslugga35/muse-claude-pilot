// Result outbox (owner v137): a run writes its result to <home>\outbox\<taskId>.json; the worker posts it, retries a failed post with the
// same key, and never runs the task again because a post failed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveProfile, runPrompt } from '../lib.js';
import { guardDecision } from '../isolation.js';
import { checkOnce, deliverOutbox, pendingOutbox, resultKey, outboxDir, ensureOutbox, reviewToolArgs, writeIsolationSettings } from '../worker.js';

const T0 = Date.parse('2026-12-16T15:00:00Z');
const at = (m) => new Date(T0 + m * 60000);
const row = (id) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: `Check item ${id}`, details: 'Read only.', created_at: '2026-12-16T14:30:00Z', updated_at: '2026-12-16T14:30:00Z' });
const result = (id, o = {}) => ({ taskId: id, status: 'DONE', brief: `[HARNESS PC1] DONE ${id} - all good`, body: 'Evidence: nothing found.', runId: '1', claimToken: '2026-12-16T14:59:00.000+00:00', ...o });
const put = (home, id, e) => { fs.mkdirSync(outboxDir(home), { recursive: true }); fs.writeFileSync(path.join(outboxDir(home), `${id}.json`), typeof e === 'string' ? e : JSON.stringify(e)); };
const files = (home, sub = '') => { try { return fs.readdirSync(path.join(outboxDir(home), sub)).filter((f) => f.endsWith('.json')).sort(); } catch { return []; } };

function rig({ failPosts = 0 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  const posts = []; const closes = []; const ran = []; let fails = failPosts;
  const board = {
    claimTask: async () => true, getTask: async (id) => ({ id, status: 'open', claimed_at: '2026-12-16T14:59:00.000+00:00' }), postNotice: async () => true,
    postResult: async (p) => { posts.push(p); if (fails > 0) { fails -= 1; throw new Error('network down'); } return true; },
    closeTask: async (c) => { closes.push(c); return true; },
  };
  const check = (minute, rows, write) => checkOnce({ home, now: at(minute), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => rows, freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10,
    canSee: async () => true, profile: resolveProfile('PC1'), postDaily: async () => false, devImpl: { board: async () => board },
    spawnImpl: (_exe, a) => { const id = a[1].match(/task id is (\w+)/)[1]; ran.push(id); if (write) write(id, a); const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setTimeout(() => c.emit('exit', 0, null), 5); return c; } });
  return { home, board, posts, closes, ran, check, log: () => fs.readFileSync(path.join(home, 'worker.log'), 'utf8') };
}
async function withEnv(home, fn) {
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try { await fn(); } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
}

test('the post fails: the file stays, the next check posts it again with the SAME key, and the task is not run again', async () => {
  const r = rig({ failPosts: 2 });
  await withEnv(r.home, async () => {
    assert.equal((await r.check(0, [row('abc123')], (id) => put(r.home, id, result(id)))).outcome, 'EXITED_OK');
    assert.deepEqual([r.ran, r.posts.length, files(r.home)], [['abc123'], 1, ['abc123.json']], 'the run ended; its post failed; the file is kept');
    assert.match(r.log(), /"event":"OUTBOX_RETRY","taskId":"abc123"/);
    await r.check(30, [row('abc123')]); // still failing: the task is open on the board but must not run again
    assert.deepEqual([r.ran, r.posts.length, files(r.home)], [['abc123'], 2, ['abc123.json']]);
    assert.match(r.log(), /"event":"OUTBOX_HOLD"/);
    await r.check(60, [row('abc123')]); // the board is back
    assert.deepEqual(r.posts.map((p) => p.key), Array(3).fill(r.posts[0].key));
    assert.match(r.posts[0].key, /^pc1-harness-abc123-result-[0-9a-f]{8}$/);
    assert.deepEqual([files(r.home), files(r.home, 'sent').length, r.closes.length], [[], 1, 1], 'a DONE result closes the task with the claim token');
    assert.equal(r.closes[0].claim, '2026-12-16T14:59:00.000+00:00');
    assert.match(r.log(), /"event":"OUTBOX_SENT"/);
  });
});

test('the key is sha8 of task+status+brief+body: an identical re-send repeats it, a corrected body gets a new one', async () => {
  const r = rig();
  const e = result('abc123', { status: 'READY FOR REVIEW' });
  const send = async (x) => { put(r.home, 'abc123', x); await deliverOutbox({ home: r.home, board: async () => r.board, machine: 'PC1' }); };
  await send(e); await send({ ...e, runId: '2' }); await send({ ...e, body: 'Corrected evidence.' });
  const [a, b, c] = r.posts.map((p) => p.key);
  assert.equal(a, b); assert.notEqual(a, c);
  const { createHash } = await import('node:crypto');
  assert.equal(a, `pc1-harness-abc123-${'result'}-${createHash('sha256').update('abc123' + e.status + e.brief + e.body).digest('hex').slice(0, 8)}`);
  assert.equal(resultKey('PC2', e).startsWith('pc2-harness-abc123-result-'), true);
  assert.equal(r.closes.length, 0, 'READY FOR REVIEW leaves the task to the reviewer');
  assert.equal(files(r.home, 'sent').length, 3, 'three sends, three files: none overwritten');
});

test('employer text is blocked before posting and moved to blocked', async () => {
  const r = rig();
  put(r.home, 'abc123', result('abc123', { body: 'I read the SharePoint list.' }));
  put(r.home, 'def456', result('def456', { brief: '[HARNESS PC1] DONE def456 - the WJG form' }));
  put(r.home, 'ghi789', result('ghi789', { brief: '[ENDED PC1] DONE ghi789 - imitates a worker notice' }));
  await deliverOutbox({ home: r.home, board: async () => r.board, machine: 'PC1' });
  assert.deepEqual([r.posts.length, files(r.home), files(r.home, 'blocked')], [0, [], ['abc123.json', 'def456.json', 'ghi789.json']]);
  assert.equal((r.log().match(/OUTBOX_BLOCKED/g) || []).length, 3);
});

test('a corrupt file is quarantined in bad and the check goes on with the rest', async () => {
  const r = rig();
  put(r.home, 'abc123', '{"taskId": "abc123", "sta');
  put(r.home, 'def456', result('def456', { taskId: 'zzz999' })); // names another task than its file
  put(r.home, 'ghi789', result('ghi789', { status: 'FINISHED' }));
  put(r.home, 'jkl012', result('jkl012'));
  const out = await deliverOutbox({ home: r.home, board: async () => r.board, machine: 'PC1' });
  assert.deepEqual([out.sent, files(r.home, 'bad'), r.posts.map((p) => p.taskId)], [1, ['abc123.json', 'def456.json', 'ghi789.json'], ['jkl012']]);
  assert.match(r.log(), /OUTBOX_BAD/);
});

test('a pending file keeps its task from being picked; other tasks still run', async () => {
  const r = rig({ failPosts: 99 });
  put(r.home, 'abc123', result('abc123'));
  await withEnv(r.home, async () => {
    assert.deepEqual([...pendingOutbox(r.home)], ['abc123']);
    assert.equal((await r.check(0, [row('abc123'), row('def456')])).outcome, 'EXITED_OK');
    assert.deepEqual(r.ran, ['def456']);
  });
});

test('a pending file with a failing board does not stop the check from reaching the end', async () => {
  const r = rig();
  put(r.home, 'abc123', result('abc123'));
  r.board.postResult = async () => { throw new Error('x'); };
  const out = await deliverOutbox({ home: r.home, board: async () => { throw new Error('board down'); }, machine: 'PC1' });
  assert.deepEqual([out, files(r.home)], [{ sent: 0, left: 1 }, ['abc123.json']]);
});

test('guard: a run may write only <outbox>\\<its own task>.json', () => {
  const outbox = 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\abc123.json';
  const g = (tool, input, o = {}) => guardDecision(JSON.stringify({ tool_name: tool, tool_input: input }), { taskId: 'abc123', repo: 'x', outbox, ...o }).block;
  assert.equal(g('Write', { file_path: outbox, content: '{}' }), false);
  assert.equal(g('Write', { file_path: outbox.toUpperCase(), content: '{}' }), false, 'Windows paths ignore case');
  for (const p of ['C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\def456.json', 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\abc123.json.', 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\sent\\abc123.json',
    'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\..\\state.json', 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\abc123.json:x', 'C:\\Users\\w\\notes.txt', 'outbox\\abc123.json']) assert.equal(g('Write', { file_path: p, content: '{}' }), true, p);
  assert.equal(g('Edit', { file_path: outbox, old_string: 'a', new_string: 'b' }), true, 'Write only');
  assert.equal(g('Write', { file_path: outbox, content: '{}', extra: 1 }), true);
  assert.equal(g('Write', { file_path: outbox, content: '{}' }, { outbox: 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\def456.json' }), true, 'the outbox must be this task\'s own file');
  assert.equal(g('Write', { file_path: outbox, content: '{}' }, { outbox: '' }), true, 'no outbox given: no writes, as before');
  assert.equal(g('Write', { file_path: outbox, content: 'open the SharePoint list' }), true, 'employer text is still refused');
  assert.equal(g('Write', { file_path: outbox, content: '{}' }, { devRoot: 'C:\\dev\\x' }), true, 'a development run has no outbox');
  assert.equal(g('Write', { file_path: 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\guard.js', content: '' }), true);
});

test('the run is told the path, runId and claim token; the hook gets --outbox; Write is granted only with an outbox', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
  const file = path.join(ensureOutbox(home), 'abc123.json');
  assert.ok(fs.statSync(outboxDir(home)).isDirectory());
  const ob = { file, runId: '1765897200000' };
  for (const opts of [{ general: { repo: '' } }, { reviewReader: 'r.js' }]) {
    const p = runPrompt('abc123', { reviewReader: 'r.js', ...opts, held: true, claimToken: '2026-12-16T14:59:00.000+00:00', outbox: ob });
    assert.ok(p.includes(file) && p.includes('"runId": "1765897200000"') && p.includes('"claimToken": "2026-12-16T14:59:00.000+00:00"'), p);
    assert.match(p, /Never post the result yourself/);
  }
  assert.doesNotMatch(runPrompt('abc123', { reviewReader: 'r.js', general: { repo: '' } }), /outbox|Never post the result yourself/, 'without an outbox the old text');
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy' });
  try { assert.ok(JSON.parse(fs.readFileSync(writeIsolationSettings(home, 'abc123', '', 'x', '', '', [], file), 'utf8')).hooks.PreToolUse[0].hooks[0].command.endsWith(` --outbox "${file}"`)); } finally { delete process.env.CROSSWALK_WORKER_KEY; }
  assert.ok(!reviewToolArgs().join(' ').includes('Write'));
  const a = reviewToolArgs(true);
  assert.deepEqual([a[a.indexOf('--tools') + 1].split(',').at(-1), a[a.indexOf('--allowedTools') + 1].split(',').at(-1)], ['Write', 'Write']);
});

test('ensureOutbox sets the ACL once, on creation; a failure is reported and never stops the check', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
  const seen = []; const errs = [];
  ensureOutbox(home, { aclImpl: (d) => { seen.push(d); throw new Error('no icacls'); }, onAclError: (e) => errs.push(e.message) });
  ensureOutbox(home, { aclImpl: (d) => seen.push(d) });
  assert.deepEqual([seen, errs], [[outboxDir(home)], ['no icacls']]);
});
