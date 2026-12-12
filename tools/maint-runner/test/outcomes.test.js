// Finding H3: temporary failures were terminal. Every code is typed; unknown codes are terminal; backoff is bounded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TERMINAL, RETRYABLE, fail, usesBudget, backoffMs, maxRetries, codeForStatementReason } from '../outcomes.js';

test('TERMINAL and RETRYABLE are disjoint; an unknown code fails closed as terminal', () => {
  assert.equal(TERMINAL.filter((c) => RETRYABLE.includes(c)).length, 0);
  for (const c of ['BUSY', 'SOURCE_UNAVAILABLE', 'VERIFIER_UNAVAILABLE', 'SECRET_STORE_UNAVAILABLE', 'NOT_YET_VALID', 'HOST_ERROR', 'INTERRUPTED']) assert.equal(fail(c).retryable, true, c);
  for (const c of ['BAD_SIGNATURE', 'TAMPERED_SCRIPT', 'EXPIRED', 'MAX_RUNS_REACHED', 'JOB_DISABLED', 'GAVE_UP', 'WHATEVER']) assert.equal(fail(c).retryable, false, c);
});

test('waiting for a time or for another run does not use the retry budget', () => {
  assert.equal(usesBudget('BUSY'), false); assert.equal(usesBudget('NOT_YET_VALID'), false);
  assert.equal(usesBudget('SOURCE_UNAVAILABLE'), true); assert.equal(usesBudget('TAMPERED_SCRIPT'), false);
});

test('backoff doubles, is capped, and the budget is bounded', () => {
  const r = { base_sec: 60, max_sec: 600 };
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => backoffMs(n, r) / 1000), [60, 120, 240, 480, 600, 600]);
  assert.equal(backoffMs(1, { base_sec: 0 }), 5000, 'a zero base is raised to 5 s');
  assert.equal(maxRetries({}), 8); assert.equal(maxRetries({ max_retries: 1e9 }), 8); assert.equal(maxRetries({ max_retries: 2 }), 2);
});

test('verify-statement.ps1 reasons map to codes; anything unrecognised is BAD_STATEMENT (terminal)', () => {
  const m = {
    'not yet valid (not_before)': 'NOT_YET_VALID', expired: 'EXPIRED', 'clock moved backwards': 'CLOCK_ROLLBACK', 'max_runs reached': 'MAX_RUNS_REACHED',
    'seq not newer than the last one seen': 'REPLAYED_SEQ', 'stale seq for this job id': 'REPLAYED_SEQ', 'not for PC2': 'NOT_FOR_THIS_PC',
    'signature not valid for museops-job': 'BAD_SIGNATURE', 'ssh-keygen not found': 'VERIFIER_UNAVAILABLE', 'refused: TimeoutException': 'VERIFIER_UNAVAILABLE', 'refused: Win32Exception': 'VERIFIER_UNAVAILABLE', 'refused: FormatException': 'BAD_STATEMENT', 'unknown field: cmd': 'BAD_STATEMENT', 'run_as must be "job" or "system"': 'BAD_STATEMENT',
  };
  for (const [reason, code] of Object.entries(m)) assert.equal(codeForStatementReason(reason), code, reason);
});
