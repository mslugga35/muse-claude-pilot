import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeCause, dedupeKey, redactSecrets, parseOutput, processPoll, run, CrosswalkBoard, fixtureRunner, resolveStateFile, sleepSync, parseLinkedTaskId, parseTaskInfo, parseId, loadState, saveState, acquireLock, tagFor, SSH_ARGS, sshRunner, REMOTE_COMMAND, CONFIG,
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

function fakeBoard({ failAdd = false, lostReply = false } = {}) {
  const b = { tasks: [], posts: [], done: [], reopened: [], n: 0, anchors: new Map(), anchorCalls: 0, failAnchor: false, failOpen: false };
  b.postAnchor = async ({ idempotencyKey }) => {
    b.anchorCalls += 1; if (b.failAnchor) throw new Error('anchor post failed');
    if (!b.anchors.has(idempotencyKey)) b.anchors.set(idempotencyKey, `an${b.anchors.size + 1}`); // a retry returns the first post
    return b.anchors.get(idempotencyKey);
  };
  b.addTask = async (t) => {
    if (failAdd) throw new Error('board down');
    b.n += 1; b.tasks.push({ ...t, id: `tk${b.n}` });
    if (lostReply) throw new Error('reply lost');
    return `tk${b.n}`;
  };
  b.findLinkedTask = async (anchorId) => {
    if (b.failOpen) throw new Error('open failed');
    const t = b.tasks.find((x) => x.post === anchorId);
    return t ? { id: t.id, title: t.title, done: !!t.done } : null;
  };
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
  const jwt = ['eyJhbGci' + 'OiJIUzI1NiJ9', 'eyJzdWIi' + 'OiIxMjM0NTY3ODkwIn0', 'abcDEF123_-'].join('.'); // built at run time (secret-scanner false positive)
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

test('cooldown: a key acted on within 24 h is not created again; after 24 h it is', async () => {
  const st = fresh(); const b = fakeBoard();
  const a1 = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts: a1 }), at(0));
  Object.assign(Object.values(st.keys)[0], { taskId: null, closedTaskId: null, closedAt: null }); // task gone from state; failures still there
  const r = await poll(st, b, output({ alerts: a1 }), at(60));
  assert.ok(r.actions.some((a) => a.type === 'COOLDOWN')); assert.equal(b.tasks.length, 1);
  const r2 = await poll(st, b, output({ alerts: a1 }), at(25 * 60));
  assert.ok(!r2.actions.some((a) => a.type === 'COOLDOWN'));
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
  assert.ok(Object.values(saved.keys).every((k) => !k.taskId && !k.lastActionAt && k.pendingTag)); assert.equal(saved.day.created, 0);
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

// ---------- review round 1 ----------
const j2 = (...p) => p.join('');
test('redaction: prefixed names, colon separators, quoted values, JSON, vendor prefixes', () => {
  const cases = [
    [j2('STRIPE_', 'SECRET_', 'KEY=', 'abc123xyz'), 'abc123xyz'], [j2('OPENAI_', 'API_', 'KEY=', 'zzz999'), 'zzz999'], [j2('tok', 'en: ', 'hunter2'), 'hunter2'], [j2('pass', 'word: ', 'p4ss'), 'p4ss'],
    ['{"api_key":"v4lue"}', 'v4lue'], ['token="a b c"', 'a b c'], ["secret: 'two words'", 'two words'], ['DB_PASSWORD = pw1', 'pw1'],
    [j2('sk_', 'live_', 'AAAA1111bbbb'), 'AAAA1111bbbb'], [j2('sk_', 'test_', 'AAAA1111bbbb'), 'AAAA1111bbbb'], [j2('rk_', 'live_', 'CCCC2222dddd'), 'CCCC2222dddd'],
    [j2('sk-', 'proj-', 'EEEE3333ffff'), 'EEEE3333ffff'], [j2('xo', 'xb-', '1234-abcd'), '1234-abcd'], [j2('xo', 'xp-', '1234-abcd'), '1234-abcd'], [j2('xo', 'xa-', '1234-abcd'), '1234-abcd'],
    [j2('gh', 'p_', 'GGGG4444hhhh'), 'GGGG4444hhhh'], [j2('github', '_pat_', '11AAAA_bbbb'), '11AAAA_bbbb'], [j2('wh', 'sec_', 'IIII5555jjjj'), 'IIII5555jjjj'],
  ];
  for (const [input, secret] of cases) assert.ok(!redactSecrets(`err ${input} end`).includes(secret), `leaked from: ${input} -> ${redactSecrets(input)}`);
  assert.ok(redactSecrets('STRIPE_SECRET_KEY=abc').includes('STRIPE_SECRET_KEY=[REDACTED]'));
  assert.ok(redactSecrets('timeout talking to api').includes('timeout talking to api'));
});

test('lost reply: the add reached the board, the next poll adopts it by tag instead of creating a duplicate', async () => {
  const st = fresh(); const b = fakeBoard({ lostReply: true });
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  const r = await poll(st, b, output({ alerts }), at(0));
  assert.equal(r.errors.length, 1); assert.equal(b.tasks.length, 1);
  const ks = Object.values(st.keys)[0];
  assert.equal(ks.pendingTag, tagFor(ks.key)); assert.ok(b.tasks[0].details.includes(`Tag: ${ks.pendingTag}`));
  b.addTask = async () => { throw new Error('must not create a second task'); };
  const r2 = await poll(st, b, output({ alerts }), at(5));
  assert.equal(r2.errors.length, 0); assert.equal(r2.actions[0].type, 'ADOPT'); assert.equal(ks.taskId, 'tk1'); assert.equal(ks.pendingTag, null);
});

test('pending key whose add never reached the board creates ONE task with the same tag', async () => {
  const st = fresh(); const bad = fakeBoard({ failAdd: true }); const good = fakeBoard();
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, bad, output({ alerts }), at(0));
  const tag = Object.values(st.keys)[0].pendingTag;
  await poll(st, good, output({ alerts }), at(5));
  assert.equal(good.tasks.length, 1); assert.ok(good.tasks[0].details.includes(tag));
});

test('persist throwing after a successful add: the pending tag is already on disk, so the next process adopts', async () => {
  const st = fresh(); const b = fakeBoard(); let calls = 0; let disk = null;
  const persist = () => { calls += 1; if (calls === 3) throw new Error('disk full'); disk = JSON.stringify(st); };
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  const r = await processPoll({ parsed: parseOutput(output({ alerts }), at(0)), state: st, board: b, now: at(0), persist });
  assert.equal(b.tasks.length, 1); assert.equal(r.errors.length, 1);
  const st2 = JSON.parse(disk); // what a restarted process would load
  assert.ok(Object.values(st2.keys)[0].pendingTag && !Object.values(st2.keys)[0].taskId);
  const r2 = await poll(st2, b, output({ alerts }), at(5));
  assert.equal(b.tasks.length, 1); assert.equal(r2.actions[0].type, 'ADOPT');
});

test('rollup is also write-ahead: a lost rollup reply is adopted, not duplicated', async () => {
  const st = fresh(); const b = fakeBoard();
  const mk = (names) => output({ alerts: names.flatMap((n) => [0, 1, 2].map((i) => alertLine(n, 'x', T0 - (i + 1) * 60000))) });
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const real = b.addTask; b.addTask = async (t) => { const id = await real(t); if (/rollup/.test(t.title)) throw new Error('reply lost'); return id; };
  const r = await poll(st, b, mk(names), at(0));
  assert.equal(r.errors.length, 1); assert.ok(st.day.rollupPending);
  const n = b.tasks.length; b.addTask = async () => { throw new Error('no second rollup'); };
  const r2 = await poll(st, b, mk(names), at(5));
  assert.equal(b.tasks.length, n); assert.equal(r2.errors.length, 0); assert.ok(st.day.rollupTaskId);
});

test('concurrent run: a held lock makes the second run exit without ssh or board calls; stale lock is taken over', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-')); const file = path.join(dir, 'autofail-state.json');
  const release = acquireLock(file);
  assert.ok(release);
  let sshCalled = false; const b = fakeBoard();
  const r = await run({ runSsh: async () => { sshCalled = true; return ''; }, board: b, stateFile: file, now: new Date() });
  assert.equal(r.skipped, 'LOCKED'); assert.equal(sshCalled, false); assert.equal(b.tasks.length, 0);
  release();
  const again = acquireLock(file); assert.ok(again); again();
  const held = acquireLock(file); assert.ok(held);
  const old = new Date(Date.now() - 20 * 60 * 1000); fs.utimesSync(`${file}.lock`, old, old);
  const r2 = acquireLock(file); assert.ok(r2, 'stale lock (older than 15 min) is taken over'); r2();
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test('saveState uses a unique temp name and leaves no temp file behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-')); const file = path.join(dir, 'autofail-state.json');
  saveState(file, { a: 1 }); saveState(file, { a: 2 });
  assert.deepEqual(fs.readdirSync(dir), ['autofail-state.json']); assert.equal(loadState(file).a, 2);
});

test('prune: keys quiet for 7 days with no task are dropped; keys with a task or a recent close are kept', async () => {
  const st = fresh(); const b = fakeBoard();
  const old = T0 - 8 * 24 * 3600e3;
  st.keys.stale = { key: 'stale', job: 's', kind: 'job', events: [], lastEventTs: old, taskId: null, consecutive: 0 };
  st.keys.open = { key: 'open', job: 'o', kind: 'job', events: [], lastEventTs: old, taskId: 'tkX', consecutive: 0 };
  st.keys.closed = { key: 'closed', job: 'c', kind: 'job', events: [], lastEventTs: old, taskId: null, closedTaskId: 'tkY', closedAt: T0 - 3600e3, consecutive: 0 };
  await poll(st, b, output(), at(0));
  assert.deepEqual(Object.keys(st.keys).sort(), ['closed', 'open']);
});

test('unit task closes when absent from --failed on 2 consecutive polls (not after 1)', async () => {
  const st = fresh(); const b = fakeBoard();
  const o = output({ units: ['foo.service loaded failed failed Foo'] });
  await poll(st, b, o, at(0)); await poll(st, b, o, at(10)); assert.equal(b.tasks.length, 1);
  assert.match(b.tasks[0].details, /absent from systemctl --failed/);
  await poll(st, b, output(), at(20)); assert.equal(b.done.length, 0);
  await poll(st, b, o, at(30)); await poll(st, b, output(), at(40)); assert.equal(b.done.length, 0); // back in between: counter restarted
  await poll(st, b, output(), at(50)); assert.equal(b.done.length, 1); assert.match(b.done[0].note, /absent/);
});

test('a failed board write does not reset the consecutive trigger', async () => {
  const st = fresh(); const bad = fakeBoard({ failAdd: true }); const good = fakeBoard();
  const o = output({ units: ['foo.service loaded failed failed Foo'] });
  await poll(st, bad, o, at(0)); await poll(st, bad, o, at(10)); // triggered, write fails
  assert.equal(bad.tasks.length, 0);
  await poll(st, good, output(), at(20)); // unit gone for one poll: trigger must stay pending
  assert.equal(good.tasks.length, 1);
});

test('reopen on a SINGLE re-failure within 7 days, with no cooldown', async () => {
  const st = fresh(); const b = fakeBoard();
  const a1 = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts: a1 }), at(0));
  await poll(st, b, output({ alerts: a1, oks: [okLine('j', T0 + 60000)] }), at(2));
  assert.equal(b.done.length, 1);
  const r = await poll(st, b, output({ alerts: [...a1, alertLine('j', 'x', T0 + 3 * 60000)], oks: [okLine('j', T0 + 60000)] }), at(5));
  assert.equal(r.actions[0].type, 'REOPEN'); assert.deepEqual(b.reopened, ['tk1']); assert.equal(b.tasks.length, 1);
});

test('remote command filters to the last 26 h before the tail; unmatched lines are counted, not dropped silently', () => {
  assert.ok(REMOTE_COMMAND.indexOf("date -u -d '26 hours ago'") < REMOTE_COMMAND.indexOf('tail -n 3000'));
  assert.ok(!/>/.test(REMOTE_COMMAND));
  const p = parseOutput(output({ alerts: [alertLine('j', 'x', T0 - 60000), 'weird ALERT: line without a timestamp', '/var/log/dailyai-cron/j.log:garbage ALERT: y'] }), at(0));
  assert.equal(p.events.length, 1); assert.equal(p.unmatched, 2);
});

test('rollup post idempotency key hashes the sorted key list (different set, different key)', async () => {
  const st = fresh(); const b = fakeBoard();
  const mk = (names) => output({ alerts: names.flatMap((n) => [0, 1, 2].map((i) => alertLine(n, 'x', T0 - (i + 1) * 60000))) });
  await poll(st, b, mk(['a', 'b', 'c', 'd', 'e', 'f']), at(0));
  await poll(st, b, mk(['a', 'b', 'c', 'd', 'e', 'f', 'g']), at(5));
  await poll(st, b, mk(['a', 'b', 'c', 'd', 'e', 'f', 'h']), at(6));
  const keys = b.posts.map((p) => p.idempotencyKey);
  assert.equal(keys.length, 2); assert.notEqual(keys[0], keys[1]); assert.match(keys[0], /^autofail-roll-2026-12-04-[0-9a-f]{16}$/);
});


// ---------- review round 2 ----------
test('ReDoS: 50k-character pathological inputs redact in under 50 ms each', () => {
  const inputs = ['a'.repeat(50000), 'key'.repeat(17000), `token${' '.repeat(50000)}`, `key=${'"'.repeat(50000)}`, `${'k'.repeat(25000)}key${'e'.repeat(25000)}`, 'key: '.repeat(10000), `password="${'x '.repeat(25000)}`];
  for (const input of inputs) {
    const t0 = process.hrtime.bigint(); redactSecrets(input); const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 50, `took ${ms} ms for ${input.slice(0, 12)}`);
  }
  assert.ok(redactSecrets('x'.repeat(5000)).length <= 2003);
  assert.equal(redactSecrets('a\nSTRIPE_SECRET_KEY=abc').split('\n')[1], 'STRIPE_SECRET_KEY=[REDACTED]');
});

test('anchor protocol: anchor is posted first, then tasks add carries post: <anchorId>', async () => {
  const st = fresh(); const b = fakeBoard();
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts }), at(0));
  assert.equal(b.anchors.size, 1); assert.match([...b.anchors.keys()][0], /^autofail-autofail:[0-9a-f]{12}-2026-12-04$/);
  assert.equal(b.tasks[0].post, 'an1');
  const ks = Object.values(st.keys)[0]; assert.equal(ks.anchorId, null); assert.equal(ks.taskId, 'tk1');
});

test('lost reply on tasks add: the anchor is stored and the next poll adopts the linked task', async () => {
  const st = fresh(); const b = fakeBoard({ lostReply: true });
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts }), at(0));
  const ks = Object.values(st.keys)[0];
  assert.equal(ks.anchorId, 'an1'); assert.ok(ks.pendingTag);
  b.addTask = async () => { throw new Error('must not create a second task'); };
  const r = await poll(st, b, output({ alerts }), at(5));
  assert.equal(r.errors.length, 0); assert.equal(r.actions[0].type, 'ADOPT'); assert.equal(ks.taskId, 'tk1'); assert.equal(ks.anchorId, null);
});

test('anchor post failure: nothing created, key stays pending; retry reuses the same idempotency key', async () => {
  const st = fresh(); const b = fakeBoard(); b.failAnchor = true;
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  const r = await poll(st, b, output({ alerts }), at(0));
  assert.equal(r.errors.length, 1); assert.equal(b.tasks.length, 0);
  const ks = Object.values(st.keys)[0]; assert.ok(ks.pendingTag); assert.ok(!ks.anchorId); assert.equal(ks.triggerPending, true);
  b.failAnchor = false;
  await poll(st, b, output({ alerts }), at(5));
  await poll(st, b, output({ alerts }), at(6));
  assert.equal(b.tasks.length, 1); assert.equal(b.anchors.size, 1);
});

test('open failure on a pending key: nothing is created and the key stays pending', async () => {
  const st = fresh(); const b = fakeBoard({ lostReply: true });
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts }), at(0));
  b.failOpen = true; b.addTask = async () => { throw new Error('must not create'); };
  const r = await poll(st, b, output({ alerts }), at(5));
  assert.equal(r.errors.length, 1); assert.equal(b.tasks.length, 1); assert.ok(Object.values(st.keys)[0].pendingTag);
});

test('no linked task found on a pending key: tasks add is called again with the same anchor', async () => {
  const st = fresh(); const b = fakeBoard({ failAdd: true });
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts }), at(0));
  const good = fakeBoard(); good.anchors = b.anchors; // same board, add works now
  await poll(st, good, output({ alerts }), at(5));
  assert.equal(good.tasks.length, 1); assert.equal(good.tasks[0].post, 'an1');
});

test('a reopen failure does not set triggerPending (only a failed create does)', async () => {
  const st = fresh(); const b = fakeBoard();
  const a1 = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts: a1 }), at(0));
  await poll(st, b, output({ alerts: a1, oks: [okLine('j', T0 + 60000)] }), at(2));
  b.reopenTask = async () => { throw new Error('reopen failed'); };
  const r = await poll(st, b, output({ alerts: [...a1, alertLine('j', 'x', T0 + 3 * 60000)], oks: [okLine('j', T0 + 60000)] }), at(5));
  assert.equal(r.errors.length, 1); assert.ok(!Object.values(st.keys)[0].triggerPending);
});

test('adopt only [AUTOFAIL] tasks: a linked task with another title is ignored', async () => {
  const st = fresh(); const b = fakeBoard({ lostReply: true });
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts }), at(0));
  b.tasks[0].title = 'someone else task';
  const r = await poll(st, b, output({ alerts }), at(5));
  assert.ok(!r.actions.some((a) => a.type === 'ADOPT')); assert.equal(b.tasks.length, 2); // created its own, linked to the same anchor
});

test('adopted task that is already done is reopened, not duplicated', async () => {
  const st = fresh(); const b = fakeBoard({ lostReply: true });
  const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  await poll(st, b, output({ alerts }), at(0));
  b.tasks[0].done = true;
  const r = await poll(st, b, output({ alerts }), at(5));
  assert.equal(r.actions[0].type, 'REOPEN'); assert.deepEqual(b.reopened, ['tk1']); assert.equal(b.tasks.length, 1);
  assert.equal(Object.values(st.keys)[0].taskId, 'tk1');
});

test('reopens count toward the daily cap: past it the key goes to the rollup', async () => {
  const st = fresh(); const b = fakeBoard();
  const mk = (names, extra = 0) => output({ alerts: names.flatMap((n) => [0, 1, 2].map((i) => alertLine(n, 'x', T0 - (i + 1) * 60000)).concat(extra ? [alertLine(n, 'x', T0 + 3 * 60000)] : [])), oks: names.map((n) => okLine(n, T0 + 60000)) });
  await poll(st, b, mk(['a', 'b']), at(0));
  await poll(st, b, mk(['a', 'b']), at(2)); // both closed by a real OK
  assert.equal(b.done.length, 2);
  st.day.created = 4;
  const r = await poll(st, b, mk(['a', 'b'], 1), at(5));
  assert.equal(r.actions.filter((a) => a.type === 'REOPEN').length, 1); assert.equal(st.day.created, 5);
  assert.ok(r.actions.some((a) => a.type === 'ROLLUP')); assert.equal(b.reopened.length, 1);
});

test('stale lock takeover creates a fresh lock atomically and never renames a lock back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-')); const file = path.join(dir, 'autofail-state.json');
  const first = acquireLock(file); assert.ok(first);
  assert.equal(acquireLock(file), null); // live lock: back off
  const old = new Date(Date.now() - 20 * 60 * 1000); fs.utimesSync(`${file}.lock`, old, old);
  const second = acquireLock(file); assert.ok(second);
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('stale')));
  assert.equal(acquireLock(file), null); // the fresh lock is live
  first(); // the old owner's release must not remove the new owner's lock (token differs)
  assert.ok(fs.existsSync(`${file}.lock`));
  second(); assert.ok(!fs.existsSync(`${file}.lock`));
});


// ---------- review round 4 ----------
// Header lines captured from the live board (open on a post linked to a task, and on a post with no link).
const LINKED = '--- post #mo0ees in museclaudepilot by you via <agent> on <date>, task: #jpxz1q (open) BUILD (owner v38): repeated ... ---';
const UNLINKED = '--- post #mo0ees in museclaudepilot by you via <agent> on <date> BUILD (owner v38): repeated ... ---';
test('parser: the verbatim linked header returns { id, status }; the no-link header returns null', () => {
  assert.deepEqual(parseLinkedTaskId(`${LINKED}\nbody text`, 'mo0ees'), { id: 'jpxz1q', status: 'open' });
  assert.deepEqual(parseLinkedTaskId(LINKED.replace('(open)', '(done)'), 'mo0ees'), { id: 'jpxz1q', status: 'done' });
  assert.equal(parseLinkedTaskId(`${UNLINKED}\nbody mentions task: #zzzzzz (open) but not in the header`, 'mo0ees'), null);
  assert.equal(parseLinkedTaskId('{"id":"mo0ees","task":null}', 'mo0ees'), null);
});

test('parser fails closed: header missing, other post id, JSON shapes, plain-text link formats all THROW', () => {
  const bad = [
    '', 'nothing useful', 'Post p1abc\nlinked task: t9x8y7', 'task: #jpxz1q (open)', // no header line
    '{"id":"mo0ees","task":"jpxz1q"}', '{"id":"mo0ees","tasks":[{"id":"jpxz1q"}]}', '{"id":"mo0ees"}', '{"tasks":[1]}', // JSON, not an explicit null/[]
    LINKED.replace('#mo0ees', '#other1'), // a different post
    LINKED.replace('post #mo0ees in', 'post #mo0ees2 in'), // id that only starts with ours
    '--- post #mo0ees in museclaudepilot ..., task: #(open) x ---', // link marker but unreadable
  ];
  for (const text of bad) assert.throws(() => parseLinkedTaskId(text, 'mo0ees'), /open reply|bad anchor/, `should throw: ${text.slice(0, 50)}`);
  assert.throws(() => parseLinkedTaskId(LINKED, 'bad id!'), /bad anchor/);
});

test('reply parsers: ids and task info', () => {
  assert.equal(parseId('{"id":"abc123"}'), 'abc123'); assert.equal(parseId('posted id: k3n9x2'), 'k3n9x2'); assert.equal(parseId('nothing'), null);
  assert.deepEqual(parseTaskInfo('{"id":"t","title":"[AUTOFAIL] j: x","status":"done"}'), { title: '[AUTOFAIL] j: x', done: true });
  assert.deepEqual(parseTaskInfo('title: [AUTOFAIL] j: x\nstatus: open'), { title: '[AUTOFAIL] j: x', done: false });
  assert.throws(() => parseTaskInfo('{"id":"t"}'), /no title/);
});

test('CrosswalkBoard.findLinkedTask: linked [AUTOFAIL] task, none linked, foreign task; unreadable replies throw', async () => {
  const mk = (open, get) => { const b = new CrosswalkBoard({ key: 'k' }); b.tool = async (name) => (name === 'open' ? open() : get()); return b; };
  const info = '{"id":"jpxz1q","title":"[AUTOFAIL] j: x","status":"open"}';
  assert.deepEqual(await mk(() => LINKED, () => info).findLinkedTask('mo0ees'), { id: 'jpxz1q', title: '[AUTOFAIL] j: x', done: false });
  assert.equal((await mk(() => LINKED.replace('(open)', '(done)'), () => info).findLinkedTask('mo0ees')).done, true);
  assert.equal(await mk(() => UNLINKED, () => info).findLinkedTask('mo0ees'), null);
  assert.equal(await mk(() => LINKED, () => '{"title":"other","status":"open"}').findLinkedTask('mo0ees'), null);
  await assert.rejects(() => mk(() => { throw new Error('open failed'); }, () => '').findLinkedTask('mo0ees'), /open failed/);
  await assert.rejects(() => mk(() => '{"id":"mo0ees","task":"jpxz1q"}', () => info).findLinkedTask('mo0ees'), /open reply/);
});

test('lifecycle from fixtures: two polls create ONE [TEST] task, a third poll with a newer OK closes it', async () => {
  const fx = (n) => fixtureRunner(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'fixtures', n));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-'));
  const prod = resolveStateFile({ stateDir: dir }); const file = resolveStateFile({ stateDir: dir, label: 'TEST' });
  assert.notEqual(file, prod); assert.match(file, /autofail-state-TEST\.json$/);
  const b = fakeBoard();
  const go = (name, iso) => run({ runSsh: fx(name), board: b, stateFile: file, now: new Date(iso), label: 'TEST' });
  const r1 = await go('fail-1.txt', '2026-12-04T15:01:00Z'); assert.equal(r1.ok, true); assert.equal(b.tasks.length, 0);
  const r2 = await go('fail-2.txt', '2026-12-04T15:06:00Z'); assert.equal(r2.ok, true);
  assert.equal(b.tasks.length, 1); assert.ok(b.tasks[0].title.startsWith('[AUTOFAIL][TEST] fixture-job:'));
  assert.match([...b.anchors.keys()][0], /^autofail-autofail:test-[0-9a-f]{12}-2026-12-04$/);
  const r3 = await go('ok.txt', '2026-12-04T15:11:00Z'); assert.equal(r3.ok, true);
  assert.equal(b.done.length, 1); assert.equal(b.done[0].id, 'tk1');
  assert.equal(fs.existsSync(prod), false); // production state untouched
});

test('run-autofail.ps1: DPAPI key file, key set only for the child, never echoed, missing key logs AUTOFAIL_KEY_MISSING', () => {
  const ps = fs.readFileSync(new URL('../run-autofail.ps1', import.meta.url), 'utf8');
  assert.match(ps, /board-key\.dpapi/); assert.match(ps, /ConvertTo-SecureString/); assert.match(ps, /AUTOFAIL_KEY_MISSING/);
  assert.match(ps, /exit 2/); assert.match(ps, /Remove-Item Env:CROSSWALK_AUTOFAIL_KEY/);
  assert.ok(!/Write-Host|Write-Output|Out-File|echo /i.test(ps)); // nothing prints
  assert.ok(!/Add-Content[^\n]*\$env:CROSSWALK/i.test(ps)); // the key never reaches a log line
});

test('lock race: if the token in the lock file changed after 50 ms, the run exits and leaves the other lock alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-')); const file = path.join(dir, 'autofail-state.json'); const lock = `${file}.lock`;
  const r = acquireLock(file, Date.now(), 15 * 60 * 1000, () => fs.writeFileSync(lock, JSON.stringify({ token: 'someone-else', at: new Date().toISOString() })));
  assert.equal(r, null);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'someone-else');
  const t0 = Date.now(); sleepSync(50); assert.ok(Date.now() - t0 >= 45);
});

// ---------- review round 5 ----------
test('an empty JSON array is ambiguous and throws; only the exact header without a task link is "no link"', () => {
  assert.throws(() => parseLinkedTaskId('[]', 'mo0ees'), /open reply/);
  assert.throws(() => parseLinkedTaskId('  [ ]  ', 'mo0ees'), /open reply/);
  assert.equal(parseLinkedTaskId(UNLINKED, 'mo0ees'), null);
});

test('label validation: bad labels are rejected before any state path is built; CLI needs --label with --fixture/--now', async () => {
  for (const bad of ['../x', 'a', 'TEST/..', 'TEST\\x', 'T E', 'T'.repeat(17), '1TEST']) assert.throws(() => resolveStateFile({ stateDir: os.tmpdir(), label: bad }), /bad label/, bad);
  assert.match(resolveStateFile({ stateDir: os.tmpdir(), label: 'TEST_1-b'.toUpperCase() }), /autofail-state-TEST_1-B\.json$/);
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-'));
  const runJs = fileURLToPath(new URL('../run.js', import.meta.url));
  const fx = fileURLToPath(new URL('../fixtures/fail-1.txt', import.meta.url));
  for (const args of [['--fixture', fx], ['--now', '2026-12-04T15:00:00Z'], ['--label', '../evil', '--fixture', fx]]) {
    const r = spawnSync(process.execPath, [runJs, '--dry-run', '--state-dir', dir, ...args], { encoding: 'utf8' });
    assert.notEqual(r.status, 0, args.join(' ')); assert.deepEqual(fs.readdirSync(dir), []); // nothing was created
  }
});

test('run-autofail.ps1 loads the key whenever -DryRun is not set (also with -Fixture)', () => {
  const ps = fs.readFileSync(new URL('../run-autofail.ps1', import.meta.url), 'utf8');
  assert.match(ps, /if \(-not \$DryRun\) \{/); assert.ok(!/-not \$DryRun -and -not \$Fixture/.test(ps));
});

test('update, reopen and rollup idempotency keys are label-scoped like the anchor keys', async () => {
  const st = fresh(); const b = fakeBoard(); const alerts = [0, 1, 2].map((i) => alertLine('j', 'x', T0 - (i + 1) * 60000));
  const go = (text, now) => processPoll({ parsed: parseOutput(text, now), state: st, board: b, now, label: 'TEST' });
  await go(output({ alerts }), at(0));
  await go(output({ alerts, oks: [okLine('j', T0 + 60000)] }), at(2));
  await go(output({ alerts: [...alerts, alertLine('j', 'x', T0 + 3 * 60000)], oks: [okLine('j', T0 + 60000)] }), at(5)); // reopen
  const mk = (names) => output({ alerts: names.flatMap((n) => [0, 1, 2].map((i) => alertLine(n, 'x', T0 - (i + 1) * 60000))) });
  await go(mk(['a', 'b', 'c', 'd', 'e', 'f']), at(6)); await go(mk(['a', 'b', 'c', 'd', 'e', 'f', 'g']), at(7)); // rollup post
  const keys = b.posts.map((p) => p.idempotencyKey);
  assert.ok(keys.length >= 2 && keys.every((k) => k.startsWith('autofail-test-')), keys.join(','));
});
