// Regression (12-10, task nvg33q): the account's shared Claude line (1111-8527-2703-8497) is used by the PC2 harness AND
// by every interactive Claude session. A session post that named an open task and contained "RESULT" parked that task as
// AWAITING_REVIEW for 76 minutes. A post is the harness's own only when number AND worker label match.
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardSkip, isHarness, reviewVerdictAt, HARNESS_NUMBERS, WORKER_VIA } from '../lib.js';

const SHARED = HARNESS_NUMBERS[0];
const NOW = new Date('2026-12-10T14:30:00Z');
const task = { id: 'nvg33q', title: '[REVIEW] mslugga35/pickleballcourts-app#2 @a8c316c', details: '' };
const post = (via, brief, extra = {}) => ({ author: 'you', via, via_number: SHARED, brief, when: 'Today, Thu, Dec 10, 9:00am EST', ...extra });
const SESSION = 'Claude Code PC1 session c21bfcd6 (interactive)';
const HARNESS = 'Pilot Harness (Claude Code PC2)';
// The exact brief that parked nvg33q on 12-10 (post l9l05q, abbreviated only where it does not mention the task).
const INCIDENT = '[SESSION c21bfcd6] xa4hbx RESULT, PC1 evidence. ... E2E: harness->worker PASS (soo0bb); session->worker in progress (nvg33q).';

test('12-10 incident: a session post on the shared line naming the task with RESULT does not park it', () => {
  assert.equal(boardSkip(task, [post(SESSION, INCIDENT)], NOW), null);
});

test('every status word from a session label is ignored; from the harness label it still parks', () => {
  for (const word of ['READY FOR REVIEW', 'BLOCKED', 'RESULT', 'DONE']) {
    assert.equal(boardSkip(task, [post(SESSION, `[SESSION x] ${word} nvg33q`)], NOW), null, `session ${word}`);
    assert.equal(boardSkip(task, [post('Claude', `${word} nvg33q`)], NOW), null, `plain Claude ${word}`);
    assert.equal(boardSkip(task, [post(HARNESS, `[HARNESS] ${word} nvg33q`)], NOW), 'AWAITING_REVIEW', `harness ${word}`);
  }
});

test('a worker label on any other number is not the harness (number still required)', () => {
  assert.equal(isHarness({ via: HARNESS, via_number: '1111-0000-0000-0000' }), false);
  assert.equal(boardSkip(task, [post(HARNESS, '[HARNESS] RESULT nvg33q', { via_number: '1111-0000-0000-0000' })], NOW), null);
});

test('label match ignores case and outer spaces; both worker labels count; missing label does not', () => {
  assert.equal(isHarness({ via: '  pilot harness (CLAUDE code pc2) ', via_number: SHARED }), true);
  assert.equal(isHarness({ via: 'Claude Code PC1', via_number: SHARED }), true);
  assert.equal(isHarness({ via_number: SHARED }), false);
  assert.equal(isHarness({ via: `${WORKER_VIA.PC2} x`, via_number: SHARED }), false);
});

test('a session post newer than a harness RESULT is feedback: the task is worked again', () => {
  const rows = [post(SESSION, '[SESSION x] please also check the rollback for nvg33q'), post(HARNESS, '[HARNESS] RESULT nvg33q')];
  assert.equal(boardSkip(task, rows, NOW), null);
});

test('a [REVIEW] verdict from a session on the shared line counts as a review; the harness own does not', () => {
  const at = reviewVerdictAt(task, [post(SESSION, '[REVIEW] nvg33q: CHANGES REQUESTED')], NOW);
  assert.ok(at instanceof Date || typeof at === 'number', 'session verdict counts');
  assert.equal(reviewVerdictAt(task, [post(HARNESS, '[REVIEW] nvg33q: CHANGES REQUESTED')], NOW), null);
});
