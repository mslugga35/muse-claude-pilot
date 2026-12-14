#!/usr/bin/env node
// Handoff sweep CLI: one sweep per invocation; a scheduler runs it every 5 minutes. Not installed anywhere.
//   node handoff-run.js [--dry-run] [--state-dir <dir>] [--fixture <file>] [--label TEST] [--now <ISO time>]
//   --heartbeat also runs the worker heartbeat dead-man (heartbeat-run.js) after the sweep, same --dry-run/--state-dir/--label.
//   --fixture replays a recorded `read missed` reply (opens are stubbed: nothing answered); --fixture and --now require --label,
//   and a labelled run has its own state file and idempotency keys. --dry-run makes no board write and no state write.
// Env: CROSSWALK_AUTOFAIL_KEY (not needed with --fixture --dry-run), AUTOFAIL_STATE_DIR.
import fs from 'node:fs';
import { redactSecrets, validateLabel } from './autofail.js';
import { run, HandoffBoard, resolveHandoffStateFile, parseMissed } from './handoff.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const opt = (n) => { const k = args.indexOf(n); return k >= 0 ? args[k + 1] : undefined; };
const label = opt('--label') || ''; const fixture = opt('--fixture'); const nowArg = opt('--now');
const out = (s) => process.stdout.write(`${redactSecrets(s)}\n`);

try {
  validateLabel(label);
  if ((fixture || nowArg) && !label) throw new Error('--fixture and --now require --label');
  if (nowArg && !Number.isFinite(Date.parse(nowArg))) throw new Error('--now is not a valid time');
} catch (e) { process.stderr.write(`handoff: ${e.message}\n`); process.exit(2); }

/** Board over a recorded missed reply: reads come from the file, thread opens return no replies, writes go to `writer`. */
function fixtureBoard(file, writer) {
  return { missed: async () => parseMissed(fs.readFileSync(file, 'utf8')), openStatus: async () => ({ answered: false, replyId: null }), send: (a) => writer.send(a) };
}

try {
  const key = process.env.CROSSWALK_AUTOFAIL_KEY;
  const needKey = !(fixture && dryRun);
  if (needKey && !key) { process.stderr.write('handoff: CROSSWALK_AUTOFAIL_KEY not set\n'); process.exit(2); }
  const real = key ? new HandoffBoard({ key }) : null;
  const board = fixture ? fixtureBoard(fixture, real) : real;
  const r = await run({
    board, dryRun, label, now: nowArg ? new Date(nowArg) : new Date(),
    stateFile: resolveHandoffStateFile({ stateDir: opt('--state-dir'), label }),
    log: (m) => process.stderr.write(`handoff: ${m}\n`),
  });
  out(`handoff ${dryRun ? '(dry run) ' : ''}rows=${r.rows ?? 0} tracked=${r.tracked ?? 0} actions=${r.actions.length} errors=${r.errors.length}${r.skipped ? ` skipped=${r.skipped}` : ''}`);
  for (const a of r.actions) out(`${dryRun ? 'WOULD ' : ''}${a.type} ${a.id}${a.via ? ` for="${a.via}"` : ''}${a.priority ? ` ${a.priority}` : ''}${a.due ? ` due ${a.due} ET` : ''}${a.reply ? ` reply=${a.reply}` : ''}`);
  for (const e of r.errors) out(`ERROR ${e}`);
  process.exitCode = r.ok ? 0 : 1;
  if (args.includes('--heartbeat')) { // opt-in: wired into the schedule at DEPLOY, not by default
    const { runHeartbeatCli } = await import('./heartbeat-run.js');
    const hbArgs = ['--dry-run', '--state-dir', '--label'].flatMap((n) => (n === '--dry-run' ? (dryRun ? [n] : []) : opt(n) ? [n, opt(n)] : []));
    const hb = await runHeartbeatCli(hbArgs);
    for (const l of hb.lines) out(l);
    if (!hb.ok) process.exitCode = 1;
  }
} catch (e) {
  process.stderr.write(`handoff: crashed: ${redactSecrets(e.message)}\n`);
  process.exitCode = 1;
}
