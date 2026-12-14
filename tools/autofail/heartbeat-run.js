#!/usr/bin/env node
// Heartbeat dead-man CLI: one check per invocation (also callable from handoff-run.js --heartbeat, on its 5-minute schedule).
//   node heartbeat-run.js [--dry-run] [--state-dir <dir>] [--log-file <worker.log>] [--label TEST] [--now <ISO time>] [--no-board]
//   --now and --no-board need --label (a labelled run has its own state file and idempotency keys). --dry-run: no board write, no state write.
// Env: CROSSWALK_AUTOFAIL_KEY (not needed with --dry-run --no-board), AUTOFAIL_STATE_DIR, LOCALAPPDATA (default log location).
import { redactSecrets, validateLabel } from './autofail.js';
import { run, HeartbeatBoard, resolveHeartbeatStateFile, readLogTail, defaultLogFile } from './heartbeat.js';

export const formatResult = (r, dryRun) => [
  `heartbeat ${dryRun ? '(dry run) ' : ''}findings=${r.findings?.length ?? 0} alerting=${r.alerting ?? 0} actions=${r.actions.length} errors=${r.errors.length}${r.skipped ? ` skipped=${r.skipped}` : ''}`,
  ...(r.findings ?? []).map((f) => `${f.state.toUpperCase()} ${f.name}: ${f.reason}`),
  ...r.actions.map((a) => `${dryRun ? 'WOULD ' : ''}${a.type} ${a.key}${a.task ? ` task=${a.task}` : ''}`),
  ...r.errors.map((e) => `ERROR ${e}`),
];

/** Returns { ok, lines } so handoff-run can reuse it. */
export async function runHeartbeatCli(args, env = process.env, now = new Date()) {
  const opt = (n) => { const k = args.indexOf(n); return k >= 0 ? args[k + 1] : undefined; };
  const dryRun = args.includes('--dry-run'); const noBoard = args.includes('--no-board');
  const label = opt('--label') || ''; const nowArg = opt('--now');
  validateLabel(label);
  if ((nowArg || noBoard) && !label) throw new Error('--now and --no-board require --label');
  if (nowArg && !Number.isFinite(Date.parse(nowArg))) throw new Error('--now is not a valid time');
  const key = env.CROSSWALK_AUTOFAIL_KEY;
  if (!key && !(dryRun && noBoard)) throw new Error('CROSSWALK_AUTOFAIL_KEY not set');
  const logFile = opt('--log-file') || defaultLogFile(env);
  const r = await run({
    board: key ? new HeartbeatBoard({ key }) : null, skipBoard: noBoard, dryRun, label, now: nowArg ? new Date(nowArg) : now,
    stateFile: resolveHeartbeatStateFile({ stateDir: opt('--state-dir') || env.AUTOFAIL_STATE_DIR, env, label }),
    readLog: () => readLogTail(logFile), log: (m) => process.stderr.write(`heartbeat: ${m}\n`),
  });
  return { ok: r.ok, lines: formatResult(r, dryRun) };
}

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('heartbeat-run.js')) {
  try {
    const { ok, lines } = await runHeartbeatCli(process.argv.slice(2));
    for (const l of lines) process.stdout.write(`${redactSecrets(l)}\n`);
    process.exitCode = ok ? 0 : 1;
  } catch (e) { process.stderr.write(`heartbeat: ${redactSecrets(e.message)}\n`); process.exitCode = 2; }
}
