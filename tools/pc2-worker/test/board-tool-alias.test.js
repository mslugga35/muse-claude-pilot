// The board server renamed its MCP tools on 2026-12-21 (e3nls0, p493kw: every review run's board call was refused).
// The guard accepts the old and the new exact names with the same per-action limits; any other name stays blocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardDecision, boardTool, BOARD_TOOLS } from '../isolation.js';
import { finishedTasks } from '../worker.js';

const opt = { taskId: 'r1', repo: 'muse-claude-pilot', self: 'pilot harness (claude code pc2)' };
const g = (tool, input, o = opt) => guardDecision({ tool_name: tool, tool_input: input }, o).block;
const NEW = { tasks: 'mcp__crosswalk__tasks_assign_and_check_off_work', read: 'mcp__crosswalk__read_messages_notes_and_calendar', post: 'mcp__crosswalk__post_a_message_or_note' };

test('boardTool maps both name sets and nothing else', () => {
  for (const [kind, names] of Object.entries(BOARD_TOOLS)) for (const n of names) assert.equal(boardTool(n), kind, n);
  for (const n of ['mcp__crosswalk__tasks_x', 'mcp__crosswalk__open_one_post_in_full', 'mcp__crosswalk__files_shared_read_and_write',
    'mcp__crosswalk__secrets_store_and_fetch_keys', 'mcp__crosswalk__mail_send_and_manage_subscriptions', 'mcp__crosswalk__TASKS', 'mcp__other__tasks', '', undefined]) {
    assert.equal(boardTool(n), '', String(n));
  }
});

test('new tasks name: read actions allowed, own-task changes allowed, everything else blocked (same as the old name)', () => {
  for (const action of ['get', 'list', 'status']) assert.equal(g(NEW.tasks, { action, id: 'other' }), false, action);
  for (const action of ['claim', 'done', 'block']) {
    assert.equal(g(NEW.tasks, { action, id: 'r1' }), false, `${action} own`);
    assert.equal(g(NEW.tasks, { action, id: 'other' }), true, `${action} other`);
  }
  for (const action of ['add', 'update', 'drop', 'release', 'fail']) assert.equal(g(NEW.tasks, { action, id: 'r1' }), true, action);
});

test('new read name: only the museclaudepilot board, listed actions and keys', () => {
  assert.equal(g(NEW.read, { action: 'all', crosswalk: 'museclaudepilot' }), false);
  assert.equal(g(NEW.read, { action: 'all', crosswalk: 'notes' }), true);
  assert.equal(g(NEW.read, { action: 'notifications', crosswalk: 'museclaudepilot' }), true);
});

test('new post name gets the same post rules (and the employer check on its body)', () => {
  const ok = { crosswalk: 'museclaudepilot', brief: 'b', body: 'b', task: 'r1' };
  assert.equal(g(NEW.post, ok), g('mcp__crosswalk__post', ok));
  assert.equal(g(NEW.post, { ...ok, for: 'owner' }), true, 'post rules apply');
  assert.equal(g(NEW.post, { ...ok, body: 'formgen' }), true, 'employer check applies');
});

test('other new board tools stay blocked in review runs', () => {
  for (const t of ['mcp__crosswalk__open_one_post_in_full', 'mcp__crosswalk__files_shared_read_and_write', 'mcp__crosswalk__secrets_store_and_fetch_keys']) {
    assert.equal(g(t, {}), true, t);
  }
});

test('finishedTasks sees a done call under the new tasks name', () => {
  const use = JSON.stringify({ message: { content: [{ type: 'tool_use', id: 'u1', name: NEW.tasks, input: { action: 'done', id: 'r1' } }] } });
  const res = JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok' }] } });
  assert.equal(finishedTasks(`${use}\n${res}`), 1);
});
