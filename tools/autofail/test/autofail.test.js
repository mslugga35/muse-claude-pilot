import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeCause, dedupeKey, redactSecrets, parseOutput, processPoll, run, loadState, SSH_ARGS, sshRunner, REMOTE_COMMAND, CONFIG,
} from '../autofail.js';

const T0 = Date.parse('2026-12-04T15:00:00Z');
const at = (min) => new Date(T0 + min * 60000);
const stamp = (ms) => new Date(ms).toISOString().replace('.000', '');
const FAKE_PREFIX = ['sk', 'ant', 'api03'].join('-'); // built at runtime so no secret-shaped literal sits in the source

function output({ units = [], alerts = [], oks = [] } = {}) {
  return ['===FAILED===', ...units, '===ALERTS===', ...alerts, '===OK===', ...oks, '===END==='].join('\n');
}
const alertLine = (job, cause, ms) => `/var/log/dailyai-cron/${job}.log:${stamp(ms)} [${job}] ALERT: ${cause}`;
const okLine = (job, ms) => `/var/log/dailyai-cron/${job}.log:${stamp(ms)} [${job}] OK (12 picks)`;

function fakeBoard({ failAdd = false } = {}) {
  const b = { tasks: [], posts: [], done: [], reopened: [], n: 0 };
  b.addTask = async (t) => { if (failAdd) throw new Error('board down'); b.n += 1; b.tasks.push(t); return `tk${b.n}`; };
  b.addPost = async (p) => { b.posts.push(p); };
  b.doneTask = async (id, note) => { b.done.push({ id, note }); };
  b.reopenTask = async (id) => { b.reopened.push(id); };
  return b;
}
const fresh = () => ({ version: 1, keys: {}, day: { date: '', created: 0 } });
async function poll(state, board, text, now) {
  return processPoll({ parsed: parseOutput(text, now), state, board, now });
}

test('normalization strips numbers, percentages, dollars, timestamps and hex', () => {
  const a = normalizeCause('disk 91% full, spent $12.50 at 2026-12-04T15:00:02Z id 0xDEADBEEF abc1234def run 42');
  const b = normalizeCause('disk 7% full, spent $3 at 2026-12-05T01:02:03Z id 0x1234 ff00aa99bb run 7');
  assert.equal(a, b);
  assert.equal(dedupeKey('ai-picks', 'Timeout after 30s'), dedupeKey('ai-picks', 'timeout after 45s'));
  assert.notEqual(dedupeKey('ai-picks', 'timeout'), dedupeKey('other', 'timeout'));
  assert.notEqual(dedupeKey('ai-picks', 'timeout'), dedupeKey('ai-picks', 'auth failed'));
});

test('redaction covers tokens, bearer, JWT, long runs and key=/token=/secret=', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_-';
  const s = redactSecrets(`k ${FAKE_PREFIX}-AbC_123-xyz Bearer abc.def-123 ${jwt} token=hunter2 key=abc secret=zzz ${'a1b2c3d4'.repeat(5)} QWxhZGRpbjpvcGVuIHNlc2FtZTEyMzQ1Njc4OTBBYmM=`);
  for (const bad of ['AbC_123', 'abc.def-123', 'eyJzdWIi', 'hunter2', '=abc', 'zzz', 'a1b2c3d4a1b2', 'QWxhZGRpbjpvcGVu']) assert.ok(!s.includes(bad), `${bad} leaked: ${s}`);
  assert.ok(s.includes('token=[REDACTED]'));
  assert.equal(redactSecrets('log /var/log/dailyai-cron/ai-picks.log failed'), 'log /var/log/dailyai-cron/ai-picks.log failed');
});

test('parse: units, alerts inside 26 h, latest real OK; ignores noise units; skipped is not OK', () => {
  const now = at(0);
  const p = parseOutput(output({
    units: ['foo.service loaded failed failed Foo daemon', 'user@1000.service loaded failed failed User Manager', 'run-r1.scope loaded failed failed x', 'session-3.scope loaded failed failed y'],
    alerts: [alertLine('ai-picks', 'api 500', T0 - 3600e3), alertLine('ai-picks', 'old', T0 - 30 * 3600e3)],
    oks: [okLine('ai-picks', T0 - 1000), `/var/log/dailyai-cron/x.log:${stamp(T0)} [x] OK (skipped, refused)`, `/var/log/dailyai-cron/y.log:${stamp(T0)} [y] SKIPPED run`],
  }), now);
  assert.deepEqual(p.events.map((e) => e.job).sort(), ['ai-picks', 'foo.service']);
  assert.equal(p.okAt['ai-picks'], T0 - 1000);
  assert.equal(p.okAt.x, undefined);
  assert.equal(p.okAt.y, undefined);
});

test('parse fails closed on garbage and missing markers', () => {
  assert.throws(() => parseOutput('hello', at(0)), /marker/);
  assert.throws(() => parseOutput(output({ units: ['garbage line here'] }), at(0)), /failed-units/);
  assert.throws(() => parseOutput(output({ alerts: ['no timestamp ALERT: x'] }), at(0)), /alerts/);
});

test('ssh uses an argument array and a constant read-only command', async () => {
  assert.equal(SSH_ARGS[SSH_ARGS.length - 2], 'hetzner');
  assert.equal(SSH_ARGS[SSH_ARGS.length - 1], REMOTE_COMMAND);
  assert.ok(SSH_ARGS.includes('BatchMode=yes') && SSH_ARGS.includes('ConnectTimeout=15'));
  assert.ok(!/[>]|\brm\b|\btee\b|\bmv\b|systemctl (restart|stop|start)/.test(REMOTE_COMMAND));
  let seen;
  const run1 = sshRunner({ execFileImpl: (cmd, args, opts, cb) => { seen = { cmd, args }; cb(null, 'out'); } });
  assert.equal(await run1(), 'out');
  assert.equal(seen.cmd, 'ssh'); assert.ok(Array.isArray(seen.args));
});

test('trigger: 3 failures in 24 h creates ONE task; the same key is not duplicated', async () => {
  const st = fresh(); const b = fakeBoard();
  const alerts = [0, 1, 2].map((i) => alertLine('ai-picks', `api 50${i}`, T0 - (i + 1) * 3600e3));
  const r = await poll(st, b, output({ alerts }), at(0));
  assert.equal(b.tasks.length, 1);
  assert.equal(b.tasks[0].title.startsWith('[AUTOFAIL] ai-picks:'), true);
  assert.equal(b.tasks[0].for, 'Muse');
  assert.match(b.tasks[0].details, /First failure/); assert.match(b.tasks[0].details, /Log: \/var\/log\/dailyai-cron\/ai-picks.log/);
  assert.equal(r.actions[0].type, 'CREATE');
  await poll(st, b, output({ alerts }), at(5));
  assert.equal(b.tasks.length, 1);
});

test('trigger: 2 consecutive polls with a fresh failure each; a single poll does not trigger', async () => {
  const st = fresh(); const b = fakeBoard();
  await poll(st, b, output({ alerts: [alertLine('j', 'boom', T0 - 60000)] }), at(0));
  assert.equal(b.tasks.length, 0);
  await poll(st, b, output({ alerts: [alertLine('j', 'boom', T0 - 60000)] }), at(5)); // same old line: not a new failure
  assert.equal(b.tasks.length, 0);
  await poll(st, b, output({ alerts: [alertLine('j', 'boom', T0 - 60000), alertLine('j', 'boom', T0 + 4 * 60000)] }), at(5));
  assert.equal(b.tasks.length, 0); // fresh now, but the previous poll was not fresh: only 1 consecutive
  await poll(st, b, output({ alerts: [alertLine('j', 'boom', T0 - 60000), alertLine('j', 'boom', T0 + 4 * 60000), alertLine('j', 'boom', T0 + 9 * 60000)] }), at(10));
  assert.equal(b.tasks.length, 1);
});

test('systemd unit failing in 2 consecutive polls triggers; noise units never do', async () => {
  const st = fresh(); const b = fakeBoard();
  const o = output({ units: ['foo.service loaded failed failed Foo', 'user@0.service loaded failed failed U'] });
  await poll(st, b, o, at(0)); assert.equal(b.tasks.length, 0);
  await poll(st, b, o, at(10)); assert.equal(b.tasks.length, 1);
  assert.match(b.tasks[0].title, /foo\.service/);
});

test('storm cap: 5 new tasks per day then ONE rollup, later overflow only posts to the rollup', async () => {
  const st = fresh(); const b = fakeBoard();
  const mk = (names) => output({ alerts: names.flatMap((n) => [0, 1, 2].map((i) => alertLine(n, 'x', T0 - (i + 1) * 60000))) });
  await poll(st, b, mk(['a', 'b', 'c', 'd', 'e', 'f', 'g']), at(0));
  assert.equal(b.tasks.length, 6); // 5 + rollup
  assert.match(b.tasks[5].title, /rollup: 2 more/); assert.match(b.tasks[5].details, /- f:/); assert.match(b.tasks[5].details, /- g:/);
  await poll(st, b, mk(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']), at(5));
  assert.equal(b.tasks.length, 6); // h goes to the rollup as a post
  assert.equal(b.posts.length, 1); assert.equal(b.posts[0].task, 'tk6'); assert.match(b.posts[0].body, /- h:/);
});

test('cooldown: a key acted on within 24 h is not acted on again; after 24 h it is', async () => {
  const st = fresh(); const b = fakeBoard();
  const a1 = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts: a1, oks: [] }), at(0));
  assert.equal(b.tasks.length, 1);
  // real OK closes it, then it fails again 2 h later: reopen blocked by the 24 h cooldown
  await poll(st, b, output({ alerts: a1, oks: [okLine('j', T0 + 60000)] }), at(2));
  assert.equal(b.done.length, 1);
  const again = (base) => [0, 1, 2].map((i) => alertLine('j', 'x', base + i * 60000));
  const r = await poll(st, b, output({ alerts: again(T0 + 2 * 3600e3), oks: [okLine('j', T0 + 60000)] }), at(3 * 60));
  assert.ok(r.actions.some((a) => a.type === 'COOLDOWN'));
  assert.equal(b.reopened.length, 0);
  const r2 = await poll(st, b, output({ alerts: again(T0 + 25 * 3600e3), oks: [okLine('j', T0 + 60000)] }), at(26 * 60 + 5));
  assert.ok(r2.actions.some((a) => a.type === 'REOPEN'));
});

test('auto-close only on a real OK newer than the last failure', async () => {
  const st = fresh(); const b = fakeBoard();
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts }), at(0));
  // older OK: no close
  await poll(st, b, output({ alerts, oks: [okLine('j', T0 - 3600e3)] }), at(5));
  assert.equal(b.done.length, 0);
  // skipped/refused: no close
  await poll(st, b, output({ alerts, oks: [`/var/log/dailyai-cron/j.log:${stamp(T0 + 600e3)} [j] SKIPPED (lock held)`, `/var/log/dailyai-cron/j.log:${stamp(T0 + 600e3)} [j] OK (skipped: refused)`] }), at(10));
  assert.equal(b.done.length, 0);
  // real OK after last failure: close with a note
  await poll(st, b, output({ alerts, oks: [okLine('j', T0 + 900e3)] }), at(15));
  assert.equal(b.done.length, 1); assert.equal(b.done[0].id, 'tk1'); assert.match(b.done[0].note, /real OK/);
  assert.equal(st.keys[Object.keys(st.keys)[0]].taskId, null);
});

test('reopen within 7 days of an auto-close (same task reopened, not a new one)', async () => {
  const st = fresh(); const b = fakeBoard();
  const a1 = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts: a1 }), at(0));
  await poll(st, b, output({ alerts: a1, oks: [okLine('j', T0 + 60000)] }), at(1));
  const day3 = 3 * 24 * 60;
  const again = [0, 1, 2].map((i) => alertLine('j', 'x', T0 + day3 * 60000 + i * 60000));
  const r = await poll(st, b, output({ alerts: again, oks: [okLine('j', T0 + 60000)] }), at(day3 + 5));
  assert.deepEqual(b.reopened, ['tk1']);
  assert.equal(r.actions[0].type, 'REOPEN');
  assert.equal(b.tasks.length, 1);
});

test('after 7 days a new task is created instead of a reopen', async () => {
  const st = fresh(); const b = fakeBoard();
  const a1 = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts: a1 }), at(0));
  await poll(st, b, output({ alerts: a1, oks: [okLine('j', T0 + 60000)] }), at(1));
  const d = 8 * 24 * 60;
  const again = [0, 1, 2].map((i) => alertLine('j', 'x', T0 + d * 60000 + i * 60000));
  await poll(st, b, output({ alerts: again, oks: [okLine('j', T0 + 60000)] }), at(d + 5));
  assert.equal(b.reopened.length, 0); assert.equal(b.tasks.length, 2);
});

test('at most one count update per key per day', async () => {
  const st = fresh(); const b = fakeBoard();
  const base = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts: base }), at(0));
  const more = (n) => Array.from({ length: n }, (_, i) => alertLine('j', 'x', T0 + (i + 1) * 120000));
  await poll(st, b, output({ alerts: [...base, ...more(1)] }), at(3));
  await poll(st, b, output({ alerts: [...base, ...more(2)] }), at(5));
  assert.equal(b.posts.length, 0); // the creation day counts as that day's update
  const nextDay = T0 + 24 * 3600e3 + 3600e3;
  const d2 = [0, 1, 2].map((i) => alertLine('j', 'x', nextDay + i * 60000));
  await poll(st, b, output({ alerts: [...more(2), ...d2.slice(0, 1)] }), new Date(nextDay + 90000));
  await poll(st, b, output({ alerts: [...more(2), ...d2] }), new Date(nextDay + 5 * 60000));
  assert.equal(b.posts.length, 1);
  assert.equal(b.posts[0].task, 'tk1');
  assert.equal(b.tasks.length, 1);
});

test('secrets in the cause never reach the board', async () => {
  const st = fresh(); const b = fakeBoard();
  const alerts = [0, 1, 2].map((i) => alertLine('j', `auth failed token=${FAKE_PREFIX}-SECRETVALUE${i} Bearer abc.def.ghi`, T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts }), at(0));
  assert.equal(b.tasks.length, 1);
  assert.ok(!/SECRETVALUE|abc\.def\.ghi/.test(JSON.stringify(b.tasks)));
  assert.ok(!/SECRETVALUE/.test(Object.keys(st.keys)[0]));
});

test('fail closed: ssh error creates nothing and returns not ok', async () => {
  const b = fakeBoard(); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-'));
  const file = path.join(dir, 'autofail-state.json');
  const r = await run({ runSsh: async () => { throw new Error('ssh failed: timeout'); }, board: b, stateFile: file, now: at(0) });
  assert.equal(r.ok, false); assert.equal(b.tasks.length, 0); assert.equal(fs.existsSync(file), false);
  const r2 = await run({ runSsh: async () => 'garbage', board: b, stateFile: file, now: at(0) });
  assert.equal(r2.ok, false); assert.equal(b.tasks.length, 0); assert.equal(fs.existsSync(file), false);
});

test('fail closed: a board error leaves the key unhandled and is retried next poll', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-'));
  const file = path.join(dir, 'autofail-state.json');
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  const bad = fakeBoard({ failAdd: true });
  const r = await run({ runSsh: async () => output({ alerts }), board: bad, stateFile: file, now: at(0) });
  assert.equal(r.ok, false); assert.equal(r.errors.length, 1);
  const saved = loadState(file);
  assert.ok(Object.values(saved.keys).every((k) => !k.taskId && !k.lastActionAt)); assert.equal(saved.day.created, 0);
  const good = fakeBoard();
  const r2 = await run({ runSsh: async () => output({ alerts }), board: good, stateFile: file, now: at(5) });
  assert.equal(r2.ok, true); assert.equal(good.tasks.length, 1);
  assert.equal(Object.values(loadState(file).keys)[0].taskId, 'tk1');
});

test('dry run writes neither the board nor the state file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-'));
  const file = path.join(dir, 'autofail-state.json');
  const b = fakeBoard();
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  const r = await run({ runSsh: async () => output({ alerts }), board: b, stateFile: file, now: at(0), dryRun: true });
  assert.equal(r.actions[0].type, 'CREATE'); assert.equal(b.tasks.length, 0); assert.equal(fs.existsSync(file), false);
});

test('config sanity', () => { assert.equal(CONFIG.dailyNewCap, 5); assert.equal(CONFIG.assignee, 'Muse'); });
