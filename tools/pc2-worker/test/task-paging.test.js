import test from 'node:test';
import assert from 'node:assert/strict';
import { readOpenTasks, readMoreTasks, boardOpenRows, BOARD_ROW_CAP, MAX_TASK_PAGES } from '../worker.js';
import { harnessTasks, WORKER_DEFAULTS as D, MACHINE_PROFILES } from '../lib.js';

const row = (id, extra = {}) => ({ id, title: `t ${id}`, status: 'open', by: 'you', via: 'Claude', for: 'Someone Else', crosswalk: 'museclaudepilot', created_at: '2026-12-04T14:06:40Z', ...extra });
const first = Array.from({ length: BOARD_ROW_CAP }, (_, i) => row(`a${String(i).padStart(5, '0')}`));
const capped = () => boardOpenRows({ open: first });

// A board whose plain read returns page 1 only and whose tasks list pages, as measured on 2026-12-12.
function board(pages, firstRead = { open: first }) {
  const calls = [];
  const fetchImpl = async (url, { body }) => {
    const m = JSON.parse(body); let text = '{}';
    if (m.method === 'tools/call') {
      const a = m.params.arguments; calls.push({ tool: m.params.name, ...a });
      if (m.params.name === 'tasks') text = JSON.stringify(pages[a.cursor ?? 'start']);
      else text = JSON.stringify(a.crosswalk.endsWith('/tasks') ? firstRead : { feed: [] });
    }
    return { status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } }) };
  };
  return { calls, fetchImpl };
}

test('a task on page 3 of a capped board is found and worked; the list is no longer truncated', async () => {
  const hidden = row('zzzzz9', { title: '[REVIEW] mslugga35/muse-claude-pilot#1 @abcdef1', for: 'Claude Code PC1', via: 'Pilot Harness (Claude Code PC2)' });
  const b = board({ start: { open: first, next_cursor: '100' }, 100: { open: [row('b00001')], next_cursor: '200' }, 200: { for_you: [hidden], open: [] } });
  const { open } = await readOpenTasks({ key: 'k', fetchImpl: b.fetchImpl });
  assert.equal(open.length, BOARD_ROW_CAP + 2);
  assert.equal(open.truncated, undefined);
  const pc1 = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: ['muse-claude-pilot'] };
  assert.deepEqual(harnessTasks(capped(), pc1), [], 'without paging it is invisible');
  assert.deepEqual(harnessTasks(open, pc1).map((t) => t.id), ['zzzzz9']);
  const lists = b.calls.filter((c) => c.tool === 'tasks');
  assert.deepEqual(lists.map((c) => c.cursor), [undefined, '100', '200']);
  assert.ok(lists.every((c) => c.action === 'list' && c.status === 'open'), 'list only, never a write');
});

// 2026-12-30: with 222 open tasks the board left the empty "open" list out of page 2, and the worker dropped the page and stopped paging.
test('a later page without an "open" list is read, and so are the pages after it', async () => {
  const pc2 = { title: '[EXEC] towns 1 to 9', for: 'Pilot Harness (Claude Code PC2)' };
  const b = board({
    start: { open: first, next_cursor: '100' },
    100: { waiting: [row('w00001', pc2)], next_cursor: '200' },
    200: { for_you: [row('zzzzz8', pc2)], waiting: [row('w00002', pc2)] },
  });
  const { open } = await readOpenTasks({ key: 'k', fetchImpl: b.fetchImpl });
  assert.deepEqual(b.calls.filter((c) => c.tool === 'tasks').map((c) => c.cursor), [undefined, '100', '200']);
  assert.deepEqual(open.slice(BOARD_ROW_CAP).map((t) => t.id), ['zzzzz8'], 'the open task is found, the waiting ones are not taken');
  assert.equal(open.truncated, undefined);
});

test('paged rows still go through every trust filter', async () => {
  const bad = { title: '[REVIEW] mslugga35/muse-claude-pilot#1 @abcdef1', for: 'Claude Code PC1' };
  const b = board({ start: { open: [row('bad001', { ...bad, by: 'stranger' }), row('bad002', { ...bad, via: 'Random Bot' })] } });
  const { open } = await readOpenTasks({ key: 'k', fetchImpl: b.fetchImpl });
  assert.equal(open.length, BOARD_ROW_CAP + 2);
  assert.deepEqual(harnessTasks(open, { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: ['muse-claude-pilot'] }), []);
});

test('a small board costs no extra call', async () => {
  const b = board({}, { open: first.slice(0, 5) });
  assert.equal((await readOpenTasks({ key: 'k', fetchImpl: b.fetchImpl })).open.length, 5);
  assert.equal(b.calls.filter((c) => c.tool === 'tasks').length, 0);
});

test('a failed, malformed, looping or endless listing keeps the rows read and stays truncated', async () => {
  const run = async (taskPage) => { const open = capped(); await readMoreTasks({ taskPage }, open); return open; };
  let n = 0;
  const failed = await run(async () => { n += 1; if (n === 2) throw new Error('network'); return { open: [row('b00001')], next_cursor: '100' }; });
  assert.equal(failed.length, BOARD_ROW_CAP + 1); assert.equal(failed.truncated, true);
  for (const out of [null, {}, { open: 'x' }, { for_you: [], open: 'x' }, { waiting: 3 }, { error: 'busy' }]) assert.equal((await run(async () => out)).truncated, true);
  let loops = 0;
  assert.equal((await run(async () => { loops += 1; return { open: [], next_cursor: '100' }; })).truncated, true);
  assert.equal(loops, 2);
  let pages = 0;
  assert.equal((await run(async () => { pages += 1; return { open: [], next_cursor: String(pages) }; })).truncated, true);
  assert.equal(pages, MAX_TASK_PAGES);
});
