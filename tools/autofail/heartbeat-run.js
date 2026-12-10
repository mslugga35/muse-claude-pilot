#!/usr/bin/env node
// Heartbeat sweep CLI: one sweep per invocation; a scheduler runs it every 5 minutes (handoff-run's schedule). NOT installed anywhere:
// installing it is a separate DEPLOY step.
//   node heartbeat-run.js [--dry-run] [--state-dir <dir>] [--worker-log <file>] [--agents-fixture <file>] [--label TEST] [--now <ISO>]
// Env: CROSSWALK_AUTOFAIL_KEY (not needed with --dry-run + --agents-fixture), AUTOFAIL_STATE_DIR, LOCALAPPDATA.
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, validateLabel } from './autofail.js';
import { run, HeartbeatBoard, resolveHeartbeatStateFile, fileLogReader } from './heartbeat.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const opt = (n) => { const k = args.indexOf(n); return k >= 0 ? args[k + 1] : undefined; };
const label = opt('--label') || ''; const fixture = opt('--agents-fixture'); const nowArg = opt('--now');
const out = (s) => process.stdout.write(`${redactSecrets(s)}\n`);
try {
  validateLabel(label);
  if ((fixture || nowArg) && !label) throw new Error('--agents-fixture and --now require --label');
  if (nowArg && !Number.isFinite(Date.parse(nowArg))) throw new Error('--now is not a valid time');
} catch (e) { process.stderr.write(`heartbeat: ${e.message}\n`); process.exit(2); }

try {
  const key = process.env.CROSSWALK_AUTOFAIL_KEY;
  if (!(fixture && dryRun) && !key) { process.stderr.write('heartbeat: CROSSWALK_AUTOFAIL_KEY not set\n'); process.exit(2); }
  const board = key ? new HeartbeatBoard({ key }) : null;
  const logFile = opt('--worker-log') || path.join(process.env.LOCALAPPDATA || '.', 'muse-ops-worker', 'worker.log');
  const sources = { readLog: fileLogReader(logFile), readAgents: fixture ? async () => fs.readFileSync(fixture, 'utf8') : () => board.agentsText() };
  const r = await run({ sources, board, dryRun, label, now: nowArg ? new Date(nowArg) : new Date(),
    stateFile: resolveHeartbeatStateFile({ stateDir: opt('--state-dir'), label }), log: (m) => process.stderr.write(`heartbeat: ${m}\n`) });
  out(`heartbeat ${dryRun ? '(dry run) ' : ''}conditions=${r.conditions ?? 0} actions=${r.actions.length} errors=${r.errors.length}${r.skipped ? ` skipped=${r.skipped}` : ''}`);
  for (const a of r.actions) out(`${dryRun ? 'WOULD ' : ''}${a.type} ${a.key}${a.task ? ` task=${a.task}` : ''}`);
  for (const e of r.errors) out(`ERROR ${e}`);
  process.exitCode = r.ok ? 0 : 1;
} catch (e) {
  process.stderr.write(`heartbeat: crashed: ${redactSecrets(e.message)}\n`);
  process.exitCode = 1;
}
