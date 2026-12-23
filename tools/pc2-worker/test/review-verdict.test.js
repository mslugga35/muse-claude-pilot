// i8z7yl: finished reviews of the worker's own code were refused by the guard because their TEXT named guard.js or isolation.js (5 lost,
// Dec 21-23), and the run then ended "ok" with the task open. Now the run's own result file may name them, and a review without a verdict is blocked.
import { probed } from '../testkit/billing.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { guardDecision } from '../isolation.js';
import { checkOnce as checkOnceGated } from '../worker.js';
import { resolveProfile } from '../lib.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off"

const outbox = 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\abc123.json';
const words = 'guard.js, isolation.js, isolation-settings.json, board-headers.ps1, ~/.claude/settings.json, disableAllHooks, muse-ops-worker/app and muse-ops-worker/config';
const result = (body, o = {}) => JSON.stringify({ taskId: 'abc123', status: 'DONE', brief: '[REVIEW] x#1 @abc: Position APPROVE', body, ...o });
const g = (tool_name, tool_input, o = {}) => guardDecision(JSON.stringify({ tool_name, tool_input }), { taskId: 'abc123', repo: 'x', outbox, ...o });

test('a verdict that names the guard and settings files is accepted in the run\'s own result file', () => {
  const r = g('Write', { file_path: outbox, content: result('Read ' + words) });
  assert.equal(r.block, false, r.reason);
});

test('nothing else gets through: other paths, other tools, other fields, development and legacy runs', () => {
  const content = result('Read ' + words);
  for (const file_path of ['C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\app\\pc2-worker\\guard.js', 'C:/Users/w/.claude/settings.json', 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\config.json',
    'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\outbox\\zzz999.json', outbox + ':x', outbox + '.', outbox + '\\..\\..\\app\\guard.js']) assert.equal(g('Write', { file_path, content }).block, true, file_path);
  assert.equal(g('Write', { file_path: outbox, content, extra: 'guard.js' }).block, true, 'another field');
  assert.equal(g('Edit', { file_path: outbox, old_string: 'a', new_string: 'guard.js' }).block, true, 'Edit');
  assert.equal(g('Bash', { command: 'echo guard.js' }).block, true, 'Bash');
  assert.equal(g('Write', { file_path: outbox, content }, { taskId: '' }).block, true, 'no task');
  assert.equal(g('Write', { file_path: outbox, content }, { legacy: true }).block, true, 'legacy');
  assert.equal(g('Write', { file_path: outbox, content }, { devRoot: 'C:\\w\\dev' }).block, true, 'development run');
});

test('the other checks of a result file still hold: employer text and a malformed file are refused', () => {
  assert.equal(g('Write', { file_path: outbox, content: result('guard.js and the Formgen project') }).block, true);
  assert.equal(g('Write', { file_path: outbox, content: 'guard.js' }).block, true);
});

for (const pending of [false, true]) test(pending ? 'a verdict that is written but not posted yet is not blocked: the next check posts it' : 'a review that ends ok with its task still open is blocked with the reason, once', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-'));
  fs.mkdirSync(path.join(home, 'runs')); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  const blocked = []; let status = 'open';
  const board = { ...(pending ? { postResult: async () => { throw new Error('board down'); } } : {}), claimTask: async () => true, postNotice: async () => true, getTask: async () => ({ id: 'abc123', status }), releaseTask: async () => {}, blockTask: async (...a) => { blocked.push(a); } };
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  const run = (now) => checkOnce({ home, now: new Date(now), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [{ id: 'abc123', status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: '[REVIEW] mslugga35/x#1 @abcdef1', created_at: '2026-12-13T05:00:00Z', updated_at: '2026-12-13T05:00:00Z' }], freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10,
    canSee: async () => true, profile: resolveProfile('PC1'), devImpl: { board: async () => board },
    spawnImpl: () => { const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; if (pending) { fs.mkdirSync(path.join(home, 'outbox'), { recursive: true }); fs.writeFileSync(path.join(home, 'outbox', 'abc123.json'), result('fine')); } setTimeout(() => c.emit('exit', 0, null), 20); return c; } });
  try {
    assert.equal((await run('2026-12-13T05:07:00Z')).outcome, 'EXITED_OK');
    assert.deepEqual(blocked, pending ? [] : [['abc123', 'the review run ended without a usable result file']]);
    assert.equal(fs.existsSync(path.join(home, 'outbox', 'abc123.json')), pending);
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
});
