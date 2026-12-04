#!/usr/bin/env node
// Autofail CLI: one poll per invocation. Not installed anywhere; a scheduler would call this.
//   node run.js [--dry-run] [--state-dir <dir>] [--fixture <file>] [--label TEST] [--now <ISO time>]
//   --fixture replays recorded ssh output (Hetzner is not touched); --label prefixes titles [AUTOFAIL][LABEL] and uses its own state file.
// Day buckets (daily cap, one update per day) are UTC dates. A second concurrent run exits at once (lock file).
// Env: CROSSWALK_AUTOFAIL_KEY (dedicated write key; not needed for --dry-run), AUTOFAIL_STATE_DIR.
import { run, sshRunner, fixtureRunner, CrosswalkBoard, resolveStateFile, validateLabel, redactSecrets } from './autofail.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const i = args.indexOf('--state-dir');
const stateDir = i >= 0 ? args[i + 1] : undefined;
const opt = (n) => { const k = args.indexOf(n); return k >= 0 ? args[k + 1] : undefined; };
const label = opt('--label') || ''; const fixture = opt('--fixture'); const nowArg = opt('--now');
const out = (s) => process.stdout.write(`${redactSecrets(s)}\n`);

// Replay options are test-only: they need a valid --label, checked before any state file or board is touched.
try {
  validateLabel(label);
  if ((fixture || nowArg) && !label) throw new Error('--fixture and --now require --label');
} catch (e) { process.stderr.write(`autofail: ${e.message}\n`); process.exit(2); }

try {
  const key = process.env.CROSSWALK_AUTOFAIL_KEY;
  if (!dryRun && !key) { process.stderr.write('autofail: CROSSWALK_AUTOFAIL_KEY not set\n'); process.exit(2); }
  const board = dryRun ? null : new CrosswalkBoard({ key });
  const r = await run({ runSsh: fixture ? fixtureRunner(fixture) : sshRunner(), board, stateFile: resolveStateFile({ stateDir, label }), dryRun, label, now: nowArg ? new Date(nowArg) : new Date(), log: (m) => process.stderr.write(`autofail: ${m}\n`) });
  out(`autofail ${dryRun ? '(dry run) ' : ''}events=${r.events ?? 0} actions=${r.actions.length} errors=${r.errors.length} unmatched_lines=${r.unmatched ?? 0}${r.skipped ? ` skipped=${r.skipped}` : ""}`);
  for (const a of r.actions) out(`${dryRun ? 'WOULD ' : ''}${a.type} ${a.title || a.key || ''}${a.task ? ` task=${a.task}` : ''}`);
  for (const e of r.errors) out(`ERROR ${e}`);
  process.exitCode = r.ok ? 0 : 1;
} catch (e) {
  process.stderr.write(`autofail: crashed: ${redactSecrets(e.message)}\n`);
  process.exitCode = 1;
}
