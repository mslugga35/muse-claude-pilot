// The scheduled task's ExecutionTimeLimit (PowerShell installers) and lib.js taskTimeLimitMinutes (used for the run lock's
// staleness) must be the same number: a lock that goes stale before the task limit lets a second run start beside a live one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKER_DEFAULTS } from '../lib.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..');
const limitIn = (file) => {
  const m = [...readFileSync(join(dir, file), 'utf8').matchAll(/-ExecutionTimeLimit \(New-TimeSpan -Minutes (\d+)\)/g)];
  assert.equal(m.length, 1, `${file}: expected exactly one ExecutionTimeLimit`);
  return Number(m[0][1]);
};

test('task time limit: proof-lib.ps1 and install-worker.ps1 match lib.js taskTimeLimitMinutes', () => {
  assert.equal(limitIn('proof-lib.ps1'), WORKER_DEFAULTS.taskTimeLimitMinutes);
  assert.equal(limitIn('install-worker.ps1'), WORKER_DEFAULTS.taskTimeLimitMinutes);
  assert.ok(WORKER_DEFAULTS.taskTimeLimitMinutes > WORKER_DEFAULTS.runTimeoutMinutes, 'the task must outlive one run');
});
