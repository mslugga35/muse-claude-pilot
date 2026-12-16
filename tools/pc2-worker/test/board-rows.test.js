import test from 'node:test';
import assert from 'node:assert/strict';
import { boardOpenRows, BOARD_ROW_CAP } from '../worker.js';
import { harnessTasks, WORKER_DEFAULTS as D, MACHINE_PROFILES } from '../lib.js';

const row = (id, extra = {}) => ({ id, title: `t ${id}`, status: 'open', by: 'you', via: 'Claude', for: 'Claude Code PC1', created_at: '2026-12-04T14:06:40Z', ...extra });

test('tasks addressed to the reading key arrive under for_you and are still worked (yz2ltu regression)', () => {
  const out = {
    for_you: [row('yz2ltu', { title: '[REVIEW] mslugga35/peteypete-hoodies#1 @a32697b', via: 'Pilot Harness (Claude Code PC2)' }), row('i28d5v')],
    open: [row('kguu9v', { for: 'Pilot Harness (Claude Code PC2)', via: 'lilSlug (Muse)' })],
  };
  const rows = boardOpenRows(out);
  assert.deepEqual(rows.map((t) => t.id), ['yz2ltu', 'i28d5v', 'kguu9v']);
  const pc1 = { ...D, machine: 'PC1', harnessNames: MACHINE_PROFILES.PC1.harnessNames };
  assert.deepEqual(harnessTasks(rows, pc1).map((t) => t.id).sort(), ['i28d5v', 'yz2ltu']);
  // before the fix only `open` was read: PC1 saw nothing
  assert.deepEqual(harnessTasks(out.open, pc1), []);
});

test('for_you rows still go through every trust filter (untrusted creator, untrusted via, employer work)', () => {
  const pc1 = { ...D, machine: 'PC1', harnessNames: MACHINE_PROFILES.PC1.harnessNames };
  const rows = boardOpenRows({ for_you: [
    row('u1', { by: 'someone-else' }),
    row('u2', { via: 'Random Bot' }),
    row('u3', { title: 'Formgen 9A mapping' }),
    row('ok1'),
  ] });
  assert.deepEqual(harnessTasks(rows, pc1).map((t) => t.id), ['ok1']);
});

test('non-array fields are ignored, not thrown on', () => {
  assert.deepEqual(boardOpenRows({ for_you: 'x', open: { id: 'a' }, waiting: 3 }), []);
});

test('duplicates across for_you and open are kept once; malformed rows dropped', () => {
  const rows = boardOpenRows({ for_you: [row('a1')], open: [row('a1'), null, { id: 5 }, row('b2')] });
  assert.deepEqual(rows.map((t) => t.id), ['a1', 'b2']);
  assert.equal(rows.truncated, undefined);
  assert.deepEqual(boardOpenRows({}), []);
  assert.deepEqual(boardOpenRows(null), []);
});

test('a board response at the 100-row cap is flagged as truncated', () => {
  const open = Array.from({ length: BOARD_ROW_CAP - 2 }, (_, i) => row(`o${i}`));
  const rows = boardOpenRows({ for_you: [row('f1')], open, waiting: [row('w1')] });
  assert.equal(rows.truncated, true);
  assert.equal(boardOpenRows({ open: open.slice(0, 50) }).truncated, undefined);
});

// Live 12-16: the board answered 21 for_you + 52 open + 1 waiting (+ set_aside) with next_cursor "100", under the row cap.
// The newest task (dl958e) was on the next page and the worker never read it.
test('a next_cursor marks the response as truncated even below the row cap', () => {
  const open = Array.from({ length: 52 }, (_, i) => row(`o${i}`));
  assert.equal(boardOpenRows({ for_you: [row('f1')], open, waiting: [row('w1')], next_cursor: '100' }).truncated, true);
  assert.equal(boardOpenRows({ open, next_cursor: 0 }).truncated, true);
  assert.equal(boardOpenRows({ open, next_cursor: null }).truncated, undefined);
});
