#!/usr/bin/env node
// Heartbeat CLI: one check per invocation; the handoff scheduler (every 5 minutes) calls it after handoff-run. Not installed anywhere.
//   node heartbeat-run.js [--dry-run] [--state-dir <dir>] [--worker-log <file>] [--watch-pc1] [--label TEST] [--now <ISO time>]
//   --worker-log defaults to %LOCALAPPDATA%\muse-ops-worker\worker.log. --watch-pc1 also reads `tasks status` (off by default: not yet
//   proven against a real PC1 outage). --now requires --label; a labelled run has its own state file, titles and idempotency keys.
//   --dry-run makes no board write and no state write (and needs no key unless --watch-pc1).
// Env: CROSSWALK_AUTOFAIL_KEY, AUTOFAIL_STATE_DIR, LOCALAPPDATA.
import path from 'node:path';
import { redactSecrets, validateLabel } from './autofail.js';
import { run, readWorkerLog, parseAgentsStatus, HeartbeatBoard, resolveHeartbeatStateFile, KEYS } from './heartbeat.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run'); const watchPc1 = args.includes('--watch-pc1');
const opt = (n) => { const k = args.indexOf(n); return k >= 0 ? args[k + 1] : undefined; };
const label = opt('--label') || ''; const nowArg = opt('--now');
const out = (s) => process.stdout.write(`${redactSecrets(s)}\n`);
try {
  validateLabel(label);
  if (nowArg && !label) throw new Error('--now requires --label');
  if (nowArg && !Number.isFinite(Date.parse(nowArg))) throw new Error('--now is not a valid time');
} catch (e) { process.stderr.write(`heartbeat: ${e.message}\n`); process.exit(2); }

try {
  const key = process.env.CROSSWALK_AUTOFAIL_KEY;
  if (!key && !(dryRun && !watchPc1)) { process.stderr.write('heartbeat: CROSSWALK_AUTOFAIL_KEY not set\n'); process.exit(2); }
  const board = key ? new HeartbeatBoard({ key }) : null;
  const now = nowArg ? new Date(nowArg) : new Date();
  const logFile = opt('--worker-log') || path.join(process.env.LOCALAPPDATA || '.', 'muse-ops-worker', 'worker.log');
  const r = await run({
    board, now, dryRun, label, stateFile: resolveHeartbeatStateFile({ stateDir: opt('--state-dir'), label }),
    readLog: () => readWorkerLog(logFile, now),
    readStatus: watchPc1 ? async () => parseAgentsStatus(await board.agentsStatus(), 'Claude Code PC1') : null,
    log: (m) => process.stderr.write(`heartbeat: ${m}\n`),
  });
  out(`heartbeat ${dryRun ? '(dry run) ' : ''}actions=${r.actions.length} errors=${r.errors.length}${r.skipped ? ` skipped=${r.skipped}` : ''}`);
  for (const o of r.observations ?? []) out(`${o.stale ? 'STALE' : 'OK'} ${KEYS[o.key]}: ${o.reason}`);
  for (const a of r.actions) out(`${dryRun ? 'WOULD ' : ''}${a.type} ${a.key}${a.task ? ` task=${a.task}` : ''}${a.post ? ` post=${a.post}` : ''}`);
  for (const e of r.errors) out(`ERROR ${e}`);
  process.exitCode = r.ok ? 0 : 1;
} catch (e) {
  process.stderr.write(`heartbeat: crashed: ${redactSecrets(e.message)}\n`);
  process.exitCode = 1;
}
