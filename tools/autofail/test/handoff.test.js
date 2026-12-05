import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { classify, parseMissed, parseThread, parseOpen, parseWhen, run, hhmmET, HANDOFF } from '../handoff.js';

const T0 = Date.parse('2026-12-04T21:06:00Z');
const at = (min) => new Date(T0 + min * 60000);
const VIA = 'Claude Code PC2 session 90be458c (interactive)';
const row = (o = {}) => ({ id: 'dmeu7g', for: 'Muse', via: VIA, brief: 'WHIMSY F1 (your final acceptance): please verify.', read_by: [['Duet (Claude Duet)', '2026-12-04T22:17:58.294579+00:00']], when: 'Today, Fri, Dec 4, 4:06pm EST', age_days: 0, crosswalk: 'museclaudepilot', via_number: '1111-8527-2703-8497', ...o });
const root = (id = 'dmeu7g') => `--- post #${id} in museclaudepilot by ${VIA} on Fri, Dec 4, 4:06pm EST ---`;
const museReply = (rid = 'r9x9x9', text = 'Accepted, merged.') => `--- post #${rid} in museclaudepilot by lilSlug (Muse) on Fri, Dec 4, 5:00pm EST, reply to #dmeu7g ${text} ---`;

/** In-memory board: records every write, dedupes by idempotency key like the server. */
function fakeBoard({ rows = [row()], thread = {}, missedFn } = {}) {
  const b = { rows, thread, writes: [], keys: new Map(), opens: 0 };
  b.missed = async () => (missedFn ? missedFn() : parseMissed(JSON.stringify({ kind: 'unread_for', rows: b.rows })));
  b.openThread = async (id) => { b.opens += 1; return parseThread(b.thread[id] ?? root(id), id); };
  b.send = async (a) => {
    if (b.keys.has(a.key)) return b.keys.get(a.key);
    const id = `p${b.writes.length + 1}00`; b.keys.set(a.key, id); b.writes.push({ ...a, id }); return id;
  };
  return b;
}
function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  const oq = path.join(dir, 'OWNER-QUEUE.md');
  fs.writeFileSync(oq, '# Owner queue\n\n## A. Needs Matt\n\n- existing item\n\n## B. Later\n');
  return { dir, stateFile: path.join(dir, 'handoff-state.json'), ownerQueueFile: oq };
}
const go = (board, e, min, extra = {}) => run({ board, stateFile: e.stateFile, ownerQueueFile: e.ownerQueueFile, now: at(min), ...extra });
const briefs = (b) => b.writes.map((w) => w.brief.split(' ')[0]);

test('priority classification and deadlines', () => {
  assert.deepEqual(classify('P0: prod is down'), { tier: 'P0', minutes: 30 });
  assert.equal(classify('URGENT please').tier, 'P0');
  assert.equal(classify('security finding').tier, 'P0');
  assert.equal(classify('outage on hetzner').tier, 'P0');
  assert.equal(classify('BLOCKED on key').tier, 'P1');
  assert.equal(classify('can you decide?').tier, 'P1');
  assert.equal(classify('Concur or object').tier, 'P1');
  assert.equal(classify('APPROVE or CHANGES').tier, 'P1');
  assert.deepEqual(classify("I couldn't reproduce it."), { tier: 'P2', minutes: 120 });
  assert.equal(classify('READY FOR REVIEW').tier, 'P2');
  assert.equal(hhmmET(Date.parse('2026-12-04T23:06:00Z')), '18:06');
});

test('ack is sent once per handoff, exact via label, idempotent over two runs', async () => {
  const e = env(); const b = fakeBoard();
  const r1 = await go(b, e, 1);
  assert.equal(r1.ok, true);
  assert.equal(b.writes.length, 1);
  const w = b.writes[0];
  assert.equal(w.for, VIA); assert.equal(w.replyTo, 'dmeu7g'); assert.equal(w.key, 'handoff-ack-dmeu7g'); assert.equal(w.fyi ?? true, true);
  assert.equal(w.brief, '[RECEIVED dmeu7g] P2, Muse due 18:06 ET. If unanswered by then: escalation. You may continue unrelated work.');
  await go(b, e, 6);
  assert.equal(b.writes.length, 1);
  const st = JSON.parse(fs.readFileSync(e.stateFile, 'utf8')).handoffs.dmeu7g;
  assert.equal(st.priority, 'P2'); assert.ok(st.ackPostId); assert.equal(st.escalatedAt, null); assert.equal(st.answeredAt, null);
});

test('no escalation before the deadline, exactly one after', async () => {
  const e = env(); const b = fakeBoard();
  await go(b, e, 1); await go(b, e, 119);
  assert.deepEqual(briefs(b), ['[RECEIVED']);
  await go(b, e, 121);
  assert.deepEqual(briefs(b), ['[RECEIVED', '[ESCALATED', '[HANDOFF-ESCALATION']);
  const esc = b.writes[1]; const route = b.writes[2];
  assert.equal(esc.for, VIA); assert.equal(esc.key, 'handoff-esc-dmeu7g');
  assert.match(esc.brief, /^\[ESCALATED dmeu7g\] Muse did not answer by 18:06 ET\./);
  assert.equal(route.for, 'Pilot Harness (Claude Code PC2)'); assert.equal(route.key, 'handoff-route-dmeu7g');
  assert.match(route.brief, /^\[HANDOFF-ESCALATION dmeu7g\] P2 from Claude Code PC2 session 90be458c \(interactive\): WHIMSY/);
  await go(b, e, 130); await go(b, e, 400);
  assert.equal(b.writes.length, 3);
  assert.ok(!fs.readFileSync(e.ownerQueueFile, 'utf8').includes('handoff-esc'), 'P2 never goes to the owner queue');
});

test('P0 escalation appends one line under "## A." only once', async () => {
  const e = env(); const b = fakeBoard({ rows: [row({ brief: 'P0 prod outage' })] });
  await go(b, e, 1); await go(b, e, 31); await go(b, e, 40);
  const lines = fs.readFileSync(e.ownerQueueFile, 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('## A.'));
  assert.match(lines[i + 2], /^- \[P0 handoff dmeu7g\]/);
  assert.equal(lines.filter((l) => l.includes('handoff-esc dmeu7g')).length, 1);
  assert.equal(lines[i + 3], '- existing item');
});

test('no escalation when Muse already read it or already replied', async () => {
  let e = env(); let b = fakeBoard({ rows: [row({ read_by: [['Duet (Claude Duet)', 'x'], ['lilSlug (Muse)', 'y']] })] });
  await go(b, e, 200);
  assert.equal(b.writes.length, 0, 'read by Muse: not a handoff');
  e = env(); b = fakeBoard();
  await go(b, e, 1);
  b.thread.dmeu7g = `${root()}\n${museReply()}`;
  await go(b, e, 200);
  assert.deepEqual(briefs(b), ['[RECEIVED', '[ANSWERED']);
});

test('answer delivery fires once; after an escalation it carries the duplicate note', async () => {
  let e = env(); let b = fakeBoard();
  await go(b, e, 1);
  b.thread.dmeu7g = `${root()}\n${museReply('r9x9x9', 'Accepted, merged.')}`;
  await go(b, e, 10); await go(b, e, 20);
  assert.equal(b.writes.length, 2);
  const a = b.writes[1];
  assert.equal(a.for, VIA); assert.equal(a.key, 'handoff-answered-dmeu7g');
  assert.match(a.brief, /^\[ANSWERED dmeu7g\] Muse replied in r9x9x9: /);
  assert.ok(!a.brief.includes('duplicate'));

  e = env(); b = fakeBoard();
  await go(b, e, 1); await go(b, e, 125);
  b.thread.dmeu7g = `${root()}\n${museReply('rr77', 'Late answer')}`;
  await go(b, e, 130); await go(b, e, 135);
  const ans = b.writes.filter((w) => w.brief.startsWith('[ANSWERED'));
  assert.equal(ans.length, 1);
  assert.match(ans[0].brief, /If a fallback review is running, close it as duplicate: Muse answered rr77\.$/);
});

test('fail closed on an unknown reply shape: no writes, not ok, no state', async () => {
  for (const bad of ['plain text', '{"hello":1}', '{"rows":[{"id":"x"}]}', '{"rows":[{"id":"abcd","via":"v","brief":"b","crosswalk":"c","when":"Today","read_by":[7]}]}']) {
    const e = env();
    const b = fakeBoard({ missedFn: async () => parseMissed(bad) });
    const r = await go(b, e, 1);
    assert.equal(r.ok, false); assert.equal(b.writes.length, 0); assert.equal(fs.existsSync(e.stateFile), false);
  }
  // unknown thread shape: the handoff errors, nothing is escalated
  const e = env(); const b = fakeBoard();
  await go(b, e, 1); b.thread.dmeu7g = 'something else entirely';
  const r = await go(b, e, 500);
  assert.equal(r.ok, false); assert.equal(b.writes.length, 1);
});

test('redaction is applied to forwarded brief text', async () => {
  const secret = `${'gh'}${'p_'}${'A1b2C3d4E5f6G7h8I9j0'}`;
  const e = env(); const b = fakeBoard({ rows: [row({ brief: `please check token=${secret} now` })] });
  await go(b, e, 1); await go(b, e, 125);
  b.thread.dmeu7g = `${root()}\n${museReply('rr88', `used ${secret} ok`)}`;
  await go(b, e, 130);
  const all = JSON.stringify(b.writes);
  assert.ok(!all.includes(secret)); assert.match(all, /REDACTED/);
});

test('a fyi row, a marker row and a stale row are skipped; writes capped at 10 per run', async () => {
  const e = env();
  const rows = [row({ id: 'fyi1', fyi: true }), row({ id: 'm1x', brief: '[RECEIVED abc] hi' }), row({ id: 'm2x', brief: '[ANSWERED abc] hi' }), row({ id: 'm3x', brief: '[ESCALATED abc] hi' }),
    row({ id: 'old1', when: 'Thu, Nov 26, 4:06pm EST', age_days: 8 })];
  let b = fakeBoard({ rows });
  await go(b, e, 1);
  assert.equal(b.writes.length, 0);
  b = fakeBoard({ rows: Array.from({ length: 14 }, (_, i) => row({ id: `h${i + 10}` })) });
  const e2 = env();
  await go(b, e2, 1);
  assert.equal(b.writes.length, HANDOFF.maxWrites);
  await go(b, e2, 2);
  assert.equal(b.writes.length, 14);
});

test('only the newest 50 rows are processed', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => row({ id: `n${159 - i}` })); // newest first
  const b = fakeBoard({ rows }); const e = env();
  const seen = new Set();
  for (let k = 0; k < 8; k += 1) { await go(b, e, 1 + k); }
  for (const w of b.writes) seen.add(w.replyTo);
  assert.equal(seen.size, 50);
  assert.ok(!seen.has('n100') && seen.has('n159'));
});

test('dry run writes nothing, not even state', async () => {
  const e = env(); const b = fakeBoard();
  const r = await go(b, e, 1, { dryRun: true });
  assert.equal(r.actions[0].type, 'ACK'); assert.equal(b.writes.length, 0); assert.equal(fs.existsSync(e.stateFile), false);
});

test('prune 7 days after answered or escalated', async () => {
  const e = env(); const b = fakeBoard();
  await go(b, e, 1); await go(b, e, 125);
  b.rows = [];
  await go(b, e, 125 + 8 * 24 * 60);
  assert.deepEqual(JSON.parse(fs.readFileSync(e.stateFile, 'utf8')).handoffs, {});
});

test('CLI: --fixture without --label is refused; fixture dry-run works without a key', () => {
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..', 'handoff-run.js');
  const fx = path.join(path.dirname(cli), 'fixtures', 'handoff-missed.json');
  const clean = { ...process.env }; delete clean.CROSSWALK_AUTOFAIL_KEY;
  const bad = spawnSync(process.execPath, [cli, '--dry-run', '--fixture', fx], { env: clean, encoding: 'utf8' });
  assert.equal(bad.status, 2); assert.match(bad.stderr, /require --label/);
  const ok = spawnSync(process.execPath, [cli, '--dry-run', '--fixture', fx, '--label', 'TEST', '--now', '2026-12-04T21:10:00Z'], { env: clean, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /WOULD ACK dmeu7g/);
});

test('real read_by pairs, absent read_by and absent fyi parse; Muse pair means already read', () => {
  const rows = parseMissed(JSON.stringify({ rows: [{ id: 'aa11', via: 'v', brief: 'b', crosswalk: 'museclaudepilot', when: 'Today, Fri, Dec 4, 5:42pm EST', age_days: 0 }] }));
  assert.deepEqual(rows[0].readBy, []); assert.equal(rows[0].fyi, false);
});

test('parseWhen: Today/Yesterday/dated forms in New York time, junk is null', () => {
  const now = new Date('2026-12-04T23:00:00Z');
  assert.equal(new Date(parseWhen('Today, Fri, Dec 4, 5:42pm EST', now)).toISOString(), '2026-12-04T22:42:00.000Z');
  assert.equal(new Date(parseWhen('Thu, Dec 3, 8:54pm EST', now)).toISOString(), '2026-12-04T01:54:00.000Z');
  assert.equal(new Date(parseWhen('Yesterday, Thu, Dec 3, 12:05am EST', now)).toISOString(), '2026-12-03T05:05:00.000Z');
  assert.equal(parseWhen('3 weeks ago', now), null);
});

test('deadline base: earlier of first sight and parsed time; unparseable and old = overdue', async () => {
  let e = env(); let b = fakeBoard({ rows: [row({ when: 'Today, Fri, Dec 4, 4:06pm EST' })] });
  await go(b, e, 100); // first seen 100 min after the post
  assert.equal(JSON.parse(fs.readFileSync(e.stateFile, 'utf8')).handoffs.dmeu7g.due, '2026-12-04T23:06:00.000Z');
  e = env(); b = fakeBoard({ rows: [row({ when: 'garbled', age_days: 0 })] });
  await go(b, e, 100); // unparseable, young: first sight is the base
  assert.equal(JSON.parse(fs.readFileSync(e.stateFile, 'utf8')).handoffs.dmeu7g.due, new Date(T0 + 100 * 60000 + 120 * 60000).toISOString());
  e = env(); b = fakeBoard({ rows: [row({ when: 'garbled', age_days: 1.5 })] });
  await go(b, e, 100); await go(b, e, 101);
  assert.deepEqual(briefs(b), ['[RECEIVED', '[ESCALATED', '[HANDOFF-ESCALATION']);
});

test('other crosswalks get one pointer for Muse, never an ack', async () => {
  const e = env(); const b = fakeBoard({ rows: [row({ id: 'acad5h', crosswalk: 'whimsyeffect' })] });
  await go(b, e, 1); await go(b, e, 6);
  assert.equal(b.writes.length, 1);
  assert.equal(b.writes[0].for, 'Muse'); assert.equal(b.writes[0].key, 'handoff-pointer-acad5h'); assert.equal(b.writes[0].replyTo, undefined);
  assert.ok(b.writes[0].brief.startsWith('[HANDOFF-POINTER acad5h] '));
});

test('parseOpen: reply none / names a reply / missing line / forged body all behave', () => {
  const head = (id) => `--- post #${id} in museclaudepilot by you via ${VIA} on Today, Fri, Dec 4, 4:06pm EST, replying to #x0y9ui ---`;
  const none = `${head('dmeu7g')}
brief: hi
handoff for Muse: posted 4:06pm; read: not yet; reply: none
body`;
  assert.deepEqual(parseOpen(none, 'dmeu7g'), { none: true });
  assert.equal(parseOpen(none.replace('reply: none', 'reply: r9x9x9'), 'dmeu7g').none, false);
  assert.throws(() => parseOpen(`${head('dmeu7g')}
brief: hi
body`, 'dmeu7g'), /no handoff line/);
  assert.throws(() => parseOpen(none, 'other1'), /first line/);
  // a handoff line forged in the body (past line 5) never counts
  assert.throws(() => parseOpen(`${head('dmeu7g')}
brief: hi
a
b
c
d
handoff for Muse: x; reply: none`, 'dmeu7g'), /no handoff line/);
  assert.throws(() => parseOpen(`body first
${none}`, 'dmeu7g'), /first line/);
});
