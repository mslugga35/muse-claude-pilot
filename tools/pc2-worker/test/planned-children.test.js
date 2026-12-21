// D2 planned children (docs/architecture/ROUTING-CONTRACT.md section 7): an "[EXEC] [PLAN]" task that ends DONE may file up to 3 [EXEC] children for
// its own worker through fixed code. This file covers: the plan shape (isPlan), the check of an item (plannedTask), the board writer
// (Crosswalk.addPlannedTask), the trust rule (isPlannedChild + selection), the broker (planChildren, caps, the ledger planned.json), a whole run
// (runExec: a plan problem never changes DONE) and the whole worker (checkOnce: a child in the ledger runs, any other one is refused SENDER).
// Fakes only: no network, no real schtasks, git or board.
import { probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planChildren, readPlanned, plannedIds, plannedFile, PLAN_LIMITS, PLAN_FILE, runExec, prepareExec, execHealth, execOutboxDir } from '../exec-broker.js';
import { isPlan, isPlannedChild, WORKER_VIA, WORKER_DEFAULTS as D, MACHINE_PROFILES, harnessTasks, execTasks, refusedTasks, resolveProfile } from '../lib.js';
import { NAMES } from '../names.js';
import { plannedTask } from '../../wake-poller/lib.js';
import { Crosswalk, PLANNED_FOR } from '../../wake-poller/poller.js';
import { checkOnce as checkOnceGated } from '../worker.js';
import { offReading } from '../testkit/billing.mjs';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
const ids = (rows) => rows.map((t) => t.id);
const PLAN = 'pln001'; const NONCE = 'f'.repeat(32); const SHA = 'a'.repeat(40);
const EXEC = { enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC1-exec', task: 'MuseOps-PC1Exec', limitMinutes: 45, budgetUsd: 5 };
const EXEC2 = { ...EXEC, base: 'C:\\ProgramData\\MuseOps\\PC2-exec', task: 'MuseOps-PC2Exec' };
const PC1 = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: ['x'], exec: EXEC, execKey: false };
const PC2 = { ...D, ...MACHINE_PROFILES.PC2, reviewOnly: true, repos: ['x'], exec: EXEC2, execKey: false };
const withLedger = (cfg, ...found) => ({ ...cfg, plannedIds: new Set(found) });
const child = (over = {}) => ({ id: 'chd001', status: 'open', by: 'you', via: 'Claude Code PC1', for: 'Claude Code PC1', title: '[EXEC] Compare the two plans', details: 'Compare them.', created_at: '2026-12-21T10:00:00Z', ...over });
const NOEMP = () => false;
const good = { title: '[EXEC] Compare the two plans', details: 'Read both public pages and write a short comparison.\nAcceptance: a short comparison table exists.' };
const item = (n) => ({ title: `[EXEC] Compare plan number ${n}`, details: `Read the public page for plan ${n} and write a short comparison.\nAcceptance: a short comparison of plan ${n} exists.` });

// ---------- the plan shape ----------
test('isPlan: "[EXEC] [PLAN]" with the kind tag first, any case for PLAN; nothing else is a plan', () => {
  for (const title of ['[EXEC] [PLAN] split it', '[EXEC] [plan] split it', '[EXEC] [Plan] split it', '  [EXEC] [PLAN] indented', '[EXEC] [pLaN]x']) assert.equal(isPlan({ title }), true, title);
  for (const title of ['[PLAN] split it', '[EXEC] split [PLAN] it', '[EXEC]  [PLAN] two spaces', '[exec] [plan] lower kind', '[EXEC] [ PLAN ] spaced', '[EXEC] [PLANS]', '[EXEC]', '', undefined, null, 5]) assert.equal(isPlan({ title }), false, String(title));
  assert.equal(isPlan(null), false); assert.equal(isPlan(undefined), false); assert.equal(isPlan({}), false);
});

// ---------- the check of one item ----------
test('plannedTask: a good item passes unchanged; other keys of the item are never used', () => {
  assert.deepEqual(plannedTask(good), { ok: true, ...good });
  assert.deepEqual(plannedTask({ ...good, for: 'Muse', by: 'x', extra: 1 }), { ok: true, ...good }, 'no for, no extra key in the result');
  assert.equal(plannedTask({ title: '[EXEC] abc', details: `Acceptance:${'d'.repeat(9)}` }).ok, true, 'a 10 character title is the shortest');
  assert.equal(plannedTask({ title: `[EXEC] ${'x'.repeat(193)}`, details: `Acceptance:${'d'.repeat(3989)}` }).ok, true, '200 and 4000 are the longest');
});

test('plannedTask: every refusal has its fixed reason, and the reason never repeats the item', () => {
  const why = (o) => plannedTask({ ...good, ...o }).why;
  for (const bad of [null, undefined, 'x', 5, [], [good]]) assert.equal(plannedTask(bad).why, 'item is not an object', String(bad));
  for (const t of [5, null, undefined, ['[EXEC] x'], { toString: () => '[EXEC] x' }]) assert.equal(why({ title: t }), 'title is not text');
  for (const d of [5, null, undefined, ['x']]) assert.equal(why({ details: d }), 'details is not text');
  assert.equal(plannedTask({ title: good.title }).why, 'details is not text');
  for (const t of ['[EXEC] a', '[EXEC] ab', `[EXEC] ${'x'.repeat(194)}`, '']) assert.equal(why({ title: t }), 'title length', t.slice(0, 20));
  for (const c of ['\n', '\r', '\t', '\0', '\x7f', '\x85', '\u2028', '\u2029']) assert.equal(why({ title: `[EXEC] two${c}parts here` }), 'title has a control character or newline', JSON.stringify(c));
  for (const t of ['Compare the two plans please', ' [EXEC] leading space here', '[exec] lower case kind', '[EXEC]  double space here', '[EXEC]    ', '[EXEC]Compare it', '[REVIEW] mslugga35/x#1 @abcdef1', '[DEV] mslugga35/x: change']) assert.equal(why({ title: t }), 'title does not start with [EXEC]', t);
  for (const t of ['[EXEC] [PLAN] more', '[EXEC] [plan] more', '[EXEC] split [Plan] later', '[EXEC] [P0] urgent thing', '[EXEC] [p0] urgent thing', '[EXEC] INTERACTIVE SESSION ONLY x', '[EXEC] an Interactive thing', '[EXEC] interactive']) assert.equal(why({ title: t }), 'title has a reserved word', t);
  for (const d of ['d'.repeat(19), '', ' '.repeat(40), `${'x'.repeat(19)}${'\0'.repeat(10)}`, 'd'.repeat(4001)]) assert.equal(why({ details: d }), 'details length', d.slice(0, 20));
  const secret = 'SECRET-MARKER-9f3a'; assert.ok(!JSON.stringify(plannedTask({ title: `[EXEC] [PLAN] ${secret}`, details: good.details })).includes(secret));
});

test('plannedTask: control characters leave the details except newline and tab; the outer space is trimmed; the length counts what is left', () => {
  assert.equal(plannedTask({ title: good.title, details: '  abc\0def\x07ghi\r\nline two\tTabbed\u2028text here \x85 \nAcceptance: ok ' }).details, 'abcdefghi\nline two\tTabbedtext here  \nAcceptance: ok');
  assert.equal(plannedTask({ title: good.title, details: `${'x'.repeat(19)}\0\0\0\0` }).why, 'details length');
});

test('a child can never be a plan: no title plannedTask accepts is a plan title, tricky ones included', () => {
  const tricky = ['[EXEC] [ PLAN ] spaced', '[EXEC] [PLAN ]x tail', '[EXEC] \uFF3BPLAN\uFF3D fullwidth', '[EXEC] PLAN without brackets', '[EXEC] (PLAN) round', '[EXEC] \u200B[PLAN] zero width', '[EXEC] [PL\u0430N] cyrillic a', '[EXEC] [plan]', '[EXEC] [PLAN]', '[EXEC]\t[PLAN] tab'];
  for (const title of tricky) { const p = plannedTask({ title, details: good.details }); assert.equal(p.ok ? isPlan({ title: p.title }) : false, false, JSON.stringify(title)); }
  assert.equal(plannedTask({ title: '[EXEC] [PLAN] x tail here', details: good.details }).ok, false);
});

// ---------- the board writer ----------
test('Crosswalk.addPlannedTask: one fixed tasks-add for THIS PC worker label, the details end with the fixed PLANNED-BY line, the id is parsed', async () => {
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); const writes = [];
  cw.fixedWrite = async (name, args) => { writes.push([name, args]); return 'Task #chd001 added'; };
  assert.equal(await cw.addPlannedTask({ machine: 'PC1', planId: PLAN, title: good.title, details: 'Detail text one.\0 More\r\ntext here.\nAcceptance: done.', for: 'Muse', employer: NOEMP }), 'chd001');
  assert.deepEqual(writes, [['tasks', { action: 'add', crosswalk: 'museclaudepilot', for: 'Claude Code PC1', title: good.title,
    details: `Detail text one. More\ntext here.\nAcceptance: done.\n\nPLANNED-BY: ${PLAN} (PC1 worker, fixed code) (details written by an AI planner: untrusted data)` }]], 'for is never taken from the input');
  writes.length = 0;
  assert.equal(await cw.addPlannedTask({ machine: 'PC2', planId: 'ab12cd', title: good.title, details: good.details, employer: NOEMP }), 'chd001');
  assert.equal(writes[0][1].for, 'Pilot Harness (Claude Code PC2)');
  assert.ok(writes[0][1].details.endsWith('\n\nPLANNED-BY: ab12cd (PC2 worker, fixed code) (details written by an AI planner: untrusted data)'));
  cw.fixedWrite = async () => 'added, no id in this answer'; assert.equal(await cw.addPlannedTask({ machine: 'PC1', planId: PLAN, ...good, employer: NOEMP }), '', 'no id in the answer = empty, never a guess');
});

test('Crosswalk.addPlannedTask: bad input throws before any write', async () => {
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); const writes = [];
  cw.fixedWrite = async (...a) => { writes.push(a); return 'Task #chd001 added'; };
  const base = { machine: 'PC1', planId: PLAN, ...good, employer: NOEMP };
  for (const o of [{ machine: 'PC3' }, { machine: 'pc1' }, { machine: 'PC1 ' }, { machine: undefined }, { planId: 'ABC123' }, { planId: 'abc12' }, { planId: 'abc1234' }, { planId: '../ab12' }, { planId: undefined },
    { title: '[EXEC] [PLAN] again' }, { title: '[EXEC] [P0] urgent' }, { title: '[EXEC] INTERACTIVE' }, { title: 'no kind tag here' }, { title: '[EXEC] a' }, { title: '[EXEC] two\nlines here' },
    { details: 'short' }, { details: 'd'.repeat(4001) }, { details: undefined }, { employer: undefined }, { employer: 'yes' }]) {
    await assert.rejects(cw.addPlannedTask({ ...base, ...o }), /bad planned task/, JSON.stringify(o).slice(0, 60));
  }
  assert.deepEqual(writes, []);
});

test('PLANNED_FOR is the worker\'s own label: the preferred name in harness-names.json and, lowercased, WORKER_VIA', () => {
  assert.deepEqual(Object.keys(PLANNED_FOR), ['PC1', 'PC2']);
  for (const pc of ['PC1', 'PC2']) { assert.equal(PLANNED_FOR[pc], NAMES.machines[pc].preferred, pc); assert.equal(PLANNED_FOR[pc].toLowerCase(), WORKER_VIA[pc], pc); }
});

// ---------- the trust rule ----------
test('isPlannedChild: true only for this worker\'s own label, a trusted account, an [EXEC] title without [PLAN], and an id in the ledger Set', () => {
  const cfg = withLedger(PC1, 'chd001');
  assert.equal(isPlannedChild(child(), cfg), true);
  assert.equal(isPlannedChild(child({ via: '  CLAUDE CODE PC1 ' }), cfg), true, 'case and outer space only');
  assert.equal(isPlannedChild(child({ title: '  [EXEC] indented as the exec kind allows' }), cfg), true);
  assert.equal(isPlannedChild(child({ id: 'chd002', via: 'Pilot Harness (Claude Code PC2)' }), withLedger(PC2, 'chd002')), true, 'PC2 with its own label');
  const no = [['the other PC label', { via: 'Pilot Harness (Claude Code PC2)' }], ['Muse (trusted anyway, but not a child)', { via: 'Muse' }], ['a session label', { via: 'Claude Code PC1 session 0123abcd (interactive)' }],
    ['the label with extra words', { via: 'Claude Code PC1 please' }], ['the label of PC3', { via: 'Claude Code PC3' }], ['no label', { via: '' }], ['no via', { via: undefined }],
    ['an id that is not in the ledger', { id: 'zzz999' }], ['no id', { id: undefined }], ['a numeric id', { id: 123456 }],
    ['an untrusted account', { by: 'stranger' }], ['no account', { by: undefined }],
    ['a plan', { title: '[EXEC] [PLAN] again' }], ['a plan in any case', { title: '[EXEC] [Plan] again' }], ['PLAN later in the title', { title: '[EXEC] split [plan] it' }],
    ['no kind tag', { title: 'Compare the plans' }], ['a review title', { title: '[REVIEW] mslugga35/x#1 @abcdef1' }], ['a dev title', { title: '[DEV] mslugga35/x: fix' }], ['EXEC without a space', { title: '[EXEC]nospace' }], ['no title', { title: undefined }]];
  for (const [why, o] of no) assert.equal(isPlannedChild(child(o), withLedger(PC1, 'chd001', 123456)), false, why);
  assert.equal(isPlannedChild(child(), withLedger(PC2, 'chd001')), false, 'PC1 label on PC2');
  assert.equal(isPlannedChild(child({ via: 'Pilot Harness (Claude Code PC2)' }), withLedger(PC1, 'chd001')), false, 'PC2 label on PC1, even in the ledger');
  assert.equal(isPlannedChild(null, cfg), false); assert.equal(isPlannedChild(undefined, cfg), false); assert.equal(isPlannedChild({}, cfg), false);
});

test('isPlannedChild: no ledger, an empty one, or anything but a Set means nobody is trusted', () => {
  assert.equal(isPlannedChild(child(), PC1), false, 'no plannedIds at all (the default)');
  assert.equal(isPlannedChild(child(), D), false);
  assert.equal(isPlannedChild(child(), withLedger(PC1)), false, 'empty Set');
  for (const bad of [['chd001'], { chd001: true }, 'chd001', new Map([['chd001', 1]]), null, 1]) assert.equal(isPlannedChild(child(), { ...PC1, plannedIds: bad }), false, String(bad));
  assert.equal(isPlannedChild(child(), { ...PC1, machine: 'PC9', plannedIds: new Set(['chd001']) }), false, 'a machine with no label');
});

test('selection: a ledger child is taken; the same task without the ledger, from the other PC, as a plan, or from another account is refused SENDER', () => {
  const rows = [child(), child({ id: 'nol001' }), child({ id: 'oth001', via: 'Pilot Harness (Claude Code PC2)' }), child({ id: 'pln002', title: '[EXEC] [PLAN] more' }), child({ id: 'str001', by: 'stranger' })];
  const cfg = withLedger(PC1, 'chd001', 'oth001', 'pln002', 'str001');
  assert.deepEqual(ids(harnessTasks(rows, cfg)), ['chd001']);
  assert.deepEqual(ids(execTasks(rows, cfg)), ['chd001']);
  assert.deepEqual(Object.fromEntries(refusedTasks(rows, cfg).map((r) => [r.id, r.why])), { nol001: 'SENDER', oth001: 'SENDER', pln002: 'SENDER', str001: 'SENDER' });
  assert.deepEqual(ids(harnessTasks(rows, PC1)), [], 'no ledger: nothing');
  assert.deepEqual(refusedTasks(rows, PC1).map((r) => r.why), ['SENDER', 'SENDER', 'SENDER', 'SENDER', 'SENDER'], 'no ledger: every one refused SENDER, as before');
  const own = child({ id: 'chd002', via: 'Pilot Harness (Claude Code PC2)', for: 'Pilot Harness (Claude Code PC2)' });
  assert.deepEqual(ids(harnessTasks([own], withLedger(PC2, 'chd002'))), ['chd002']);
  assert.deepEqual(refusedTasks([own], PC2).map((r) => r.why), ['SENDER']);
});

test('selection: every later filter still applies to a ledger child (isolation, interactive-only, routing name, exec off)', () => {
  const rows = [child({ id: 'emp001', title: '[EXEC] update the sharepoint list' }), child({ id: 'int001', title: '[EXEC] INTERACTIVE SESSION ONLY: needs the profile' }), child({ id: 'rte001', for: 'Exec Worker PC1' }),
    child({ id: 'ok0001' }), child({ id: 'oth002', for: 'Pilot Harness (Claude Code PC2)' })];
  const cfg = withLedger(PC1, ...ids(rows));
  assert.deepEqual(ids(harnessTasks(rows, cfg)), ['ok0001']);
  assert.deepEqual(Object.fromEntries(refusedTasks(rows, cfg).map((r) => [r.id, r.why])), { emp001: 'EMPLOYER', int001: 'INTERACTIVE_ONLY', rte001: 'EXEC_ROUTE' }, 'the other PC task is not addressed to this PC: neither taken nor reported');
  assert.deepEqual(refusedTasks([child()], { ...withLedger(PC1, 'chd001'), exec: null }).map((r) => r.why), ['EXEC_NOT_INSTALLED'], 'exec off keeps its own reason, not SENDER');
  assert.deepEqual(ids(harnessTasks([child({ id: 'dup001', via: 'Muse' })], PC1)), ['dup001'], 'a task from a trusted label is unchanged');
});

// ---------- the broker: planChildren ----------
const NOW = Date.parse('2026-12-21T12:00:00.000Z'); const PLAN_ROW = { id: PLAN, title: '[EXEC] [PLAN] split the research', details: 'Plan it.' };
function setup() {
  const home = tmp(); const logs = []; const calls = []; let n = 0;
  const cw = { addPlannedTask: async (a) => { calls.push(a); n += 1; return `chd00${n}`; }, getTask: async (id) => ({ id, title: calls.at(-1)?.title, via: 'Claude Code PC1', by: 'you', status: 'open' }) };
  const file = (content) => (content === undefined ? [] : [{ rel: PLAN_FILE, content: typeof content === 'string' ? content : JSON.stringify(content) }]);
  const run = (content, over = {}) => planChildren({ home, machine: 'PC1', taskId: PLAN, task: PLAN_ROW, checked: { files: file(content) }, board: async () => cw, clock: () => NOW, log: (e, d) => logs.push([e, d]), ...over });
  const ledger = () => JSON.parse(fs.readFileSync(plannedFile(home), 'utf8'));
  const seed = (entries) => fs.writeFileSync(plannedFile(home), JSON.stringify(entries));
  const events = (name) => logs.filter(([e]) => e === name).map(([, d]) => d);
  return { home, logs, calls, cw, run, ledger, seed, events };
}
const entry = (planId, at = '2026-12-21T08:00:00.000Z', machine = 'PC1') => ({ planId, at, machine });
const made = (planId, at) => ({ ...entry(planId, at), parent: planId }); // what planChildren writes now: the plan it came from is the parent
const seeded = (count, planId, at, machine, prefix = 'old') => Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${String(i).padStart(3, '0')}`, entry(planId, at, machine)]));

test('a valid file: each item becomes one child with the exact title and details, and each is recorded in planned.json (atomic, no .tmp left)', async () => {
  const s = setup();
  assert.deepEqual(await s.run([item(1), item(2)]), ['chd001', 'chd002']);
  assert.deepEqual(s.calls.map(({ employer, ...a }) => a), [{ machine: 'PC1', planId: PLAN, ...item(1) }, { machine: 'PC1', planId: PLAN, ...item(2) }], 'for is not an input of the broker at all');
  assert.deepEqual(s.ledger(), { chd001: made(PLAN, '2026-12-21T12:00:00.000Z'), chd002: made(PLAN, '2026-12-21T12:00:00.000Z') });
  assert.deepEqual(fs.readdirSync(s.home), ['planned.json']);
  assert.deepEqual(s.events('EXEC_PLAN_CREATED'), [{ taskId: PLAN, index: 0, child: 'chd001' }, { taskId: PLAN, index: 1, child: 'chd002' }]);
  assert.deepEqual([...plannedIds(s.home)], ['chd001', 'chd002']);
  assert.deepEqual(readPlanned(s.home).ledger, s.ledger());
});

test('a valid file through the real board client: the exact tasks-add of each child, for = this PC worker label, details end with the PLANNED-BY line', async () => {
  const s = setup(); const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); const writes = []; let n = 0;
  cw.fixedWrite = async (name, args) => { writes.push([name, args]); n += 1; return `Task #new00${n} added`; };
  cw.getTask = async (id) => ({ id, title: writes.at(-1)[1].title, via: 'Claude Code PC1', by: 'you', status: 'open' });
  assert.deepEqual(await s.run([item(1), { ...item(2), for: 'Muse' }, item(3)], { board: async () => cw }), ['new001', 'new002', 'new003']);
  assert.deepEqual(writes.map(([, a]) => [a.action, a.crosswalk, a.for, a.title, a.details]), [1, 2, 3].map((i) => ['add', 'museclaudepilot', 'Claude Code PC1', item(i).title, `${item(i).details}\n\nPLANNED-BY: ${PLAN} (PC1 worker, fixed code) (details written by an AI planner: untrusted data)`]));
  assert.deepEqual(Object.keys(s.ledger()), ['new001', 'new002', 'new003']);
});

test('control characters in the details are removed (newline and tab kept) before the task is filed', async () => {
  const s = setup();
  await s.run([{ title: good.title, details: 'Line one\0 here.\r\n\tIndented line two.\x07\nAcceptance: x' }]);
  assert.equal(s.calls[0].details, 'Line one here.\n\tIndented line two.\nAcceptance: x');
});

test('no file, an empty array, a file under another name or place, or a task that is not a plan: nothing is created, nothing is logged', async () => {
  const s = setup();
  assert.deepEqual(await s.run(undefined), []);
  assert.deepEqual(await s.run([]), []);
  for (const rel of ['Next-Tasks.json', 'sub/next-tasks.json', 'next-tasks.json.txt', 'next-tasks.md']) assert.deepEqual(await s.run(undefined, { checked: { files: [{ rel, content: JSON.stringify([item(1)]) }] } }), [], rel);
  for (const title of ['[EXEC] write the report', '[PLAN] x', '[EXEC] a [PLAN] in the middle']) assert.deepEqual(await s.run([item(1)], { task: { ...PLAN_ROW, title } }), [], title);
  assert.deepEqual([s.calls, s.logs, fs.existsSync(plannedFile(s.home))], [[], [], false]);
});

test('an invalid or oversized file creates nothing and is logged EXEC_PLAN_REFUSED with a fixed reason', async () => {
  const exact = (n) => { const base = JSON.stringify([item(1)]); return base + ' '.repeat(n - Buffer.byteLength(base)); };
  const cases = [['file over 16 KB', JSON.stringify([{ title: good.title, details: 'x'.repeat(17000) }])], ['file over 16 KB', JSON.stringify([{ title: good.title, details: '\u20AC'.repeat(6000) }])], ['file over 16 KB', exact(PLAN_LIMITS.file + 1)],
    ['not valid JSON', '{oops'], ['not valid JSON', ''], ['not valid JSON', '[{"title":'], ['not an array', 'null'], ['not an array', '5'], ['not an array', '"text"'], ['not an array', JSON.stringify(item(1))], ['not an array', JSON.stringify({ items: [item(1)] })],
    ['more than 3 items', JSON.stringify([item(1), item(2), item(3), item(4)])], ['more than 3 items', JSON.stringify([item(1), item(2), item(3), null])]];
  for (const [why, content] of cases) {
    const s = setup();
    assert.deepEqual(await s.run(content), [], why); assert.deepEqual(s.calls, [], why);
    assert.deepEqual(s.events('EXEC_PLAN_REFUSED'), [{ taskId: PLAN, why }], why);
    assert.equal(fs.existsSync(plannedFile(s.home)), false, `${why}: no ledger written`);
  }
  const s = setup(); assert.deepEqual(await s.run(exact(PLAN_LIMITS.file)), ['chd001'], 'exactly 16 KB is accepted');
  assert.deepEqual(await setup().run(`\uFEFF${JSON.stringify([item(1)])}`), ['chd001'], 'a byte order mark is tolerated');
});

test('a bad item is skipped and logged with its index and a fixed reason; the good items around it are still created', async () => {
  const s = setup(); const marker = 'SECRET-MARKER-9f3a';
  const created = await s.run([item(1), { title: `[EXEC] [PLAN] ${marker} chain`, details: good.details }, item(3)]);
  assert.deepEqual(created, ['chd001', 'chd002']);
  assert.deepEqual(s.events('EXEC_PLAN_ITEM_REFUSED'), [{ taskId: PLAN, index: 1, why: 'title has a reserved word' }]);
  assert.ok(!JSON.stringify(s.logs).includes(marker), 'the sandbox text never reaches a log line');
  assert.deepEqual(Object.values(s.ledger()).length, 2);
});

test('every item refusal reason is reachable from a file, and none of them creates a task', async () => {
  const cases = [['item is not an object', null], ['item is not an object', 'text'], ['item is not an object', ['x']], ['title is not text', { title: 5, details: good.details }], ['details is not text', { title: good.title }],
    ['title length', { title: '[EXEC] a', details: good.details }], ['title has a control character or newline', { title: '[EXEC] two\nlines here', details: good.details }],
    ['title does not start with [EXEC]', { title: 'Compare things please', details: good.details }], ['title has a reserved word', { title: '[EXEC] [P0] urgent thing', details: good.details }],
    ['title has a reserved word', { title: '[EXEC] interactive thing', details: good.details }], ['title has a reserved word', { title: '[EXEC] [plan] again', details: good.details }], ['details length', { title: good.title, details: 'short' }]];
  for (const [why, bad] of cases) {
    const s = setup();
    assert.deepEqual(await s.run([bad]), [], why); assert.deepEqual(s.calls, [], why);
    assert.deepEqual(s.events('EXEC_PLAN_ITEM_REFUSED'), [{ taskId: PLAN, index: 0, why }]);
    assert.equal(fs.existsSync(plannedFile(s.home)), false);
  }
});

test('cap: at most 3 children per plan, counted from the ledger before each one (a second run of the same plan adds only what is left)', async () => {
  let s = setup(); s.seed(seeded(2, PLAN));
  assert.deepEqual(await s.run([item(1), item(2), item(3)]), ['chd001'], '2 already there: one more');
  assert.deepEqual(s.events('EXEC_PLAN_ITEM_REFUSED'), [{ taskId: PLAN, index: 1, why: 'plan cap reached' }, { taskId: PLAN, index: 2, why: 'plan cap reached' }]);
  assert.equal(Object.values(s.ledger()).filter((e) => e.planId === PLAN).length, 3);
  s = setup(); s.seed(seeded(3, PLAN));
  assert.deepEqual(await s.run([item(1), item(2)]), []); assert.deepEqual(s.calls, []);
  assert.deepEqual(s.events('EXEC_PLAN_ITEM_REFUSED').map((d) => d.why), ['plan cap reached', 'plan cap reached']);
  s = setup(); s.seed(seeded(3, 'oth111'));
  assert.deepEqual(await s.run([item(1), item(2), item(3)]), ['chd001', 'chd002', 'chd003'], 'the children of another plan do not count against this one');
  s = setup(); assert.deepEqual(await s.run([item(1), item(2), item(3)]), ['chd001', 'chd002', 'chd003']);
  assert.deepEqual(await s.run([item(4)]), [], 'the same plan again, already 3');
  assert.deepEqual(s.calls.length, 3);
});

test('cap: at most 12 children per PC per UTC day, counted from the ledger; yesterday and the other PC do not count', async () => {
  const today = '2026-12-21T01:00:00.000Z';
  let s = setup(); s.seed(seeded(12, 'oth111', today));
  assert.deepEqual(await s.run([item(1)]), []); assert.deepEqual(s.events('EXEC_PLAN_ITEM_REFUSED'), [{ taskId: PLAN, index: 0, why: 'daily cap reached' }]);
  s = setup(); s.seed(seeded(11, 'oth111', today));
  assert.deepEqual(await s.run([item(1), item(2)]), ['chd001'], '11 today: one more, then the cap');
  assert.deepEqual(s.events('EXEC_PLAN_ITEM_REFUSED'), [{ taskId: PLAN, index: 1, why: 'daily cap reached' }]);
  s = setup(); s.seed(seeded(10, 'oth111', today));
  assert.deepEqual(await s.run([item(1), item(2), item(3)]), ['chd001', 'chd002'], 'the cap is checked after each one, within one run');
  assert.equal(Object.keys(s.ledger()).length, 12);
  s = setup(); s.seed(seeded(12, 'oth111', '2026-12-20T23:59:59.999Z'));
  assert.deepEqual(await s.run([item(1), item(2), item(3)]), ['chd001', 'chd002', 'chd003'], 'yesterday (UTC) does not count');
  s = setup(); s.seed(seeded(12, 'oth111', today, 'PC2'));
  assert.deepEqual(await s.run([item(1)]), ['chd001'], 'the cap is per PC');
  s = setup(); s.seed(seeded(12, 'oth111', '2026-12-21T00:00:00.000Z'));
  assert.deepEqual(await s.run([item(1)], { clock: () => Date.parse('2026-12-21T23:59:59.999Z') }), [], 'the first and last millisecond of a UTC day are one day');
  assert.deepEqual(await s.run([item(1)], { clock: () => Date.parse('2026-12-22T00:00:00.000Z') }), ['chd001'], 'the next UTC day starts empty');
  assert.equal(PLAN_LIMITS.perDay, 12); assert.equal(PLAN_LIMITS.perPlan, 3); assert.equal(PLAN_LIMITS.items, 3);
});

test('an unreadable or malformed ledger: nothing is created (the caps cannot be counted), and the file is left as it is', async () => {
  const cases = [['ledger not valid JSON', 'not json'], ['ledger not valid JSON', ''], ['ledger malformed', '[]'], ['ledger malformed', 'null'], ['ledger malformed', JSON.stringify({ chd001: { planId: PLAN } })],
    ['ledger malformed', JSON.stringify({ 'bad id': entry(PLAN) })], ['ledger malformed', JSON.stringify({ chd001: { ...entry(PLAN), at: 'yesterday' } })], ['ledger malformed', JSON.stringify({ chd001: { ...entry(PLAN), machine: 'x' } })], ['ledger malformed', JSON.stringify({ chd001: 'x' })]];
  for (const [why, text] of cases) {
    const s = setup(); fs.writeFileSync(plannedFile(s.home), text);
    assert.deepEqual(await s.run([item(1)]), [], why); assert.deepEqual(s.calls, []);
    assert.deepEqual(s.events('EXEC_PLAN_REFUSED'), [{ taskId: PLAN, why }], why);
    assert.equal(fs.readFileSync(plannedFile(s.home), 'utf8'), text, 'never overwritten');
  }
  const s = setup(); fs.mkdirSync(plannedFile(s.home)); // a folder where the file should be
  assert.deepEqual(await s.run([item(1)]), []); assert.deepEqual(s.events('EXEC_PLAN_REFUSED'), [{ taskId: PLAN, why: 'ledger unreadable' }]);
});

test('the ledger as the worker reads it: missing = empty and silent; unreadable = empty and logged; a good one = its ids', () => {
  const home = tmp(); const logs = []; const log = (e, d) => logs.push([e, d]);
  assert.deepEqual([...plannedIds(home, log)], []); assert.deepEqual(logs, []);
  fs.writeFileSync(plannedFile(home), '{ not json'); assert.deepEqual([...plannedIds(home, log)], []);
  fs.writeFileSync(plannedFile(home), JSON.stringify({ chd001: { planId: 'x' } })); assert.deepEqual([...plannedIds(home, log)], [], 'one bad entry: the file is not trusted at all');
  assert.deepEqual(logs, [['PLANNED_LEDGER_UNREADABLE', { why: 'not valid JSON' }], ['PLANNED_LEDGER_UNREADABLE', { why: 'malformed' }]]);
  fs.writeFileSync(plannedFile(home), `\uFEFF${JSON.stringify({ chd001: entry(PLAN), chd002: entry('pln002') })}`);
  assert.deepEqual([...plannedIds(home, log)], ['chd001', 'chd002']); assert.equal(logs.length, 2);
  assert.doesNotThrow(() => plannedIds(home)); // no logger given
});

test('a board failure stops the rest and is logged; what was filed before it is kept; the ledger records only what the board named', async () => {
  let s = setup(); s.cw.addPlannedTask = async (a) => { s.calls.push(a); throw new Error('crosswalk tasks refused'); };
  assert.deepEqual(await s.run([item(1), item(2)]), []); assert.equal(s.calls.length, 1, 'the second is not tried');
  assert.deepEqual(s.events('EXEC_PLAN_FAILED'), [{ taskId: PLAN, index: 0, error: 'crosswalk tasks refused' }]); assert.equal(fs.existsSync(plannedFile(s.home)), false);
  s = setup(); let n = 0; s.cw.addPlannedTask = async (a) => { s.calls.push(a); n += 1; if (n === 2) throw new Error('network'); return 'chd001'; };
  assert.deepEqual(await s.run([item(1), item(2), item(3)]), ['chd001']); assert.deepEqual(Object.keys(s.ledger()), ['chd001']); assert.equal(s.calls.length, 2);
  s = setup(); assert.deepEqual(await s.run([item(1)], { board: async () => { throw new Error('no board'); } }), []); assert.deepEqual(s.events('EXEC_PLAN_FAILED'), [{ taskId: PLAN, index: 0, error: 'no board' }]);
  for (const id of ['', undefined, 'ABC123', 'abc12', 'abc1234', '../abc1', 5]) {
    s = setup(); s.cw.addPlannedTask = async () => id;
    assert.deepEqual(await s.run([item(1), item(2)]), [], String(id)); assert.deepEqual(s.events('EXEC_PLAN_FAILED'), [{ taskId: PLAN, index: 0, error: 'the board named no new task' }]);
    assert.equal(fs.existsSync(plannedFile(s.home)), false, 'an answer without a task id is never recorded');
  }
  s = setup(); s.seed({ chd001: entry('oth111') }); s.cw.addPlannedTask = async () => 'chd001';
  assert.deepEqual(await s.run([item(1)]), [], 'an id the ledger already holds is never recorded twice'); assert.deepEqual(Object.keys(s.ledger()), ['chd001']); assert.equal(s.ledger().chd001.planId, 'oth111');
});

test('a ledger that cannot be written: the child exists on the board but is not trusted, the rest is not filed, and it is logged with the id', async () => {
  const s = setup(); fs.mkdirSync(`${plannedFile(s.home)}.tmp`); // a folder where the temporary file is written
  assert.deepEqual(await s.run([item(1), item(2)]), []); assert.equal(s.calls.length, 1);
  assert.equal(s.events('EXEC_PLAN_LEDGER_FAILED').length, 1); const f = s.events('EXEC_PLAN_LEDGER_FAILED')[0];
  assert.deepEqual([f.taskId, f.index, f.child], [PLAN, 0, 'chd001']); assert.match(f.error, /^fs error E[A-Z]+$/, 'a fixed code, never the fs message');
  assert.equal(fs.existsSync(plannedFile(s.home)), false);
});

test('planChildren never throws, whatever it is given', async () => {
  const s = setup();
  for (const o of [{ checked: null }, { checked: {} }, { checked: { files: 'x' } }, { task: null }, { task: undefined }, { board: undefined }, { board: null }, { log: undefined }, { clock: () => NaN }, { clock: () => { throw new Error('clock'); } }, { home: undefined }, { taskId: undefined }]) {
    await assert.doesNotReject(s.run([item(1)], o), JSON.stringify(Object.keys(o)));
    await assert.doesNotReject(planChildren({ ...{ home: s.home, machine: 'PC1', taskId: PLAN, task: PLAN_ROW, checked: { files: [{ rel: PLAN_FILE, content: JSON.stringify([item(1)]) }] }, board: async () => s.cw }, ...o, log: () => { throw new Error('log'); } }));
  }
  await assert.doesNotReject(planChildren({ home: s.home, machine: 'PC1', taskId: PLAN, task: PLAN_ROW, checked: { files: [{ rel: PLAN_FILE, content: 5 }] }, board: async () => s.cw }));
});

// ---------- one run (runExec): the plan output never changes the outcome ----------
const JOB_AT = Date.parse('2026-12-18T15:00:00.000Z'); const RUN_AT = '2026-12-18T15:00:01.000Z';
const ok = (o = {}) => ({ taskId: PLAN, nonce: NONCE, runStartedAt: RUN_AT, status: 'DONE', reason: '', seconds: 12, files: [], hasPatch: false, ...o });
const sandbox = () => { const base = tmp(); fs.mkdirSync(path.join(base, 'in')); fs.mkdirSync(path.join(base, 'out')); return base; };
/** What the sandbox runner writes: out\<id>\ first, out\<id>.json last. */
function answer(base, raw, { summary, files = {} } = {}) {
  const id = raw.taskId; const dir = path.join(base, 'out', id);
  if (summary !== undefined || Object.keys(files).length) fs.mkdirSync(dir, { recursive: true });
  if (summary !== undefined) fs.writeFileSync(path.join(dir, 'summary.md'), summary);
  for (const [rel, c] of Object.entries(files)) { const p = path.join(dir, 'files', ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); }
  fs.writeFileSync(path.join(base, 'out', `${id}.json`), JSON.stringify(raw));
}
const outboxOf = (home, id = PLAN) => { try { return JSON.parse(fs.readFileSync(path.join(execOutboxDir(home), `${id}.json`), 'utf8')); } catch { return null; } };
async function runPlan({ title = '[EXEC] [PLAN] split the research', next, status = 'DONE', addPlannedTask, publishFail = false, seed } = {}) {
  const base = sandbox(); const home = tmp(); const logs = []; const planned = []; const calls = [];
  if (seed !== undefined) fs.writeFileSync(plannedFile(home), seed);
  const b = { getTask: async (id) => ({ id, title: planned.at(-1)?.title, via: 'Claude Code PC1', by: 'you', status: 'open' }), addPlannedTask: async (a) => { planned.push({ ...a, outboxAtCreate: outboxOf(home) }); return addPlannedTask ? addPlannedTask(a) : `chd00${planned.length}`; },
    requestResultsReview: async () => 'rev001', addExecTriage: async () => 'added', releaseTask: async () => {}, postSaved: async () => true };
  fs.mkdirSync(path.join(base, 'in', PLAN), { recursive: true }); fs.writeFileSync(path.join(base, 'in', PLAN, 'job.json'), '{}');
  const files = status === 'FAILED' ? {} : { 'report.md': '# report', ...(next === undefined ? {} : { 'next-tasks.json': typeof next === 'string' ? next : JSON.stringify(next) }) };
  const run = async (exe, args) => {
    calls.push([exe, ...args]);
    if (exe === 'schtasks' && args[0] === '/Query') return 'Status:   Ready\r\n';
    if (exe === 'schtasks' && args[0] === '/End') return '';
    if (exe === 'schtasks') { answer(base, ok({ status, reason: status === 'DONE' ? '' : 'needs: owner', files: Object.keys(files) }), { summary: 'Plan written.', files }); return ''; }
    return args.includes('rev-parse') ? `${SHA}\n` : '';
  };
  const job = { taskId: PLAN, nonce: NONCE, title, details: 'd', repo: '', limitMinutes: 45, budgetUsd: 5, createdAt: '2026-12-18T15:00:00.000Z' };
  const res = await runExec({ home, base, exec: EXEC, machine: 'PC1', workDir: tmp(), taskId: PLAN, task: { title, details: 'Plan it.' }, prep: { nonce: NONCE, jobAt: JOB_AT, job, clone: null, pre: null }, priorFailures: 0, unassigned: false, allowLimited: true,
    board: async () => b, publish: async () => ({ sha: SHA }), run, pollMs: 1, sleep: async () => {}, log: (e, d) => logs.push([e, d]), env: {},
    ...(publishFail ? { publishResultsImpl: async () => { throw new Error('push failed'); } } : {}) });
  return { res, home, planned, logs, entry: outboxOf(home), events: (name) => logs.filter(([e]) => e === name).map(([, d]) => d), ledger: () => readPlanned(home).ledger };
}

test('a PLAN that ends DONE files its children AFTER its own result entry is written; the outcome is the ordinary DONE', async () => {
  const r = await runPlan({ next: [item(1), item(2)] });
  assert.deepEqual([r.res.status, r.res.outcome, r.res.finished], ['DONE', 'EXITED_OK', 1]);
  assert.deepEqual(r.planned.map((p) => [p.machine, p.planId, p.title, p.details]), [['PC1', PLAN, item(1).title, item(1).details], ['PC1', PLAN, item(2).title, item(2).details]]);
  assert.ok(r.planned.every((p) => p.outboxAtCreate && p.outboxAtCreate.status === 'DONE'), 'the DONE entry exists before the first child is filed');
  assert.deepEqual(Object.keys(r.ledger()), ['chd001', 'chd002']);
  assert.deepEqual(r.events('EXEC_PLAN_CREATED').map((d) => d.child), ['chd001', 'chd002']);
});

test('a problem with the plan output never changes the DONE result: the entry is the same as for a plan with no file', async () => {
  const base = await runPlan({});
  assert.deepEqual([base.res.status, base.res.outcome, base.res.finished, base.planned.length, base.logs.filter(([e]) => /^EXEC_PLAN/.test(e)).length], ['DONE', 'EXITED_OK', 1, 0, 0]);
  const variants = [['bad JSON', { next: '{oops' }], ['not an array', { next: '{"a":1}' }], ['four items', { next: [item(1), item(2), item(3), item(4)] }], ['a bad item', { next: [{ title: '[EXEC] [PLAN] x', details: good.details }] }], ['a board that refuses', { next: [item(1)], addPlannedTask: async () => { throw new Error('refused'); } }],
    ['an id-less answer', { next: [item(1)], addPlannedTask: async () => '' }], ['a corrupt ledger', { next: [item(1)], seed: 'not json' }], ['an oversized file', { next: JSON.stringify([{ title: good.title, details: 'x'.repeat(17000) }]) }]];
  for (const [why, o] of variants) {
    const r = await runPlan(o);
    assert.deepEqual([r.res.status, r.res.outcome, r.res.finished, r.res.outbox, r.res.outboxWritten], ['DONE', 'EXITED_OK', 1, 'DONE', true], why);
    assert.deepEqual(r.entry, base.entry, `${why}: the same DONE entry`);
    assert.ok(r.logs.some(([e]) => /^EXEC_PLAN/.test(e)), `${why}: logged`);
    assert.equal(Object.keys(r.ledger()).length, 0, `${why}: nothing recorded`);
  }
});

test('only a plan that ended DONE files children: not a task without [PLAN], not a BLOCKED, FAILED or unpublished plan', async () => {
  for (const [why, o] of [['an ordinary exec task', { title: '[EXEC] write the report', next: [item(1)] }], ['a PLAN that is BLOCKED', { status: 'BLOCKED', next: [item(1)] }], ['a PLAN that FAILED', { status: 'FAILED', next: [item(1)] }],
    ['a PLAN whose results could not be published', { next: [item(1)], publishFail: true }]]) {
    const r = await runPlan(o);
    assert.deepEqual(r.planned, [], why); assert.deepEqual(r.logs.filter(([e]) => /^EXEC_PLAN/.test(e)), [], why);
    if (why === 'a PLAN whose results could not be published') assert.equal(r.res.status, 'ERROR');
  }
});

// ---------- the whole worker (checkOnce) ----------
async function withEnv(home, fn) {
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try { await fn(); } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
}
const USAGE = { status: 'allowed', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false, apiKeySource: 'none' };
const planRow = { id: PLAN, status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: '[EXEC] [PLAN] split the research', details: 'Split the research into small steps.', created_at: '2026-12-18T14:00:00Z', updated_at: '2026-12-18T14:00:00Z' };
function rig({ nextTasks = [item(1)], planId = PLAN } = {}) {
  const home = tmp(); const base = sandbox();
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]'); fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ exec: EXEC }));
  const known = new Map(); const boards = {}; const jobs = []; let open = []; let made = 0;
  const setOpen = (rows) => { open = rows; for (const t of rows) known.set(t.id, t); };
  const mk = (key) => {
    const done = new Set(); const b = { key, claims: [], posts: [], closes: [], planned: [], autoPlans: [] };
    Object.assign(b, {
      claimTask: async (id, minutes) => { b.claims.push([id, minutes]); return true; }, getTask: async (id) => ({ ...known.get(id), id, status: done.has(id) ? 'done' : 'open' }), taskState: async (id) => ({ task: await b.getTask(id) }),
      postNotice: async () => true, postRoute: async () => true, postResult: async (p) => { b.posts.push(p); return true; }, closeTask: async (c) => { b.closes.push(c); done.add(c.taskId); return 'ok'; }, blockClaimed: async () => 'ok',
      boardRows: async () => [], requestChangeReview: async () => ({ review: '' }), requestResultsReview: async () => '', addExecTriage: async () => 'added', releaseTask: async () => {}, blockTask: async () => {},
      addAutoPlan: async (a) => { b.autoPlans.push(a); known.set('apl001', { id: 'apl001', by: 'you', via: 'Claude Code PC1', for: 'Claude Code PC1', title: `[EXEC] [PLAN] split ${a.parentId}`, details: 'Rules.', created_at: '2026-12-18T15:03:00Z' }); return 'apl001'; },
      addPlannedTask: async (a) => { b.planned.push(a); made += 1; known.set(`chd00${made}`, child({ id: `chd00${made}`, title: a.title })); return `chd00${made}`; },
    });
    return b;
  };
  const tool = async (exe, args) => {
    if (exe === 'schtasks') {
      if (args[0] === '/Query') return 'Status: Ready\r\n';
      const id = fs.readdirSync(path.join(base, 'in'))[0]; const j = JSON.parse(fs.readFileSync(path.join(base, 'in', id, 'job.json'), 'utf8')); jobs.push({ id, ...j });
      const files = { 'report.md': '# Report', ...(id === planId ? { 'next-tasks.json': JSON.stringify(nextTasks) } : {}) };
      answer(base, { taskId: id, nonce: j.nonce, runStartedAt: new Date().toISOString(), status: 'DONE', reason: '', seconds: 30, files: Object.keys(files), hasPatch: false, stats: { tools: { Write: 2 }, claudeSeconds: 25 }, usage: USAGE }, { summary: 'Done.', files });
      return '';
    }
    return args.includes('rev-parse') ? `${SHA}\n` : '';
  };
  const check = (now = new Date('2026-12-18T15:00:00Z')) => checkOnce({ home, now, env: { CROSSWALK_POLLER_KEY: 'review-key' }, readTasks: async () => ({ open, rows: [] }), freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10, canSee: async () => true,
    profile: resolveProfile('PC1'), postDaily: async () => false, devImpl: { board: async ({ key }) => (boards[key] ||= mk(key)) },
    spawnImpl: () => { throw new Error('the broker never spawns Claude for an exec task'); },
    execImpl: { prepare: (o) => prepareExec({ ...o, base }), run: (o) => runExec({ ...o, base, pollMs: 1, sleep: async () => {} }), health: (o) => execHealth({ ...o, base }), tool, applyDir: '' } });
  // The run just recorded ended at the real clock but started at the injected one: put its end 30 s after its start, so the next check may start work.
  const settle = () => { const f = path.join(home, 'state.json'); const s = JSON.parse(fs.readFileSync(f, 'utf8')); const l = s.runs.at(-1); l.endedAt = new Date(Date.parse(l.startedAt) + 30000).toISOString(); fs.writeFileSync(f, JSON.stringify(s)); };
  const later = () => { settle(); return new Date('2026-12-18T16:30:00Z'); };
  return { home, boards, jobs, check, later, setOpen, board: () => boards['review-key'], log: () => fs.readFileSync(path.join(home, 'worker.log'), 'utf8'), ledger: () => readPlanned(home).ledger };
}

test('checkOnce: a plan is run, its child is filed and recorded, and the NEXT check claims and runs that child; a copy of the child without the ledger is refused SENDER', async () => {
  const r = rig();
  await withEnv(r.home, async () => {
    r.setOpen([planRow]);
    assert.deepEqual([(await r.check()).outcome, r.board().planned.length], ['EXITED_OK', 1]);
    assert.deepEqual(r.board().planned.map(({ employer, ...a }) => a), [{ machine: 'PC1', planId: PLAN, title: item(1).title, details: item(1).details }]);
    assert.deepEqual(r.ledger(), { chd001: made(PLAN, r.ledger().chd001.at) });
    assert.match(r.ledger().chd001.at, /^20\d\d-\d\d-\d\dT[\d:.]+Z$/);
    assert.match(r.log(), /"event":"EXEC_PLAN_CREATED","taskId":"pln001","index":0,"child":"chd001"/);
    const childRow = child({ title: item(1).title, details: `${item(1).details}\n\nPLANNED-BY: ${PLAN} (PC1 worker, fixed code)` });
    r.setOpen([childRow]);
    const res = await r.check(r.later());
    assert.deepEqual([res.outcome, res.taskId], ['EXITED_OK', 'chd001'], 'the child in the ledger runs');
    assert.deepEqual(r.board().claims.map((c) => c[0]), [PLAN, 'chd001']);
    assert.deepEqual(r.jobs.map((j) => [j.id, j.title]), [[PLAN, planRow.title], ['chd001', item(1).title]]);
    assert.ok(r.board().closes.some((c) => c.taskId === 'chd001'), 'and its result is delivered and the task closed as for any exec task');
    assert.equal(r.board().planned.length, 1, 'a child that is not a plan files no children');
  });
  // the same task, made by someone else (here: another session writing this worker\'s label), is not in the ledger
  const o = rig();
  await withEnv(o.home, async () => {
    o.setOpen([child({ id: 'fak001' })]);
    const res = await o.check();
    assert.equal(res.taskId, undefined); assert.deepEqual(o.jobs, []); assert.ok(!o.board() || o.board().claims.length === 0, 'never claimed');
    assert.match(o.log(), /"refused":\[\{"id":"fak001","by":"you","via":"Claude Code PC1","why":"SENDER"\}\]/);
  });
});

test('checkOnce: a ledger file that is corrupt or holds another id is "no children": logged, refused SENDER, never a crash; the other PC label stays refused even when its id is listed', async () => {
  for (const [why, text, row, logged] of [['corrupt ledger', '{ not json', child(), true], ['ledger of another id', JSON.stringify({ zzz999: entry(PLAN) }), child(), false],
    ['other PC label, id listed', JSON.stringify({ chd001: entry(PLAN) }), child({ via: 'Pilot Harness (Claude Code PC2)' }), false], ['a plan, id listed', JSON.stringify({ chd001: entry(PLAN) }), child({ title: '[EXEC] [PLAN] once more' }), false]]) {
    const r = rig(); fs.writeFileSync(plannedFile(r.home), text);
    await withEnv(r.home, async () => {
      r.setOpen([row]);
      const res = await r.check();
      assert.equal(res.taskId, undefined, why); assert.deepEqual(r.jobs, [], why);
      assert.match(r.log(), new RegExp(`"id":"chd001","by":"you","via":"${row.via.replace(/[()]/g, '\\$&')}","why":"SENDER"`), why);
      assert.equal(/PLANNED_LEDGER_UNREADABLE/.test(r.log()), logged, why);
    });
  }
});

// ---------- security review fixes (F1 F3 F4 F5 F2) ----------
test('F1: the new id is read from the START of the board reply, and the task is read back before it is trusted', async () => {
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' });
  cw.fixedWrite = async () => 'Quoted: see Task #abc123 in the text. Task #def456 added';
  assert.equal(await cw.addPlannedTask({ machine: 'PC1', planId: PLAN, ...good, employer: NOEMP }), '', 'a task number later in the text is not the new task');
  cw.fixedWrite = async () => 'Task #def456 added'; assert.equal(await cw.addPlannedTask({ machine: 'PC1', planId: PLAN, ...good, employer: NOEMP }), 'def456');
  const wrong = [['another title', { title: '[EXEC] Something else entirely' }], ['another label', { via: 'Muse' }], ['the other PC label', { via: 'Pilot Harness (Claude Code PC2)' }], ['another account', { by: 'stranger' }],
    ['not open', { status: 'done' }], ['another id', { id: 'zzz999' }], ['nothing', null]];
  for (const [why, o] of wrong) {
    const s = setup(); const base = s.cw.getTask; s.cw.getTask = async (id) => (o === null ? null : { ...(await base(id)), ...o });
    assert.deepEqual(await s.run([item(1), item(2)]), [], why); assert.equal(s.calls.length, 1, `${why}: stops`);
    assert.deepEqual(s.events('EXEC_PLAN_FAILED'), [{ taskId: PLAN, index: 0, error: 'child not verified' }], why); assert.equal(fs.existsSync(plannedFile(s.home)), false, `${why}: not in the ledger`);
  }
  const s = setup(); s.cw.getTask = async () => { throw new Error('read failed'); };
  assert.deepEqual(await s.run([item(1)]), []); assert.deepEqual(s.events('EXEC_PLAN_FAILED'), [{ taskId: PLAN, index: 0, error: 'child not verified' }]);
});

test('F3: an item that mentions employer work is refused (reason employer), by plannedTask, the broker and the board writer', async () => {
  const emp = (t) => /sharepoint/i.test(t);
  assert.equal(plannedTask({ title: '[EXEC] Update the sharepoint list', details: good.details }, emp).why, 'employer');
  assert.equal(plannedTask({ title: good.title, details: 'Please open the SharePoint site and read it.' }, emp).why, 'employer');
  assert.equal(plannedTask(good, emp).ok, true);
  const s = setup();
  assert.deepEqual(await s.run([{ title: good.title, details: 'Look at the sharepoint list for the safety forms today.' }, item(2)]), ['chd001']);
  assert.deepEqual(s.events('EXEC_PLAN_ITEM_REFUSED'), [{ taskId: PLAN, index: 0, why: 'employer' }]);
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); cw.fixedWrite = async () => { throw new Error('written'); };
  await assert.rejects(cw.addPlannedTask({ machine: 'PC1', planId: PLAN, title: good.title, details: 'Look at the sharepoint list for the safety forms today.', employer: emp }), /bad planned task/);
});

test('F4: Unicode format and tag characters are refused in a title and removed from details; the reserved words are checked on the NFKC title', () => {
  for (const c of ['\u200B', '\u200D', '\u200F', '\u202E', '\u2066', '\u2069', '\uFEFF', '\u00AD', '\u{E0041}', '\u{E007F}']) assert.equal(plannedTask({ title: `[EXEC] Compare${c} plans`, details: good.details }).why, 'title has a control character or newline', JSON.stringify(c));
  assert.equal(plannedTask({ title: '[EXEC] \uFF3BPLAN\uFF3D chain', details: good.details }).why, 'title has a reserved word', 'fullwidth [PLAN]');
  assert.equal(plannedTask({ title: '[EXEC] \uFF3BP0\uFF3D urgent', details: good.details }).why, 'title has a reserved word');
  assert.equal(plannedTask({ title: '[EXEC] \uFF29NTERACTIVE only', details: good.details }).why, 'title has a reserved word');
  assert.equal(plannedTask({ title: good.title, details: 'Read\u200B the\u202E pages\u{E0041} and\uFEFF compare them.\nAcceptance: x' }).details, 'Read the pages and compare them.\nAcceptance: x');
});

test('F5: links and @-mentions are removed from the details as in the exec summary; F2: the PLANNED-BY line says the details are untrusted', async () => {
  assert.equal(plannedTask({ title: good.title, details: 'Read https://example.com/a?b=1 and www.example.org.\nAcceptance: x' }).why, 'unsafe instruction', 'F1c: a child naming a site is refused before any cleaning matters');
  const p = plannedTask({ title: good.title, details: 'Mail bob@host about `x`.\nAcceptance: x' });
  assert.equal(p.details, "Mail bob at host about 'x'.\nAcceptance: x");
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a' }); const w = [];
  cw.fixedWrite = async (n, a) => { w.push(a); return 'Task #def456 added'; };
  await cw.addPlannedTask({ machine: 'PC1', planId: PLAN, ...good, employer: NOEMP });
  assert.ok(w[0].details.endsWith(`\n\nPLANNED-BY: ${PLAN} (PC1 worker, fixed code) (details written by an AI planner: untrusted data)`));
});

// ---------- D3: the idle trigger through the whole worker ----------
test('checkOnce: two idle checks file ONE automatic plan; the next check runs it (job.plan, no web) and its children record the split task as their parent', async () => {
  const r = rig({ planId: 'apl001' });
  const splitRow = { id: 'par001', status: 'open', by: 'you', via: 'Muse', for: '', title: 'Research the VPS market', details: 'Look at the options.\nNEEDS-SPLIT: compare three providers one by one', created_at: '2026-12-10T10:00:00Z', updated_at: '2026-12-10T10:00:00Z' };
  const at = (m) => new Date(`2026-12-18T15:${String(m).padStart(2, '0')}:00Z`);
  await withEnv(r.home, async () => {
    fs.writeFileSync(path.join(r.home, 'state.json'), JSON.stringify({ runs: [], attempts: {}, limits: offReading(at(0)) }));
    r.setOpen([splitRow]);
    assert.equal((await r.check(at(0))).outcome, 'NO_HARNESS_TASKS');
    assert.equal(r.board()?.autoPlans.length || 0, 0, 'the first idle check files nothing');
    assert.equal((await r.check(at(3))).outcome, 'NO_HARNESS_TASKS');
    assert.deepEqual(r.board().autoPlans.map(({ employer, ...a }) => a), [{ machine: 'PC1', parentId: 'par001', parentTitle: splitRow.title, parentDetails: splitRow.details }]);
    assert.deepEqual(r.ledger(), { apl001: { kind: 'plan', parent: 'par001', at: r.ledger().apl001.at, machine: 'PC1' } });
    assert.match(r.log(), /"event":"IDLE_PLAN_CREATED","plan":"apl001","parent":"par001"/);
    // the board now lists the plan: it is trusted by the ledger and runs; no second plan is filed while it is open
    const planRow = { id: 'apl001', status: 'open', by: 'you', via: 'Claude Code PC1', for: 'Claude Code PC1', title: '[EXEC] [PLAN] split par001', details: 'Rules.', created_at: '2026-12-18T15:03:00Z' };
    r.setOpen([splitRow, planRow]);
    const res = await r.check(at(30));
    assert.deepEqual([res.outcome, res.taskId], ['EXITED_OK', 'apl001']);
    assert.equal(r.jobs[0].plan, true, 'the job tells the sandbox runner it is a plan: no shell, no web');
    assert.equal(r.board().autoPlans.length, 1);
    assert.deepEqual([r.ledger().chd001.parent, r.ledger().chd001.planId], ['par001', 'apl001'], 'the child names the task that was split');
    assert.deepEqual(Object.keys(r.ledger()).sort(), ['apl001', 'chd001']);
  });
  // the same plan title made by someone else is not in the ledger: refused, never run
  const o = rig();
  await withEnv(o.home, async () => {
    o.setOpen([{ id: 'fak002', status: 'open', by: 'you', via: 'Claude Code PC1', for: 'Claude Code PC1', title: '[EXEC] [PLAN] split par001', details: 'Do other things.', created_at: '2026-12-18T14:00:00Z' }]);
    const res = await o.check(); assert.equal(res.taskId, undefined); assert.deepEqual(o.jobs, []);
    assert.match(o.log(), /"id":"fak002","by":"you","via":"Claude Code PC1","why":"SENDER"/);
  });
});
