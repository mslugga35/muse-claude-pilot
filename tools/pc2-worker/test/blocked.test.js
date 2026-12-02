// Board-blocked parking (owner 2026-12-02): tasks waiting on the owner/credentials/decisions are not retried on a timer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun, boardBlockedSkip } from '../lib.js';

const T = (s) => new Date(s);
const NOON = T('2026-11-25T17:00:00Z'); // 12:00 ET
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: `t ${id}`, created_at: '2026-11-25T10:00:00Z', ...extra });
const empty = () => ({ runs: [], attempts: {} });
const MUSE = '1111-0507-5348-4228';
const museSays = (brief, when) => ({ author: 'you', via: 'Muse', via_number: MUSE, brief, when });
const harnessSays = (brief, when) => ({ author: 'you', via: 'Pilot Harness (Claude Code PC2)', via_number: '1111-8527-2703-8497', brief, when });
const OWNER_NOTE = 'Owner runs on PC2: ! caveman setup (classifier refuses agents)';

test('a board-blocked owner task is parked BLOCKED_OWNER and the next eligible task runs', () => {
  const rows = [];
  const blocked = task('j4', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z' });
  const d = decideRun({ now: NOON, openRows: [blocked, task('ok1')], state: empty(), boardRows: rows });
  assert.deepEqual([d.action, d.taskId], ['RUN', 'ok1']);
  assert.equal(boardBlockedSkip(blocked, rows, NOON), 'BLOCKED_OWNER');
});

test('only blocked tasks left: SKIP with every reason recorded, no run', () => {
  const a = task('b1', { blocked: 'Needs PC1 logs; unblocks when the PC1 worker is installed', blocked_at: '2026-11-25T15:00:00Z' });
  const b = task('b2', { blocked: 'waiting on Muse credential inventory', blocked_at: '2026-11-25T15:00:00Z' });
  const d = decideRun({ now: NOON, openRows: [a, b], state: empty(), boardRows: [] });
  assert.equal(d.action, 'SKIP');
  assert.equal(d.reason, 'ALL_WAITING_ON_OTHERS');
  assert.deepEqual(d.waiting, { b1: 'BOARD_BLOCKED', b2: 'BLOCKED_OWNER' });
});

test('no board read: blocked tasks stay parked (fail closed)', () => {
  const a = task('b1', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z' });
  const d = decideRun({ now: NOON, openRows: [a], state: empty(), boardRows: null });
  assert.equal(d.action, 'SKIP');
  assert.equal(boardBlockedSkip(a, null, NOON), 'BLOCKED_OWNER');
});

test('block cleared on the board (no blocked field) = workable again', () => {
  const d = decideRun({ now: NOON, openRows: [task('b1', { blocked: '', blocked_at: '2026-11-25T15:00:00Z' })], state: empty(), boardRows: [] });
  assert.deepEqual([d.action, d.taskId], ['RUN', 'b1']);
});

test('a newer Muse/owner post about the task after blocked_at allows exactly one check run', () => {
  const a = task('b1', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z' });
  const rows = [museSays('owner ran the command for b1, try again', 'Today, Wed, Nov 25, 11:30am EST')]; // 16:30Z
  assert.equal(boardBlockedSkip(a, rows, NOON, empty()), null);
  assert.deepEqual([decideRun({ now: NOON, openRows: [a], state: empty(), boardRows: rows }).taskId], ['b1']);
  // after the worker attempted it (lastAt after that post), it parks again until something newer arrives
  const after = { runs: [], attempts: { b1: { count: 1, lastAt: '2026-11-25T16:45:00Z' } } };
  assert.equal(boardBlockedSkip(a, rows, NOON, after), 'BLOCKED_OWNER');
});

test('older posts, harness posts and other-task posts never unpark', () => {
  const a = task('b1', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z' });
  const older = [museSays('about b1', 'Today, Wed, Nov 25, 9:00am EST')]; // 14:00Z < blocked_at
  const harness = [harnessSays('[HARNESS] IN PROGRESS b1', 'Today, Wed, Nov 25, 11:30am EST')];
  const other = [museSays('about b2 only', 'Today, Wed, Nov 25, 11:30am EST')];
  for (const rows of [older, harness, other]) assert.equal(boardBlockedSkip(a, rows, NOON), 'BLOCKED_OWNER');
});

test('garbage blocked_at never unparks; prototype-ish ids are safe', () => {
  const a = task('constructor', { blocked: OWNER_NOTE, blocked_at: 'not a date' });
  const rows = [museSays('constructor news', 'Today, Wed, Nov 25, 11:30am EST')];
  assert.equal(boardBlockedSkip(a, rows, NOON, empty()), 'BLOCKED_OWNER');
});

test('unblocked ordinary tasks behave exactly as before', () => {
  const d = decideRun({ now: NOON, openRows: [task('a1'), task('a2')], state: empty(), boardRows: [] });
  assert.deepEqual([d.action, d.taskId], ['RUN', 'a1']);
});
