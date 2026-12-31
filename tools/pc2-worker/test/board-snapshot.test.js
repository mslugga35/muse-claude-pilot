// 2026-12-30 (s1en79): a sleeping chat never saw its next task. Its hooks read one small file this worker writes; these tests hold the
// two promises of that file: it carries nothing but ids and states, and it never says "go on" unless that was just checked.
import { probed, offReading } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkOnce as checkOnceGated, boardSnapshot, writeSnapshot } from '../worker.js';
import { resolveProfile } from '../lib.js';

const checkOnce = probed(checkOnceGated);
const NOW = new Date('2026-12-30T20:00:00Z');
const CHAT = 'Claude Code PC1 session 938e3bf8 (interactive)';
const row = (o = {}) => ({ id: 'abc123', for: CHAT, status: 'open', by: 'you', via: 'Muse', title: 'SECRET title', details: 'SECRET details', note: 'SECRET note', ...o });
const snap = (rows, o = {}) => boardSnapshot({ rows, at: NOW, paused: false, gate: null, ...o });

test('only ids and states leave the worker: no title, details, note or link', () => {
  const s = snap([row({ blocked: 'SECRET reason', claimed_at: '2026-12-30T19:00:00.1+00:00', lease_until: '2026-12-30T21:00:00Z' })]);
  assert.deepEqual(s, { at: NOW.toISOString(), pause: 'none', tasks: [{ id: 'abc123', for: CHAT, status: 'open', blocked: true, waiting: false, claimed_at: '2026-12-30T19:00:00.1+00:00', lease_until: '2026-12-30T21:00:00.000Z' }] });
  assert.ok(!JSON.stringify(s).includes('SECRET'));
});

test('only open tasks for one named chat, filed by the owner account', () => {
  for (const o of [{ for: 'owner' }, { for: 'someone@example.com' }, { for: 'Claude Code PC1' }, { for: 'Claude Code PC1 (interactive)' }, { for: `${CHAT} SECRET` }, { for: undefined },
    { status: 'done' }, { by: 'stranger' }, { by: undefined }, { id: '../../x' }, { id: undefined }]) assert.deepEqual(snap([row(o)]).tasks, [], JSON.stringify(o));
  assert.deepEqual(snap([null, row()]).tasks.map((t) => t.id), ['abc123']);
});

test('blocked and waiting are true or false; a lease that cannot be read never looks free', () => {
  const [a, b, c] = snap([row(), row({ id: 'abc124', after: ['zzz999'] }), row({ id: 'abc125', lease_until: 'soon' })]).tasks;
  assert.deepEqual([a.blocked, a.waiting, b.waiting], [false, false, true]);
  assert.equal(c.lease_until, 'invalid');
});

test('pause says none only when nothing holds the worker', () => {
  assert.equal(snap([]).pause, 'none');
  for (const reason of ['LIMIT_PAUSE', 'OVERAGE_GUARD', 'BILLING_UNKNOWN', 'API_BILLING']) assert.equal(snap([], { gate: { reason } }).pause, reason);
  assert.deepEqual(snap([row()], { paused: true }), { at: NOW.toISOString(), pause: 'PAUSE', tasks: [] });
});

/** One real check on PC1; the board folder sits beside the config folder. */
async function check({ status = true, limits = offReading(NOW), pause = false, lock = false, dryRun = false, readTasks = async () => [row()] } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-')); const home = path.join(base, 'PC1'); const file = path.join(base, 'PC1-board', 'board-snapshot.json');
  fs.mkdirSync(path.join(home, 'runs'), { recursive: true }); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ runs: [], attempts: {}, limits }));
  if (status) { fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, 'OLD'); }
  if (pause) fs.writeFileSync(path.join(home, 'PAUSE'), '');
  if (lock) { fs.mkdirSync(path.join(home, 'poller.lock')); fs.writeFileSync(path.join(home, 'poller.lock', 'owner.json'), JSON.stringify({ token: `${process.pid}-1`, at: NOW.toISOString() })); }
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try {
    const r = await checkOnce({ home, now: NOW, dryRun, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks, profile: resolveProfile('PC1'), freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 1, postDaily: async () => false,
      canSee: async () => true, uptimeImpl: () => 1e6, devImpl: { board: async () => { throw new Error('not needed'); } }, spawnImpl: () => { throw new Error('not needed'); } });
    return { outcome: r.outcome, files: status ? fs.readdirSync(path.dirname(file)) : null, base, text: status ? fs.readFileSync(file, 'utf8') : null };
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
}

test('a check writes the file whole, with the chat\'s task and no pause', async () => {
  const r = await check(); const s = JSON.parse(r.text);
  assert.deepEqual([s.pause, s.tasks.map((t) => t.id)], ['none', ['abc123']]);
  assert.ok(Math.abs(Date.parse(s.at) - NOW) < 60000);
  assert.deepEqual(r.files, ['board-snapshot.json']);
});

test('paid extra usage, a limit and the PAUSE file each reach the chats', async () => {
  assert.equal(JSON.parse((await check({ limits: offReading(NOW, { billing: 'on', overageEnabled: true }) })).text).pause, 'OVERAGE_GUARD');
  assert.equal(JSON.parse((await check({ limits: offReading(NOW, { status: 'rejected', resetsAt: Date.parse('2026-12-31T00:00:00Z') / 1000 }) })).text).pause, 'LIMIT_PAUSE');
  assert.equal(JSON.parse((await check({ pause: true })).text).pause, 'PAUSE');
  assert.equal(JSON.parse((await check({ pause: true, lock: true })).text).pause, 'PAUSE');
});

test('nothing new is known: the old file stays and ages out', async () => {
  assert.equal((await check({ readTasks: async () => { throw new Error('503'); } })).text, 'OLD');
  assert.equal((await check({ lock: true })).text, 'OLD');
  assert.equal((await check({ dryRun: true })).text, 'OLD');
});

test('no board folder: nothing is made, the check goes on as before', async () => {
  const r = await check({ status: false });
  assert.deepEqual(fs.readdirSync(r.base), ['PC1']);
  assert.notEqual(r.outcome, 'CRASH');
  assert.equal(writeSnapshot('', {}), false);
});

test('a file that cannot be replaced leaves no rest behind and says so to the caller', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-')); fs.mkdirSync(path.join(dir, 'board-snapshot.json', 'x'), { recursive: true });
  assert.throws(() => writeSnapshot(dir, { at: 'x' }));
  assert.deepEqual(fs.readdirSync(dir), ['board-snapshot.json']);
});
