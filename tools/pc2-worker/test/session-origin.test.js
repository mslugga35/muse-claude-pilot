// Owner 2026-12-09 (OWNER-DECISIONS v82 item 3): interactive Claude sessions may assign eligible [DEV]/[REVIEW] tasks to the
// workers directly. The account (by) is the proof of authorization; the unique session label is attribution.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKER_DEFAULTS as D, MACHINE_PROFILES, harnessTasks, refusedTasks, isSessionTask } from '../lib.js';

const pc1 = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: ['x', 'rv-dump-stations'] };
const pc2 = { ...D, ...MACHINE_PROFILES.PC2 };
const S1 = 'Claude Code PC1 session c21bfcd6 (interactive)';
const S2 = 'Claude Code PC2 session 8a160639 (interactive)';
const row = (id, title, extra = {}) => ({ id, title, status: 'open', by: 'you', via: S2, for: 'Claude Code PC1', created_at: '2026-12-09T20:00:00Z', ...extra });
const ids = (rows, cfg) => harnessTasks(rows, cfg).map((t) => t.id);

test('a session [REVIEW] (with PR#) or [DEV] task from the owner account is worked by the dedicated PC1 worker', () => {
  const rows = [row('r1', '[REVIEW] mslugga35/x#4 @abc1234'), row('d1', '[DEV] mslugga35/rv-dump-stations: fix the footer link')];
  assert.deepEqual(ids(rows, pc1), ['r1', 'd1']);
});

test('the PC2 harness also takes a session [DEV]/[REVIEW] task addressed to it, from either PC session', () => {
  const rows = [row('d2', '[DEV] mslugga35/x: tidy', { for: 'Pilot Harness (Claude Code PC2)', via: S1 })];
  assert.deepEqual(ids(rows, pc2), ['d2']);
});

test('NOT trusted: another account, a lookalike label, an employer task, an unlisted repo; a general task is NEEDS_EXEC for the review-only worker', () => {
  const rows = [
    row('a1', '[REVIEW] mslugga35/x#4', { by: 'someone-else' }), // display name alone never suffices
    row('a2', '[REVIEW] mslugga35/x#4', { via: 'Claude Code PC1 session (interactive)' }), // no session key
    row('a3', '[REVIEW] mslugga35/x#4', { via: 'Claude Code PCX session c21bfcd6 (interactive)' }),
    row('a4', '[REVIEW] mslugga35/x#4', { via: 'Claude Code PC1 session c21bfcd6 (interactive) ' + 'x' }),
    row('a5', 'DEPLOY rv-dump-stations to production'), // general: no tools in the review-only worker
    row('a6', 'Delete the old branch'),
    row('a7', '[DEV] mslugga35/x: update the WJG safety form'), // employer isolation still refuses it
    row('a8', '[DEV] mslugga35/not-listed: something'), // repo restriction still applies (reviewOnly worker)
  ];
  assert.deepEqual(ids(rows, pc1), []);
  const now = rows.map((r) => ({ ...r, updated_at: '2026-12-13T05:00:00Z' }));
  assert.deepEqual(ids(now, pc1), [], 'a5, a6 are general tasks: the review-only worker has no tool for them, whatever their age');
  assert.deepEqual(ids(now.slice(0, 6), pc2), [], 'a worker running as the owner does not take them');
  assert.deepEqual(ids(rows.slice(0, 6), pc2), [], 'the full harness refuses them too (no trusted origin)');
  assert.deepEqual(Object.fromEntries(refusedTasks(rows, pc1).map((t) => [t.id, t.why])),
    { a1: 'SENDER', a2: 'SENDER', a3: 'SENDER', a4: 'SENDER', a5: 'NEEDS_EXEC', a6: 'NEEDS_EXEC', a7: 'EMPLOYER', a8: 'SCOPE' }, 'every refusal is logged with its reason');
  assert.deepEqual(ids([row('i1', '[REVIEW] mslugga35/x#4 INTERACTIVE SESSION ONLY')], pc1), []);
  assert.deepEqual(refusedTasks([row('i1', '[REVIEW] mslugga35/x#4', { details: 'DO NOT CLAIM FROM WORKER' })], pc1).map((t) => t.why), ['INTERACTIVE_ONLY']);
});

test('PC2 harness: a session [DEV] task with an employer title is refused; repo scope on PC2 is unchanged (none, as before)', () => {
  const p2 = (id, title) => row(id, title, { for: 'Pilot Harness (Claude Code PC2)', via: S1 })
  assert.deepEqual(ids([p2('e1', '[DEV] mslugga35/x: update the WJG safety form')], pc2), [])
  // Pre-existing: the full PC2 harness has no repo list (reviewOnly is false); its old 'claude' path took any title.
  // The session path is narrower ([DEV]/[REVIEW] only) and adds no new repo scope.
  assert.deepEqual(ids([p2('u1', '[DEV] mslugga35/not-listed: something')], pc2), ['u1'])
})

test('labels and accounts: uppercase label accepted; empty/other account, non-hex or 7-char keys refused', () => {
  assert.deepEqual(ids([row('k1', '[REVIEW] mslugga35/x#4', { via: 'CLAUDE CODE PC2 SESSION 8A160639 (INTERACTIVE)' })], pc1), ['k1'])
  const bad = [
    row('k2', '[REVIEW] mslugga35/x#4', { by: '' }),
    row('k3', '[REVIEW] mslugga35/x#4', { by: 'You2' }),
    row('k4', '[REVIEW] mslugga35/x#4', { via: 'Claude Code PC1 session zzzzzzzz (interactive)' }),
    row('k5', '[REVIEW] mslugga35/x#4', { via: 'Claude Code PC1 session c21bfcd (interactive)' }),
  ]
  assert.deepEqual(ids(bad, pc1), [])
})

test('isSessionTask: label shape only, any title (the account check lives in harnessTasks)', () => {
  assert.equal(isSessionTask({ via: S1, title: '[DEV] mslugga35/x: y' }), true);
  assert.equal(isSessionTask({ via: S1, title: '[REVIEW] mslugga35/x#1' }), true);
  assert.equal(isSessionTask({ via: 'Claude', title: '[DEV] mslugga35/x: y' }), false);
  assert.equal(isSessionTask({ via: S1, title: '[DEVELOP] x' }), true);
  assert.equal(isSessionTask({ via: S1, title: undefined }), true);
});
