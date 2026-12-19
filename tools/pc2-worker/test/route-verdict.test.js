// P0-1218, 12-19: the overnight failure was silent (280 runs refused the same tasks, nobody told) and an urgent task had no lane.
import { billed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeDigest, ROUTE_HINTS, isP0, MACHINE_PROFILES, WORKER_DEFAULTS as D, decideRun as decideRunGated } from '../lib.js';
import { Crosswalk } from '../../wake-poller/poller.js';
import { DEFAULTS as POLLER } from '../../wake-poller/lib.js';

const decideRun = billed(decideRunGated);
const NOW = new Date('2026-12-19T14:00:00Z');
const H = 3600000;
const r = (id, why) => ({ id, by: 'you', via: 'Muse', why });

test('routeDigest: a NEW (task, reason) pair posts once, with every refusal, its fix and the new ids; nothing new = silence', () => {
  const refused = [r('nrdo0q', 'NEEDS_EXEC'), r('s8buws', 'NEEDS_EXEC'), r('cy5z7j', 'SENDER'), r('md1ikp', 'INTERACTIVE_ONLY')];
  const g = routeDigest({ machine: 'PC1', label: 'Claude Code PC1', refused, now: NOW });
  assert.equal(g.post, true);
  assert.match(g.brief, /^\[ROUTE PC1\] 3 task\(s\) addressed to Claude Code PC1 will NOT run here: nrdo0q NEEDS_EXEC, s8buws NEEDS_EXEC, cy5z7j SENDER/);
  assert.ok(!g.brief.includes('md1ikp') && !g.body.includes('md1ikp'), 'INTERACTIVE_ONLY is the author\'s choice, never alerted');
  assert.ok(g.body.includes(ROUTE_HINTS.NEEDS_EXEC) && g.body.includes(ROUTE_HINTS.SENDER));
  assert.deepEqual(g.seen, { nrdo0q: 'NEEDS_EXEC', s8buws: 'NEEDS_EXEC', cy5z7j: 'SENDER' });
  assert.match(g.key, /^route-PC1-[0-9a-f]{16}$/);
  // The next checks: the same refusals say nothing, all night long.
  for (let h = 1; h <= 14; h++) assert.equal(routeDigest({ machine: 'PC1', label: 'Claude Code PC1', refused, seen: g.seen, lastAt: +NOW, now: new Date(+NOW + h * H) }).post, false);
});

test('routeDigest: a changed reason or a new task posts again, but not within the hour; a task that left is forgotten and reported if it returns', () => {
  const seen = { nrdo0q: 'NEEDS_EXEC' };
  const changed = [r('nrdo0q', 'SCOPE')];
  assert.equal(routeDigest({ machine: 'PC1', label: 'L', refused: changed, seen, lastAt: +NOW - 10 * 60000, now: NOW }).post, false, 'hourly at most');
  const later = routeDigest({ machine: 'PC1', label: 'L', refused: changed, seen, lastAt: +NOW - H, now: NOW });
  assert.equal(later.post, true);
  assert.match(later.body, /New since the last verdict: nrdo0q/);
  const gone = routeDigest({ machine: 'PC1', label: 'L', refused: [], seen, lastAt: 0, now: NOW });
  assert.deepEqual([gone.post, gone.seen], [false, {}]);
  assert.equal(routeDigest({ machine: 'PC1', label: 'L', refused: [r('nrdo0q', 'NEEDS_EXEC')], seen: gone.seen, lastAt: 0, now: NOW }).post, true, 'it came back');
});

test('routeDigest: clone failures from state are reported as CLONE_FAILED; malformed rows and unknown reasons are ignored', () => {
  const g = routeDigest({ machine: 'PC2', label: 'Pilot Harness (Claude Code PC2)', refused: [{ id: 'BAD ID', why: 'SENDER' }, r('abc123', 'NOPE')], extra: [{ id: 'gfb03q', why: 'CLONE_FAILED' }], now: NOW });
  assert.equal(g.post, true);
  assert.deepEqual(g.seen, { gfb03q: 'CLONE_FAILED' });
  assert.ok(g.body.includes(ROUTE_HINTS.CLONE_FAILED));
});

test('postRoute: fixed board, marker and key; addressed to Muse by number; anything else is refused before the board is called', async () => {
  const sent = []; const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' });
  cw.rpc = async (_m, p) => { sent.push(p.arguments); return { content: [{ type: 'text', text: 'Published post #abc123' }] }; };
  assert.equal(await cw.postRoute({ machine: 'PC1', brief: '[ROUTE PC1] 1 task(s) ...', body: 'b', key: 'route-PC1-0123456789abcdef' }), true);
  assert.deepEqual([sent[0].crosswalk, sent[0].for, sent[0].idempotency_key], ['museclaudepilot', POLLER.taskPosterNumbers[0], 'route-PC1-0123456789abcdef']);
  for (const bad of [{ machine: 'PC1', brief: 'hello', key: 'route-PC1-0123456789abcdef' }, { machine: 'PC1', brief: '[ROUTE PC2] x', key: 'route-PC1-0123456789abcdef' },
    { machine: 'PC1', brief: '[ROUTE PC1] x', key: 'route-PC2-0123456789abcdef' }, { machine: 'PCX', brief: '[ROUTE PCX] x', key: 'route-PCX-0123456789abcdef' }]) {
    assert.equal(await cw.postRoute({ ...bad, body: 'b' }), false);
  }
  assert.equal(sent.length, 1);
});

test('isP0: "[P0] ..." and "[EXEC] [P0] ..." only; DEV and REVIEW titles keep their fixed shape', () => {
  for (const t of ['[P0] fix it', ' [p0] fix it', '[EXEC] [P0] trace the failure']) assert.equal(isP0({ title: t }), true, t);
  for (const t of ['[EXEC] trace [P0]', '[DEV] mslugga35/x: [P0] y', 'P0 fix', '[EXEC][P0] no space', '', null]) assert.equal(isP0({ title: t }), false, String(t));
});

test('priority: an urgent [EXEC] [P0] task is picked before older backlog work; a running task is never interrupted', () => {
  const cfg = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: ['x'], exec: { enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC1-exec', task: 'MuseOps-PC1Exec', limitMinutes: 45, budgetUsd: 5 }, execKey: false };
  const t = (id, title, created) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title, details: 'do it', created_at: created });
  const rows = [t('old001', '[EXEC] routine backlog item', '2026-12-02T10:00:00Z'), t('old002', '[EXEC] another routine item', '2026-12-05T10:00:00Z'),
    t('urg001', '[EXEC] [P0] diagnose the overnight failure', '2026-12-19T13:00:00Z')];
  const d = decideRun({ now: NOW, openRows: rows, state: { runs: [], attempts: {} }, running: false, paused: false, cfg });
  assert.deepEqual([d.action, d.taskId], ['RUN', 'urg001']);
  const without = decideRun({ now: NOW, openRows: rows.slice(0, 2), state: { runs: [], attempts: {} }, running: false, paused: false, cfg });
  assert.equal(without.taskId, 'old001', 'otherwise oldest first, unchanged');
  const busy = decideRun({ now: NOW, openRows: rows, state: { runs: [{ taskId: 'old001', startedAt: NOW.toISOString() }], attempts: {} }, running: true, paused: false, cfg });
  assert.notEqual(busy.action, 'RUN', 'one run at a time: priority only decides the NEXT pick');
});

test('postRoute counts only a confirmed post: an error, an empty answer or a 200 without "Published post" is a failure', async () => {
  for (const ans of [{ isError: true }, {}, { content: [{ type: 'text', text: 'refused: write rules' }] }, null]) {
    const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); cw.rpc = async () => ans;
    assert.equal(await cw.postRoute({ machine: 'PC1', brief: '[ROUTE PC1] x', body: 'b', key: 'route-PC1-0123456789abcdef' }), false, JSON.stringify(ans));
  }
});

test('routeDigest: 15 min back-off after a failed try; isP0 is case-exact on [EXEC]', () => {
  const refused = [r('nrdo0q', 'NEEDS_EXEC')];
  assert.equal(routeDigest({ machine: 'PC1', label: 'L', refused, triedAt: +NOW - 5 * 60000, now: NOW }).post, false);
  assert.equal(routeDigest({ machine: 'PC1', label: 'L', refused, triedAt: +NOW - 15 * 60000, now: NOW }).post, true);
  assert.equal(isP0({ title: '[exec] [P0] x' }), false);
  assert.equal(isP0({ title: '[p0] x' }), true);
});
