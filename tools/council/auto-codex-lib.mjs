// Pure logic for auto-codex-review: dedupe, daily cap, allowance backoff, error classification. No I/O here.

export const DEFAULTS = {
  dailyCap: 6,
  backoffBaseMs: 60 * 60 * 1000, // 1h after the first allowance error
  backoffMaxMs: 24 * 60 * 60 * 1000,
  maxDiffBytes: 150_000,
  maxAttemptsPerKey: 2, // non-allowance failures per (repo, PR, SHA) before we stop retrying
};

export const emptyState = () => ({ version: 1, reviews: {}, failures: {}, backoff: { until: null, streak: 0 } });

export const reviewKey = (repo, pr, sha) => `${repo}#${pr}@${sha}`;

export const dayKey = (now) => new Date(now).toISOString().slice(0, 10); // UTC day

/** Reviews completed (or refused-with-spend) today. Only successful runs count against the cap. */
export function reviewsToday(state, now) {
  const d = dayKey(now);
  return Object.values(state.reviews).filter((r) => r.at && r.at.slice(0, 10) === d).length;
}

export function inBackoff(state, now) {
  const u = state.backoff?.until;
  return !!u && new Date(u).getTime() > new Date(now).getTime();
}

/** Given open PRs [{repo, number, headRefOid, isDraft?}], return those still needing a review, oldest-key order. */
export function pendingPrs(state, prs) {
  return prs.filter((p) => {
    if (!p.headRefOid) return false;
    const k = reviewKey(p.repo, p.number, p.headRefOid);
    if (state.reviews[k]) return false;
    if ((state.failures[k]?.count ?? 0) >= DEFAULTS.maxAttemptsPerKey) return false;
    return true;
  });
}

/** How many reviews may run now? 0 when in backoff or cap reached. */
export function budget(state, now, cap = DEFAULTS.dailyCap) {
  if (inBackoff(state, now)) return 0;
  return Math.max(0, cap - reviewsToday(state, now));
}

export function plan(state, prs, now, cap = DEFAULTS.dailyCap) {
  const todo = pendingPrs(state, prs);
  const b = budget(state, now, cap);
  return { run: todo.slice(0, b), waiting: todo.slice(b), skippedForCap: Math.max(0, todo.length - b), pending: todo.length, inBackoff: inBackoff(state, now), usedToday: reviewsToday(state, now) };
}

/**
 * Fallback reviewer when Codex cannot review (owner 2026-12-04: route to another qualified INDEPENDENT reviewer, never skip a
 * mandatory one). High-risk files keep the mandatory Security Engineer (Sonnet) review AND still need Matt's approval of the
 * commit; everything else goes to the Adversarial Evaluator (Sonnet), given requirements + diff only.
 */
// Substring match on the lowercased path (fails toward High: "LoginForm.tsx", "authMiddleware.ts", "stripe-webhook.ts").
const HIGH_RISK = /auth|login|session|passw|secret|token|jwt|oauth|payment|stripe|paypal|plaid|billing|checkout|webhook|rls|polic|migrat|rollback|supabase|\.sql$|middleware|proxy|\.github\/|dockerfile|docker-compose|wrangler|vercel\.json|netlify\.toml|fly\.toml|railway\.json|ecosystem\.config|\.env/;
// gh returns at most ~100 files: a list that long may be truncated, so it counts as unknown.
const FILE_LIST_CAP = 100;
export function fallbackReviewer(files = [], changedFiles = files.length) {
  const unknown = !files.length || files.length >= FILE_LIST_CAP || changedFiles > files.length; // fail closed (High)
  const high = unknown || files.some((f) => HIGH_RISK.test(String(f).toLowerCase()));
  return high ? { reviewer: 'Security Engineer', tier: 'High', ownerApprovalStillRequired: true } : { reviewer: 'Adversarial Evaluator', tier: 'Low/Medium', ownerApprovalStillRequired: false };
}

/** Classify a failed codex-review.sh run. Exit codes: 3 not signed in, 4 secret guard, 5 packet changed. */
export function classifyFailure(exitCode, text = '') {
  const t = String(text).toLowerCase();
  if (exitCode === 3) return 'NOT_SIGNED_IN';
  if (exitCode === 4) return 'SECRET_GUARD';
  if (exitCode === 5) return 'PACKET_CHANGED';
  if (/usage limit|rate.?limit|429|too many requests|quota|exceeded your|try again (in|at|after)|insufficient_quota|capacity/.test(t)) return 'ALLOWANCE';
  if (exitCode === 124) return 'TIMEOUT';
  return 'ERROR';
}

/** Exponential backoff, doubling per consecutive allowance error. Honors a parsed hint (ms) if larger. */
export function nextBackoff(state, now, hintMs = 0) {
  const streak = (state.backoff?.streak ?? 0) + 1;
  const ms = Math.min(DEFAULTS.backoffMaxMs, Math.max(hintMs, DEFAULTS.backoffBaseMs * 2 ** (streak - 1)));
  return { until: new Date(new Date(now).getTime() + ms).toISOString(), streak };
}

export function recordSuccess(state, key, now, info = {}) {
  state.reviews[key] = { at: new Date(now).toISOString(), ...info };
  delete state.failures[key];
  state.backoff = { until: null, streak: 0 };
  return state;
}

export function recordFailure(state, key, kind, now) {
  if (kind === 'ALLOWANCE') {
    state.backoff = nextBackoff(state, now);
    return state; // not the PR's fault: don't count against its attempts
  }
  const f = state.failures[key] ?? { count: 0 };
  // Not-signed-in is an environment problem, not the PR's: don't burn the PR's attempts on it.
  if (kind !== 'NOT_SIGNED_IN') f.count += 1;
  f.kind = kind;
  f.at = new Date(now).toISOString();
  state.failures[key] = f;
  return state;
}

/** Trim state so it cannot grow forever: keep reviews from the last `days` days. */
export function prune(state, now, days = 45) {
  const cut = new Date(now).getTime() - days * 86400000;
  for (const [k, r] of Object.entries(state.reviews)) if (new Date(r.at).getTime() < cut) delete state.reviews[k];
  for (const [k, f] of Object.entries(state.failures)) if (new Date(f.at).getTime() < cut) delete state.failures[k];
  return state;
}
