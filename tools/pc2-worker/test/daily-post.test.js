import { probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveProfile } from '../lib.js';
import { checkOnce as checkOnceGated, finishedTasks } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)
import { parseDailyPost } from '../daily-report.js';
import { Crosswalk } from '../../wake-poller/poller.js';

test('a dedicated worker posts its numbers once a day after 6:30 PM ET, retries a failure, and a legacy worker never posts', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-'));
  const posts = []; let ok = false;
  const check = (iso) => checkOnce({ home, now: new Date(iso), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [], canSee: async () => true, cpuImpl: async () => 1,
    postDaily: async (p) => { posts.push(p); if (!ok) throw new Error('down'); return true; }, profile: resolveProfile('PC1') });
  await check('2026-12-04T23:40:00Z');
  assert.equal(posts.length, 0, 'legacy identity');
  process.env.CROSSWALK_WORKER_KEY = 'dummy';
  try {
    await check('2026-12-04T23:20:00Z');
    assert.equal(posts.length, 0, 'before 6:30 PM');
    await check('2026-12-04T23:31:00Z'); ok = true; await check('2026-12-04T23:34:00Z'); await check('2026-12-04T23:37:00Z');
    assert.equal(posts.length, 2, 'one failure, one success, then quiet');
    assert.match(posts[1].brief, /^\[DAILY PC1 2026-12-04\]/);
    assert.equal(parseDailyPost({ author: 'you', via: 'Claude Code PC1', brief: posts[1].brief, body: posts[1].body }, { fromVia: { PC1: /^claude code pc1/i } }).machine, 'PC1');
  } finally { delete process.env.CROSSWALK_WORKER_KEY; }
});

test('the daily post is fixed in shape', async () => {
  const sent = [];
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a', fetchImpl: async (u, { body }) => { const m = JSON.parse(body); sent.push(m.params); return { status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'Published post #x' }] } }) }; } });
  assert.equal(await cw.postDaily({ machine: 'PC1', date: '2026-12-04', brief: '[DAILY PC1 2026-12-04] ok', body: '{}', for: 'owner', crosswalk: 'notes' }), true);
  assert.deepEqual(Object.keys(sent[0].arguments).sort(), ['body', 'brief', 'crosswalk', 'fyi', 'idempotency_key']);
  assert.equal(sent[0].arguments.crosswalk, 'museclaudepilot');
  for (const bad of [{ machine: 'PC3' }, { date: 'x' }, { brief: 'hello' }]) assert.equal(await cw.postDaily({ machine: 'PC1', date: '2026-12-04', brief: '[DAILY PC1 2026-12-04]', body: '', ...bad }), false);
  assert.equal(sent.length, 1);
});

test('only tasks that were really checked off count as finished', () => {
  const use = (id, action, task) => JSON.stringify({ message: { content: [{ type: 'tool_use', id, name: 'mcp__crosswalk__tasks', input: { action, id: task } }] } });
  const res = (id, is_error) => JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: 'x' }] } });
  assert.equal(finishedTasks([use('1', 'claim', 'a'), res('1'), use('2', 'done', 'a'), res('2'), use('3', 'done', 'b'), res('3', true), use('4', 'done', 'a'), res('4'), 'junk'].join('\n')), 1);
});
