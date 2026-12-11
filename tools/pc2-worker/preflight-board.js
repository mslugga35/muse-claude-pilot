// Preflight (owner, before an install): ONE read-only board read with the worker's own Crosswalk key, through the same code
// path the worker uses every 3 minutes (readOpenTasks in worker.js -> Crosswalk.call, which allows only peek reads).
// The key arrives ONLY in the environment (CROSSWALK_POLLER_KEY), set by preflight.ps1 for this process alone.
// Prints "BOARD-OK <open task count>" and exits 0, or "BOARD-FAIL <fixed reason>" and exits 1. Never prints the key or
// any board content.
import { readOpenTasks } from './worker.js';

const key = process.env.CROSSWALK_POLLER_KEY;
delete process.env.CROSSWALK_POLLER_KEY;
if (!key) {
  console.log('BOARD-FAIL no key in the environment');
  process.exit(1);
}
try {
  const r = await readOpenTasks({ key });
  const open = Array.isArray(r) ? r : r?.open;
  if (!Array.isArray(open)) throw new Error('no task list');
  console.log(`BOARD-OK ${open.length}`);
  process.exit(0);
} catch (e) {
  // Crosswalk errors are fixed text (method + HTTP status or error code); cut to be safe.
  // The key is removed from the message FIRST (before any sanitizing or cutting could split it), then sanitized and cut.
  const msg = String(e?.message || e).split(key).join('[redacted]');
  console.log(`BOARD-FAIL ${msg.replace(/[^\w .:/\[\]-]/g, '').slice(0, 120)}`);
  process.exit(1);
}
