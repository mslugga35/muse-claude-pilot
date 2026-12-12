// Typed outcomes (DESIGN-v2.md section 5). Every refusal or failure the runner can produce has a code, and every code is
// either TERMINAL (this request never runs; a new signed request is needed) or RETRYABLE (the request waits and is tried
// again with bounded backoff; the schedule is persisted, so a reboot resumes it). An unknown code is TERMINAL (fail closed).

export const TERMINAL = Object.freeze([
  'BAD_REQUEST', 'BAD_STATEMENT', 'BAD_SIGNATURE', 'EXPIRED', 'REPLAYED_SEQ', 'MAX_RUNS_REACHED', 'NOT_FOR_THIS_PC',
  'INSUFFICIENT_APPROVALS', 'AUTHOR_NOT_VERIFIED', 'REPO_NOT_ALLOWED', 'SECRET_NOT_DECLARED', 'EMPLOYER_ISOLATED',
  'TAMPERED_SCRIPT', 'BAD_SCRIPT_TEXT', 'JOB_DISABLED', 'REQUEST_ID_CONFLICT', 'GAVE_UP', 'NO_INTERPRETER', 'PRIVILEGED_REQUIRES_OWNER',
]);

export const RETRYABLE = Object.freeze([
  'NOT_YET_VALID', 'BUSY', 'SOURCE_UNAVAILABLE', 'SECRET_STORE_UNAVAILABLE', 'VERIFIER_UNAVAILABLE', 'CLOCK_ROLLBACK',
  'HOST_ERROR', 'INTERRUPTED',
]);

// Waiting for a time or for another run is not a failure: it does not use the retry budget.
const FREE = new Set(['NOT_YET_VALID', 'BUSY']);

export const isRetryable = (code) => RETRYABLE.includes(code);
export const usesBudget = (code) => isRetryable(code) && !FREE.has(code);
/** Outages outside the runner: retried without budget until the statement's own expiry (capped), never dropped early. */
export const UNTIL_EXPIRY = new Set(['SOURCE_UNAVAILABLE', 'VERIFIER_UNAVAILABLE']);

/** A result object: { ok:false, code, retryable, reason }. Unknown codes are terminal. */
export function fail(code, reason) {
  return { ok: false, code, retryable: isRetryable(code), reason: String(reason || code) };
}

/** Bounded exponential backoff in ms for the n-th retry (n >= 1). */
export function backoffMs(n, retry = {}) {
  const base = Math.max(5, Number.isSafeInteger(retry.base_sec) ? retry.base_sec : 60) * 1000;
  const max = Math.max(base, (Number.isSafeInteger(retry.max_sec) ? retry.max_sec : 3600) * 1000);
  return Math.min(max, base * 2 ** Math.max(0, Math.min(30, n - 1)));
}

export const maxRetries = (retry = {}) => (Number.isSafeInteger(retry.max_retries) && retry.max_retries >= 0 && retry.max_retries <= 50 ? retry.max_retries : 8);

/**
 * Map a verify-statement.ps1 refusal reason to a code. The verifier's words are PC1's; anything not recognised is
 * BAD_STATEMENT (terminal). Only conditions that can change by themselves are retryable.
 */
export function codeForStatementReason(reason) {
  const r = String(reason || '');
  if (/not yet valid/.test(r)) return 'NOT_YET_VALID';
  if (/clock moved backwards/.test(r)) return 'CLOCK_ROLLBACK';
  if (/ssh-keygen not found|verifier error|verifier unavailable|refused: (TimeoutException|Win32Exception|InvalidOperationException)/.test(r)) return 'VERIFIER_UNAVAILABLE';
  if (/^expired$/.test(r)) return 'EXPIRED';
  if (/max_runs reached/.test(r)) return 'MAX_RUNS_REACHED';
  if (/seq/.test(r)) return 'REPLAYED_SEQ';
  if (/^not for /.test(r)) return 'NOT_FOR_THIS_PC';
  if (/signature not valid|missing file/.test(r)) return 'BAD_SIGNATURE';
  return 'BAD_STATEMENT';
}
