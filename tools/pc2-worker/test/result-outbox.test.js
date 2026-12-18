// Result outbox (owner v137): a run writes its result to <home>\outbox\<taskId>.json; the worker posts it, retries a failed post with the
// same key, and never runs the task again because a post failed. The worker checks its own claim record, never what the file says.
import { probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveProfile, runPrompt, boardSkip, WORKER_VIA } from '../lib.js';
import { guardDecision } from '../isolation.js';
import { checkOnce as checkOnceGated, deliverOutbox, pendingOutbox, resultKey, composeBrief, claimLostReason, outboxDir, ensureOutbox, aclGood, reviewToolArgs, writeIsolationSettings } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)
import { Crosswalk } from '../../wake-poller/poller.js';

const T0 = Date.parse('2026-12-16T15:00:00Z');
const at = (m) => new Date(T0 + m * 60000);
const TOKEN = '2026-12-16T14:59:00.000+00:00';
const row = (id) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: `[REVIEW] mslugga35/x#1 @abcdef1 item ${id}`, details: 'Read only.', created_at: '2026-12-16T14:30:00Z', updated_at: '2026-12-16T14:30:00Z' });
const result = (id, o = {}) => ({ taskId: id, status: 'DONE', brief: 'all good', body: 'Evidence: nothing found.', ...o });
const put = (home, id, e) => { fs.mkdirSync(outboxDir(home), { recursive: true }); fs.writeFileSync(path.join(outboxDir(home), `${id}.json`), typeof e === 'string' ? e : JSON.stringify(e)); };
const files = (home, sub = '') => { try { return fs.readdirSync(path.join(outboxDir(home), sub)).filter((f) => f.endsWith('.json')).sort(); } catch { return []; } };
const seed = (home, id, rec = { claimToken: TOKEN, for: 'Claude Code PC1', startedAt: at(0).toISOString() }) => {
  fs.mkdirSync(path.join(home, 'claims'), { recursive: true }); fs.writeFileSync(path.join(home, 'claims', `${id}.json`), JSON.stringify(rec));
};

function rig({ failPosts = 0, task = {}, closeResult = 'ok' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  const posts = []; const closes = []; const blocks = []; const notices = []; const ran = []; let fails = failPosts;
  const board = {
    claimTask: async () => true, getTask: async (id) => ({ id, status: 'open', for: 'Claude Code PC1', claimed_at: TOKEN, ...task }), postNotice: async (n) => { notices.push(n); return true; },
    postResult: async (p) => { posts.push(p); if (fails > 0) { fails -= 1; throw new Error('network down'); } return true; },
    closeTask: async (c) => { closes.push(c); return closeResult; }, blockClaimed: async (c) => { blocks.push(c); return board.blockResult || 'ok'; },
    taskState: async (id) => { if (board.unreadable) throw new Error('board down'); const t = board.gone ? null : await board.getTask(id); return t ? { task: t } : { notFound: true }; },
  };
  const check = (minute, rows, write, { readTasks } = {}) => checkOnce({ home, now: at(minute), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: readTasks || (async () => rows), freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10,
    canSee: async () => true, profile: resolveProfile('PC1'), postDaily: async () => false, devImpl: { board: async () => board },
    spawnImpl: (_exe, a) => { const id = a[1].match(/task id is (\w+)/)[1]; ran.push(id); if (write) write(id, a); const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setTimeout(() => c.emit('exit', 0, null), 5); return c; } });
  const deliver = (o = {}) => deliverOutbox({ home, board: async () => board, machine: 'PC1', ensure: (h) => outboxDir(h), ...o });
  return { home, board, posts, closes, blocks, notices, ran, check, deliver, log: () => fs.readFileSync(path.join(home, 'worker.log'), 'utf8') };
}
async function withEnv(home, fn) {
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try { await fn(); } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
}

test('the post fails: the file stays, the next check posts it again with the SAME key, the task is not run again, DONE closes with the worker\'s own claim', async () => {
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
    assert.match(r.posts[0].key, /^pc1-harness-abc123-result-[0-9a-f]{16}$/);
    assert.deepEqual([files(r.home), files(r.home, 'sent').length, r.closes.length, r.closes[0].claim], [[], 1, 1, TOKEN], 'the claim is the one the worker recorded when it took the task');
    assert.match(r.log(), /"event":"OUTBOX_SENT"/);
  });
});

test('M1/M2: the worker checks its own record and the board BEFORE posting: another claim, an ended task, a changed assignee or no record = stale, nothing posted or closed', async () => {
  for (const [name, task, rec, reason] of [
    ['claim taken over', { claimed_at: '2026-12-16T15:10:00.000+00:00' }, undefined, 'CLAIM_CHANGED'],
    ['task already done', { status: 'done' }, undefined, 'TASK_NOT_OPEN'],
    ['no record', {}, null, 'NO_CLAIM_RECORD'],
    ['by name: another assignee', { claimed_at: undefined, for: 'Muse' }, { claimToken: '', for: 'Claude Code PC1', startedAt: at(0).toISOString() }, 'ASSIGNEE_CHANGED'],
    ['by name: someone claimed it since', { claimed_at: TOKEN }, { claimToken: '', for: 'Claude Code PC1', startedAt: at(0).toISOString() }, 'CLAIM_CHANGED'],
  ]) {
    const r = rig({ task });
    if (rec !== null) seed(r.home, 'abc123', rec);
    put(r.home, 'abc123', result('abc123'));
    await r.deliver();
    assert.deepEqual([r.posts.length, r.closes.length, r.blocks.length, files(r.home), files(r.home, 'stale').length], [0, 0, 0, [], 1], name);
    assert.match(r.log(), new RegExp(`"event":"OUTBOX_STALE","taskId":"abc123","reason":"${reason}"`), name);
  }
  assert.equal(claimLostReason({ status: 'open', for: 'claude code pc1' }, { claimToken: '', for: 'Claude Code PC1' }), '', 'a task assigned by name (L-044) is still held');
  // the file cannot name its own token: a runId or claimToken field is refused
  const r = rig(); seed(r.home, 'abc123'); put(r.home, 'abc123', { ...result('abc123'), claimToken: 'x' });
  await r.deliver(); assert.deepEqual([r.posts.length, r.closes.length, files(r.home, 'bad')], [0, 0, ['abc123.json']]);
});

test('M2: a close the board refuses as claim_lost is final: the file goes to stale at once', async () => {
  const r = rig({ closeResult: 'lost' }); seed(r.home, 'abc123'); put(r.home, 'abc123', result('abc123'));
  await r.deliver();
  assert.deepEqual([r.posts.length, files(r.home), files(r.home, 'stale').length], [1, [], 1]);
  assert.match(r.log(), /CLAIM_LOST_ON_FINISH/);
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' });
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'error: claim_lost, another holder' }] });
  assert.equal(await cw.blockClaimed({ taskId: 'abc123', claim: TOKEN, note: 'n' }), 'lost');
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'rate limited' }] });
  await assert.rejects(() => cw.blockClaimed({ taskId: 'abc123', note: 'n' }), /refused/);
});

test('M3: the worker composes the brief and closes or blocks the task itself; READY FOR REVIEW and BLOCKED both park the task (boardSkip)', async () => {
  const rows = (brief) => [{ author: 'you', via_number: '1111-6179-2148-1664', via: WORKER_VIA.PC1, brief, when: 'Today, Wed, Dec 16, 10:05am EST' }];
  for (const status of ['READY FOR REVIEW', 'BLOCKED', 'DONE']) {
    const r = rig(); seed(r.home, 'abc123');
    put(r.home, 'abc123', result('abc123', { status, brief: `[HARNESS PC9] DONE abc123 -   fine\n and also def456 and T-20261201-05 ` }));
    await r.deliver({ rows: [row('abc123'), row('def456')] });
    const brief = r.posts[0].brief;
    assert.equal(brief, `[HARNESS PC1] ${status} abc123 - fine and also [other task] and [task]`);
    assert.deepEqual([r.closes.length, r.blocks.length], [status === 'DONE' ? 1 : 0, status === 'BLOCKED' ? 1 : 0], status);
    if (status !== 'DONE') assert.equal(boardSkip({ id: 'abc123', title: 'x' }, rows(brief), at(5)), 'AWAITING_REVIEW', status);
  }
  assert.equal(composeBrief('PC1', { taskId: 'abc123', status: 'DONE', brief: 'x'.repeat(500) }).length <= 600, true);
});

test('M4: other open task ids come from the open rows (nothing else is passed); an unreadable board delivers nothing', async () => {
  const r = rig(); seed(r.home, 'abc123'); put(r.home, 'abc123', result('abc123', { brief: 'see def456 first' }));
  await r.deliver({ rows: [row('def456')] }); // otherIds not given
  assert.equal(r.posts[0].brief, '[HARNESS PC1] DONE abc123 - see [other task] first');
  const q = rig(); seed(q.home, 'abc123'); put(q.home, 'abc123', result('abc123'));
  await withEnv(q.home, async () => {
    const out = await q.check(0, null, null, { readTasks: async () => { throw new Error('board down'); } });
    assert.deepEqual([out.outcome, q.posts.length, files(q.home)], ['BOARD_READ_FAILED', 0, ['abc123.json']]);
  });
  const u = rig(); seed(u.home, 'abc123'); put(u.home, 'abc123', result('abc123')); u.board.unreadable = true;
  assert.equal((await u.deliver()).left, 1); assert.deepEqual([u.posts.length, files(u.home)], [0, ['abc123.json']]);
});

test('M5: the guard refuses a result file the worker would reject, with the reason, so the run can correct it', () => {
  const outbox = 'C:\\w\\outbox\\abc123.json';
  const g = (content, o = {}) => guardDecision(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: outbox, content: typeof content === 'string' ? content : JSON.stringify(content) } }), { taskId: 'abc123', repo: 'x', outbox, ...o });
  assert.equal(g(result('abc123')).block, false);
  assert.equal(g(result('abc123', { for: 'Muse' })).block, false);
  for (const [bad, why] of [['{"taskId": "abc', /not valid JSON/], [result('def456'), /taskId is not this task/], [result('abc123', { status: 'FINISHED' }), /status must be/],
    [result('abc123', { brief: 'x'.repeat(501) }), /brief is longer/], [result('abc123', { brief: '  ' }), /brief is empty/], [result('abc123', { body: 'x'.repeat(15001) }), /body is longer/],
    [{ ...result('abc123'), runId: '1' }, /unknown field/], [['x'], /not a JSON object/]]) {
    const d = g(bad); assert.equal(d.block, true, why); assert.match(d.reason, why); assert.match(d.reason, /not final/);
  }
});

test('M5: a file that still turns out unusable is reported by the worker itself (no content) and the task is blocked, not re-run in silence', async () => {
  const r = rig(); seed(r.home, 'abc123'); put(r.home, 'abc123', '{"taskId": "abc12');
  put(r.home, 'def456', result('def456', { body: 'I read the SharePoint list.' })); seed(r.home, 'def456');
  await r.deliver();
  assert.deepEqual([r.posts.length, files(r.home), files(r.home, 'bad'), files(r.home, 'blocked')], [0, [], ['abc123.json'], ['def456.json']]);
  assert.deepEqual(r.notices.map((n) => [n.kind, n.taskId, n.text]), [['ENDED', 'abc123', 'result file rejected: not valid JSON'], ['ENDED', 'def456', 'result file rejected: it breaks the worker\'s isolation or post rules']]);
  assert.equal(r.blocks.length, 2); assert.equal(r.blocks[0].claim, TOKEN);
  assert.ok(!JSON.stringify(r.notices).includes('SharePoint'));
});

test('m1: the key hashes an unambiguous encoding (64 bits); identical = same, changed body = new; an error answer is never delivered', async () => {
  const e = result('abc123', { status: 'READY FOR REVIEW' });
  assert.notEqual(resultKey('PC1', { ...e, brief: 'x', body: 'yz' }), resultKey('PC1', { ...e, brief: 'xy', body: 'z' }));
  assert.equal(resultKey('PC1', e), resultKey('PC1', { ...e, brief: ` ${e.brief}\n` }), 'whitespace is not a different result');
  assert.notEqual(resultKey('PC1', e), resultKey('PC1', { ...e, body: 'Corrected.' }));
  assert.notEqual(resultKey('PC1', e), resultKey('PC1', { ...e, status: 'DONE' }));
  const r = rig(); seed(r.home, 'abc123');
  for (const x of [e, { ...e, body: 'Corrected.' }, e]) { put(r.home, 'abc123', x); await r.deliver(); }
  const [a, b, c] = r.posts.map((p) => p.key); assert.deepEqual([a === c, a === b], [true, false]);
  assert.equal(files(r.home, 'sent').length, 3, 'three sends, three files: none overwritten');
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); const k = a;
  cw.rpc = async () => ({ content: [{ type: 'text', text: 'Published post' }] }); // the board answers a repeated key with the first result, a success
  assert.equal(await cw.postResult({ taskId: 'abc123', brief: 'b', body: 'c', key: k }), true);
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'Rate limit: you have already posted too much' }] });
  assert.equal(await cw.postResult({ taskId: 'abc123', brief: 'b', body: 'c', key: k }), false, 'an error that says already is still an error');
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'rate limited' }] });
  assert.equal(await cw.postResult({ taskId: 'abc123', brief: 'b', body: 'c', key: k }), false);
  assert.equal(await cw.postResult({ taskId: 'abc123', brief: 'b', body: 'c', key: 'pc1-harness-abc123-result-12345678' }), false, 'the old 32-bit key shape is refused');
});

test('F3/F4: the 24 h clock starts at the first FAILED attempt and moves the file even when the board stays down', async () => {
  const r = rig({ failPosts: 99 }); seed(r.home, 'abc123'); put(r.home, 'abc123', result('abc123'));
  const old = new Date(Date.now() - 48 * 3600 * 1000); fs.utimesSync(path.join(outboxDir(r.home), 'abc123.json'), old, old); // a pause of two days: the file is old, nothing has failed yet
  assert.equal((await r.deliver()).left, 1, 'delivery was tried (and failed) once, not given up for its age');
  const rec = JSON.parse(fs.readFileSync(path.join(r.home, 'claims', 'abc123.json'), 'utf8')); assert.ok(Date.parse(rec.firstFailedAt) > Date.now() - 60000);
  r.board.unreadable = true; // the board cannot be reached at all
  fs.writeFileSync(path.join(r.home, 'claims', 'abc123.json'), JSON.stringify({ ...rec, firstFailedAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }));
  await r.deliver();
  assert.deepEqual([files(r.home), files(r.home, 'failed')], [[], ['abc123.json']]);
  assert.match(r.log(), /OUTBOX_FAILED/);
});

test('F4: a healthy result that waited a long pause (file older than 24 h, no failed attempt) is delivered, not failed', async () => {
  const r = rig(); seed(r.home, 'abc123'); put(r.home, 'abc123', result('abc123'));
  const old = new Date(Date.now() - 48 * 3600 * 1000); fs.utimesSync(path.join(outboxDir(r.home), 'abc123.json'), old, old);
  assert.equal((await r.deliver()).sent, 1); assert.deepEqual(files(r.home, 'failed'), []);
});

test('m3: the ACL is verified on every call, set again when wrong, and a folder that stays wrong fails closed (no outbox)', () => {
  const me = 'S-1-5-21-1-2-3-1001'; const ace = (sid, o = {}) => ({ sid, inherited: false, type: 'Allow', ...o });
  const good = { me, owner: me, reparse: false, protectedAcl: true, aces: [ace(me), ace('S-1-5-18')] };
  assert.equal(aclGood(good), true);
  for (const bad of [{ ...good, protectedAcl: false }, { ...good, owner: 'S-1-5-32-544' }, { ...good, reparse: true }, { ...good, aces: [...good.aces, ace('S-1-5-32-545')] }, { ...good, aces: [ace(me, { inherited: true }), ace('S-1-5-18')] }, { ...good, aces: [ace('S-1-5-18')] }, { ...good, aces: [ace(me), ace('S-1-5-18', { type: 'Deny' })] }, { me: '', protectedAcl: true, aces: [] }]) assert.equal(aclGood(bad), false, JSON.stringify(bad));
  const mk = (states) => { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-')); const calls = { fix: 0, errs: [] }; let i = 0;
    return { h, calls, run: () => ensureOutbox(h, { win32: true, read: () => states[Math.min(i++, states.length - 1)], fix: () => { calls.fix += 1; }, onAclError: (e) => calls.errs.push(e.message) }) }; };
  let t = mk([good]); assert.equal(t.run(), outboxDir(t.h)); assert.equal(t.calls.fix, 0, 'right already: untouched, but looked at');
  t = mk([{ ...good, protectedAcl: false }, good]); assert.equal(t.run(), outboxDir(t.h)); assert.equal(t.calls.fix, 1);
  t = mk([{ ...good, protectedAcl: false }]); assert.equal(t.run(), null); assert.deepEqual([t.calls.fix, t.calls.errs.length], [1, 1]);
  t = mk([]); t.run = () => ensureOutbox(t.h, { win32: true, read: () => { throw new Error('no powershell'); }, onAclError: (e) => t.calls.errs.push(e.message) }); assert.equal(t.run(), null);
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
  if (process.platform === 'win32') { assert.equal(ensureOutbox(real), outboxDir(real)); assert.equal(ensureOutbox(real), outboxDir(real), 'the real ACL passes its own check, every time'); }
});

test('m4/m6: only a regular file up to 64 KB is read; at most 10 files per check, the rest wait', async () => {
  const r = rig(); seed(r.home, 'abc123'); seed(r.home, 'def456');
  fs.mkdirSync(path.join(outboxDir(r.home), 'abc123.json'), { recursive: true }); // a folder where a file should be
  put(r.home, 'def456', result('def456', { body: 'x'.repeat(70000) }));
  await r.deliver();
  assert.deepEqual([r.posts.length, files(r.home, 'bad').length, fs.existsSync(path.join(outboxDir(r.home), 'bad', 'abc123.json'))], [0, 2, true]);
  const big = rig(); const ids = Array.from({ length: 12 }, (_, i) => `t0000${String.fromCharCode(97 + i)}`);
  for (const id of ids) { seed(big.home, id); put(big.home, id, result(id)); }
  const out = await big.deliver();
  assert.deepEqual([out.sent, big.posts.length, files(big.home).length], [10, 10, 2]);
  assert.match(big.log(), /OUTBOX_CAP/);
  assert.equal((await big.deliver()).sent, 2);
});

test('m5: while the worker is paused nothing is delivered', async () => {
  const r = rig(); seed(r.home, 'abc123'); put(r.home, 'abc123', result('abc123')); fs.writeFileSync(path.join(r.home, 'PAUSE'), '');
  await withEnv(r.home, async () => { await r.check(0, [row('abc123')]); });
  assert.deepEqual([r.posts.length, r.ran, files(r.home)], [0, [], ['abc123.json']]);
});

test('a pending file keeps its task from being picked; other tasks still run', async () => {
  const r = rig({ failPosts: 99 }); seed(r.home, 'abc123');
  put(r.home, 'abc123', result('abc123'));
  await withEnv(r.home, async () => {
    assert.deepEqual([...pendingOutbox(r.home)], ['abc123']);
    assert.equal((await r.check(0, [row('abc123'), row('def456')])).outcome, 'EXITED_OK');
    assert.deepEqual(r.ran, ['def456']);
  });
});

test('guard: a run may write only <outbox>\\<its own task>.json', () => {
  const outbox = 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\abc123.json'; const ok = JSON.stringify(result('abc123'));
  const g = (tool, input, o = {}) => guardDecision(JSON.stringify({ tool_name: tool, tool_input: input }), { taskId: 'abc123', repo: 'x', outbox, ...o }).block;
  assert.equal(g('Write', { file_path: outbox, content: ok }), false);
  assert.equal(g('Write', { file_path: outbox.toUpperCase(), content: ok }), false, 'Windows paths ignore case');
  for (const p of ['C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\def456.json', 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\abc123.json.', 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\sent\\abc123.json',
    'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\..\\state.json', 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\abc123.json:x', 'C:\\Users\\w\\notes.txt', 'outbox\\abc123.json']) assert.equal(g('Write', { file_path: p, content: ok }), true, p);
  assert.equal(g('Edit', { file_path: outbox, old_string: 'a', new_string: 'b' }), true, 'Write only');
  assert.equal(g('Write', { file_path: outbox, content: ok, extra: 1 }), true);
  assert.equal(g('Write', { file_path: outbox, content: ok }, { outbox: 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\def456.json' }), true, 'the outbox must be this task\'s own file');
  assert.equal(g('Write', { file_path: outbox, content: ok }, { outbox: '' }), true, 'no outbox given: no writes, as before');
  assert.equal(g('Write', { file_path: outbox, content: JSON.stringify(result('abc123', { body: 'open the SharePoint list' })) }), true, 'employer text is still refused');
  assert.equal(g('Write', { file_path: outbox, content: ok }, { devRoot: 'C:\\dev\\x' }), true, 'a development run has no outbox');
  assert.equal(g('Write', { file_path: 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\guard.js', content: '' }), true);
});

test('the run is told the path and the shape (no runId or claimToken); the hook gets --outbox; Write is granted only with an outbox', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
  const file = path.join(ensureOutbox(home), 'abc123.json');
  assert.ok(fs.statSync(outboxDir(home)).isDirectory());
  for (const opts of [{ general: { repo: '' } }, { reviewReader: 'r.js' }]) {
    const p = runPrompt('abc123', { reviewReader: 'r.js', ...opts, held: true, claimToken: TOKEN, outbox: { file } });
    assert.ok(p.includes(file) && /Fields, and only these/.test(p) && /never call tasks done or tasks block/.test(p), p);
    assert.ok(!/runId|claimToken/.test(p), 'the run is not given values to copy');
  }
  assert.doesNotMatch(runPrompt('abc123', { reviewReader: 'r.js', general: { repo: '' } }), /outbox|Never post the result yourself/, 'without an outbox the old text');
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy' });
  try { assert.ok(JSON.parse(fs.readFileSync(writeIsolationSettings(home, 'abc123', '', 'x', '', '', [], file), 'utf8')).hooks.PreToolUse[0].hooks[0].command.endsWith(` --outbox "${file}"`)); } finally { delete process.env.CROSSWALK_WORKER_KEY; }
  assert.ok(!reviewToolArgs().join(' ').includes('Write'));
  const a = reviewToolArgs(true);
  assert.deepEqual([a[a.indexOf('--tools') + 1].split(',').at(-1), a[a.indexOf('--allowedTools') + 1].split(',').at(-1)], ['Write', 'Write']);
});

test('F2: only an open task is ours; any other status, and a by-name task with no recorded assignee, is refused', () => {
  for (const status of ['done', 'failed', 'cancelled', 'archived', 'weird', '', undefined]) assert.equal(claimLostReason({ status, claimed_at: TOKEN }, { claimToken: TOKEN, for: 'x' }), 'TASK_NOT_OPEN', String(status));
  assert.equal(claimLostReason({ status: 'OPEN', claimed_at: TOKEN }, { claimToken: TOKEN }), '');
  assert.equal(claimLostReason({ status: 'open', blocked: 'waiting', claimed_at: TOKEN }, { claimToken: TOKEN }), '', 'a blocked task keeps status open');
  assert.equal(claimLostReason({ status: 'open', for: 'Claude Code PC1' }, { claimToken: '', for: '' }), 'NO_ASSIGNEE_RECORD');
});

test('F3/F6: not-found is stale at once; a board that cannot be read holds; a rejected file is checked for ownership first and the stale ones are neither reported nor blocked', async () => {
  const g = rig(); seed(g.home, 'abc123'); put(g.home, 'abc123', result('abc123')); g.board.gone = true;
  await g.deliver(); assert.deepEqual([g.posts.length, files(g.home, 'stale').length], [0, 1]); assert.match(g.log(), /"reason":"TASK_GONE"/);
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' });
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'No task #abc123 in a crosswalk of yours (tasks list shows them).' }] }); assert.deepEqual(await cw.taskState('abc123'), { notFound: true });
  // round 3: only the board's reply for THIS id is not-found; a loose "not found" (e.g. an agent) or another id's reply must hold the file
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'agent not found' }] }); await assert.rejects(() => cw.taskState('abc123'), /refused/);
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'No task #zzz999 in a crosswalk of yours' }] }); await assert.rejects(() => cw.taskState('abc123'), /refused/);
  // round 3: a missing or empty response is never a delivered post
  cw.rpc = async () => undefined; assert.equal(await cw.postResult({ taskId: 'abc123', brief: 'b', body: 'x', key: 'pc1-harness-abc123-result-0123456789abcdef' }), false);
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'rate limited' }] }); await assert.rejects(() => cw.taskState('abc123'), /refused/);
  cw.rpc = async () => { throw new Error('crosswalk tools/call HTTP 502'); }; await assert.rejects(() => cw.taskState('abc123'), /502/);
  cw.rpc = async () => ({ content: [{ type: 'text', text: JSON.stringify({ task: { id: 'abc123', status: 'open' } }) }] }); assert.equal((await cw.taskState('abc123')).task.status, 'open');
  const t = rig({ task: { claimed_at: '2026-12-16T15:30:00.000+00:00' } }); seed(t.home, 'abc123'); put(t.home, 'abc123', '{"bad');
  await t.deliver(); assert.deepEqual([t.notices.length, t.blocks.length, files(t.home, 'stale').length, files(t.home, 'bad').length], [0, 0, 1, 0], 'not our task: nothing reported or blocked');
  const l = rig(); l.board.blockResult = 'lost'; seed(l.home, 'abc123'); put(l.home, 'abc123', '{"bad');
  await l.deliver(); assert.deepEqual([l.blocks.length, files(l.home, 'stale').length, files(l.home, 'bad').length], [1, 1, 0], 'a block refused as claim_lost: stale');
});

test('F5: the guard measures BYTES against the one shared limit', () => {
  const outbox = 'C:\\w\\outbox\\abc123.json';
  const g = (content) => guardDecision(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: outbox, content } }), { taskId: 'abc123', repo: 'x', outbox });
  const body = '\u20ac'.repeat(15000); // 15000 characters, 45000 bytes
  const small = JSON.stringify(result('abc123', { body }));
  assert.equal(g(small).block, false);
  const padded = small + ' '.repeat(25000); // 40000 characters (under the limit by length), 70000 bytes
  assert.ok(padded.length < 65536 && Buffer.byteLength(padded) > 65536);
  assert.equal(g(padded).block, true); assert.match(g(padded).reason, /64 KB/);
});

test('F7: blocking a task that is already blocked is a success without a second write', async () => {
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); let writes = 0;
  cw.getTask = async () => ({ id: 'abc123', status: 'open', blocked: 'earlier note' }); cw.rpc = async () => { writes += 1; return { content: [] }; };
  assert.equal(await cw.blockClaimed({ taskId: 'abc123', claim: TOKEN, note: 'n' }), 'ok'); assert.equal(writes, 0);
  cw.getTask = async () => ({ id: 'abc123', status: 'open' }); assert.equal(await cw.blockClaimed({ taskId: 'abc123', claim: TOKEN, note: 'n' }), 'ok'); assert.equal(writes, 1);
});

test('F8: no task read after the claim = no run; the claim record is its own file and a corrupt state.json cannot wipe it', async () => {
  const r = rig(); r.board.getTask = async () => null;
  await withEnv(r.home, async () => { assert.equal((await r.check(0, [row('abc123')])).outcome, 'DEV_PREPARE_FAILED'); });
  assert.deepEqual([r.ran, fs.existsSync(path.join(r.home, 'claims', 'abc123.json'))], [[], false]);
  const q = rig();
  await withEnv(q.home, async () => { await q.check(0, [row('abc123')], (id) => put(q.home, id, result(id))); });
  const rec = JSON.parse(fs.readFileSync(path.join(q.home, 'claims', 'abc123.json'), 'utf8'));
  assert.deepEqual([rec.claimToken, rec.for], [TOKEN, 'Claude Code PC1']);
  assert.deepEqual(fs.readdirSync(path.join(q.home, 'claims')).filter((x) => x.endsWith('.tmp')), [], 'written by rename: no temp file left');
  fs.writeFileSync(path.join(q.home, 'state.json'), '{{{ corrupt'); q.posts.length = 0; q.closes.length = 0;
  put(q.home, 'abc123', result('abc123')); await q.deliver();
  assert.deepEqual([q.posts.length, q.closes.length, q.closes[0]?.claim], [1, 1, TOKEN]);
});

test('F9: the folder must be a plain directory (no symlink or junction), owned by the worker or SYSTEM; delivery calls ensureOutbox first and reads nothing from a bad folder', async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-')); const real = path.join(h, 'elsewhere'); fs.mkdirSync(real);
  fs.symlinkSync(real, outboxDir(h), 'junction');
  const errs = []; assert.equal(ensureOutbox(h, { onAclError: (e) => errs.push(e.message) }), null); assert.match(errs[0], /not a plain folder/);
  const r = rig(); seed(r.home, 'abc123'); put(r.home, 'abc123', result('abc123'));
  const out = await r.deliver({ ensure: () => null });
  assert.deepEqual([out, r.posts.length, files(r.home)], [{ sent: 0, left: 1 }, 0, ['abc123.json']]);
});

test('F10: ids hidden with zero-width or full-width characters are stripped from the brief like plain ones', () => {
  const b = composeBrief('PC1', { taskId: 'abc123', status: 'DONE', brief: 'see d\u200bef456 and \uff44\uff45\uff46\uff14\uff15\uff16 and def456' }, ['def456']);
  assert.equal(b, '[HARNESS PC1] DONE abc123 - see [other task] and [other task] and [other task]');
});

test('F3: the board\'s real not-found reply ("No task #... in a crosswalk of yours") means notFound', async () => {
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' });
  cw.rpc = async () => ({ isError: true, content: [{ type: 'text', text: 'No task #zz9zz9 in a crosswalk of yours (tasks list shows them).' }] });
  assert.deepEqual(await cw.taskState('zz9zz9'), { notFound: true });
});
