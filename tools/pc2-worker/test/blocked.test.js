// Board-blocked parking (owner 2026-12-02): tasks waiting on the owner/credentials/decisions are not retried on a timer.
import { billed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun as decideRunGated, boardBlockedSkip } from '../lib.js';
const decideRun = billed(decideRunGated); // a fresh trusted "extra usage off" reading (testkit/billing.mjs)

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

// ---- review round 1 (Codex C1-C7, Security Engineer L1-L3) ----
import { recordStart, harnessTasks, strictTime } from '../lib.js';
const POST_1130 = 'Today, Wed, Nov 25, 11:30am EST'; // 16:30Z

test('C1: only a numbered, trusted, non-empty label can unpark', () => {
  const a = task('b1', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z' });
  const unknownNum = [{ author: 'you', via: 'Muse', brief: 'b1 go', when: POST_1130 }];
  const untrustedLabel = [{ author: 'you', via: 'Some Integration', via_number: '1111-0000-0000-0001', brief: 'b1 go', when: POST_1130 }];
  const emptyLabel = [{ author: 'you', via: '', via_number: '1111-0000-0000-0002', brief: 'b1 go', when: POST_1130 }];
  const otherAccount = [{ author: 'someone', via: 'Muse', via_number: MUSE, brief: 'b1 go', when: POST_1130 }];
  for (const rows of [unknownNum, untrustedLabel, emptyLabel, otherAccount]) assert.equal(boardBlockedSkip(a, rows, NOON, empty()), 'BLOCKED_OWNER');
  assert.equal(boardBlockedSkip(a, [museSays('b1 go', POST_1130)], NOON, empty()), null);
});

test('C2/SE3: a TASK_ID alias shared with another task never unparks; only the exact board id does', () => {
  const a = task('b1', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z', details: 'depends on T-20261125-01' });
  assert.equal(boardBlockedSkip(a, [museSays('T-20261125-01 still waiting', POST_1130)], NOON, empty()), 'BLOCKED_OWNER');
});

test('C3: malformed, impossible or zone-less blocked_at stays parked', () => {
  for (const at of ['0', '2026-02-30T15:00:00Z', '2026-11-25T15:00:00', '2026-11-25 15:00Z', '2026-11-25T24:00:00Z', '']) {
    const a = task('b1', { blocked: OWNER_NOTE, blocked_at: at });
    assert.equal(boardBlockedSkip(a, [museSays('b1 go', POST_1130)], NOON, empty()), 'BLOCKED_OWNER', at);
  }
  assert.equal(strictTime('2026-12-02T18:39:55.189+00:00'), Date.parse('2026-12-02T18:39:55.189Z'));
});

test('C4: a parked older copy does not hide a workable newer task with the same title', () => {
  const old = task('o1', { title: 'same job', created_at: '2026-11-25T09:00:00Z', blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z' });
  const fresh = task('n1', { title: 'same job', created_at: '2026-11-25T11:00:00Z' });
  assert.deepEqual([decideRun({ now: NOON, openRows: [old, fresh], state: empty(), boardRows: [] }).taskId], ['n1']);
});

test('C5/SE1: reserved and prototype ids are never board tasks', () => {
  const rows = ['IDLE', 'idle', '__proto__', 'constructor', 'prototype', 'toString'].map((id) => task(id));
  assert.deepEqual(harnessTasks([...rows, task('ok1')]).map((t) => t.id), ['ok1']);
});

test('C6: owner-block wording variants are labelled BLOCKED_OWNER', () => {
  for (const note of ['waiting on decisions', 'requires signing in to ChatGPT', 'needs the owners go-ahead', 'login to Stripe', 'API keys missing', 'logging in on PC1']) {
    assert.equal(boardBlockedSkip(task('b1', { blocked: note, blocked_at: '2026-11-25T15:00:00Z' }), null, NOON), 'BLOCKED_OWNER', note);
  }
});

test('C7: one Muse post = exactly one run, through the real decideRun -> recordStart -> decideRun path', () => {
  const a = task('b1', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z' });
  const rows = [museSays('b1: owner ran it, check again', POST_1130)];
  let state = empty();
  const d1 = decideRun({ now: NOON, openRows: [a], state, boardRows: rows });
  assert.deepEqual([d1.action, d1.taskId], ['RUN', 'b1']);
  state = recordStart(state, d1.taskId, NOON);
  const later = new Date(+NOON + 60 * 60 * 1000);
  const d2 = decideRun({ now: later, openRows: [a], state, boardRows: rows });
  assert.equal(d2.action, 'SKIP');
  assert.equal(d2.waiting?.b1, 'BLOCKED_OWNER');
});

// ---- review round 2 (Codex r2 C1, C3) ----
test('r2-C1: a trusted label with an unknown sender number never unparks; only the authoritative Muse number does', () => {
  const a = task('b1', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00:00Z' });
  for (const via of ['Muse', 'owner', 'Claude', 'lilSlug (Muse)']) {
    const rows = [{ author: 'you', via, via_number: '1111-9999-9999-9999', brief: 'b1 go', when: POST_1130 }];
    assert.equal(boardBlockedSkip(a, rows, NOON, empty()), 'BLOCKED_OWNER', via);
  }
  assert.equal(boardBlockedSkip(a, [{ author: 'you', via: 'anything', via_number: MUSE, brief: 'b1 go', when: POST_1130 }], NOON, empty()), null);
});

test('r2-C3: minute-precision ISO timestamps with an offset are valid', () => {
  assert.equal(strictTime('2026-11-25T15:00Z'), Date.parse('2026-11-25T15:00:00Z'));
  assert.equal(strictTime('2026-11-25T10:00-05:00'), Date.parse('2026-11-25T15:00:00Z'));
  const a = task('b1', { blocked: OWNER_NOTE, blocked_at: '2026-11-25T15:00Z' });
  assert.equal(boardBlockedSkip(a, [museSays('b1 go', POST_1130)], NOON, empty()), null);
});
