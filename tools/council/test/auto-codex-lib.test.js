import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, reviewKey, pendingPrs, budget, plan, classifyFailure, nextBackoff, recordSuccess, recordFailure, inBackoff, prune, DEFAULTS, fallbackReviewer } from '../auto-codex-lib.mjs';

const NOW = new Date('2026-12-03T12:00:00Z');
const pr = (n, sha, repo = 'o/r') => ({ repo, number: n, headRefOid: sha });

test('dedupe by (repo, PR, SHA): same sha skipped, new sha re-reviewed, other repo distinct', () => {
  const s = recordSuccess(emptyState(), reviewKey('o/r', 1, 'aaa'), NOW);
  const got = pendingPrs(s, [pr(1, 'aaa'), pr(1, 'bbb'), pr(1, 'aaa', 'o/other')]);
  assert.deepEqual(got.map((p) => `${p.repo}#${p.number}@${p.headRefOid}`), ['o/r#1@bbb', 'o/other#1@aaa']);
});

test('daily cap counts only today (UTC) and defaults to 6', () => {
  const s = emptyState();
  for (let i = 0; i < 4; i++) recordSuccess(s, `k${i}`, NOW);
  recordSuccess(s, 'yesterday', new Date('2026-12-02T23:59:00Z'));
  assert.equal(budget(s, NOW), 2);
  for (let i = 4; i < 6; i++) recordSuccess(s, `k${i}`, NOW);
  assert.equal(budget(s, NOW), 0);
  assert.equal(budget(s, new Date('2026-12-04T00:00:01Z')), 6);
  assert.equal(DEFAULTS.dailyCap, 6);
});

test('plan limits the run list to the remaining budget and reports the overflow', () => {
  const s = emptyState();
  for (let i = 0; i < 5; i++) recordSuccess(s, `k${i}`, NOW);
  const p = plan(s, [pr(1, 'a'), pr(2, 'b'), pr(3, 'c')], NOW);
  assert.equal(p.run.length, 1);
  assert.equal(p.skippedForCap, 2);
});

test('allowance error starts backoff that doubles, caps at 24h, blocks runs, and clears on success', () => {
  const s = emptyState();
  recordFailure(s, 'k', 'ALLOWANCE', NOW);
  assert.equal(new Date(s.backoff.until) - NOW, 3600_000);
  assert.ok(inBackoff(s, new Date(NOW.getTime() + 1000)));
  assert.equal(budget(s, new Date(NOW.getTime() + 1000)), 0);
  recordFailure(s, 'k', 'ALLOWANCE', NOW);
  assert.equal(new Date(s.backoff.until) - NOW, 2 * 3600_000);
  for (let i = 0; i < 10; i++) recordFailure(s, 'k', 'ALLOWANCE', NOW);
  assert.equal(new Date(s.backoff.until) - NOW, DEFAULTS.backoffMaxMs);
  assert.ok(!inBackoff(s, new Date(NOW.getTime() + DEFAULTS.backoffMaxMs + 1)));
  recordSuccess(s, 'k', NOW);
  assert.equal(s.backoff.streak, 0);
  assert.equal(nextBackoff(s, NOW, 5 * 3600_000).until, new Date(NOW.getTime() + 5 * 3600_000).toISOString());
});

test('allowance errors do not burn a PR attempt; real errors stop retrying after maxAttemptsPerKey', () => {
  const s = emptyState();
  recordFailure(s, 'o/r#1@a', 'ALLOWANCE', NOW);
  assert.equal(s.failures['o/r#1@a'], undefined);
  recordFailure(s, 'o/r#1@a', 'ERROR', NOW);
  assert.equal(pendingPrs(s, [pr(1, 'a')]).length, 1);
  recordFailure(s, 'o/r#1@a', 'ERROR', NOW);
  assert.equal(pendingPrs(s, [pr(1, 'a')]).length, 0);
  recordFailure(s, 'o/r#2@a', 'NOT_SIGNED_IN', NOW);
  assert.equal(s.failures['o/r#2@a'].count, 0);
});

test('classifyFailure maps exit codes and allowance text', () => {
  assert.equal(classifyFailure(3, ''), 'NOT_SIGNED_IN');
  assert.equal(classifyFailure(4, ''), 'SECRET_GUARD');
  assert.equal(classifyFailure(1, 'ERROR: You have hit your usage limit. Try again at 5pm'), 'ALLOWANCE');
  assert.equal(classifyFailure(1, '429 Too Many Requests'), 'ALLOWANCE');
  assert.equal(classifyFailure(124, ''), 'TIMEOUT');
  assert.equal(classifyFailure(1, 'boom'), 'ERROR');
});

test('prune drops old entries only', () => {
  const s = emptyState();
  recordSuccess(s, 'old', new Date('2026-01-01T00:00:00Z'));
  recordSuccess(s, 'new', NOW);
  prune(s, NOW);
  assert.deepEqual(Object.keys(s.reviews), ['new']);
});

test('fallback reviewer (owner 12-04): High-risk files keep the mandatory Security Engineer + owner approval; unknown fails closed', () => {
  assert.equal(fallbackReviewer(['tools/pc2-worker/lib.js', 'docs/x.md']).reviewer, 'Adversarial Evaluator');
  for (const f of ['supabase/migrations/001.sql', '.github/workflows/ci.yml', 'functions/api/auth/login.js', 'src/payments/stripe.ts', 'db/rls.sql']) {
    const r = fallbackReviewer(['README.md', f]);
    assert.deepEqual([r.reviewer, r.ownerApprovalStillRequired], ['Security Engineer', true], f);
  }
  assert.equal(fallbackReviewer([]).reviewer, 'Security Engineer');
});

test('plan lists the PRs left over at the cap as waiting (they get a fallback reviewer)', () => {
  const prs = [1, 2, 3].map((n) => ({ repo: 'o/r', number: n, headRefOid: 'a'.repeat(40) + n, isDraft: false }));
  const p = plan(emptyState(), prs, NOW, 2);
  assert.deepEqual([p.run.length, p.waiting.map((x) => x.number)], [2, [3]]);
});

test('fallback review round 2: substring high-risk match, truncated or short file lists fail closed', () => {
  for (const f of ['src/LoginForm.tsx', 'lib/authMiddleware.ts', 'api/stripe-webhook.ts', 'src/useSession.ts', 'Dockerfile', 'netlify.toml', '.github/actions/x/action.yml', 'ecosystem.config.js', 'src/middleware.ts']) {
    assert.equal(fallbackReviewer(['README.md', f]).reviewer, 'Security Engineer', f);
  }
  assert.equal(fallbackReviewer(['docs/a.md', 'src/list.tsx']).reviewer, 'Adversarial Evaluator');
  const many = Array.from({ length: 100 }, (_, i) => 'docs/' + i + '.md');
  assert.equal(fallbackReviewer(many).reviewer, 'Security Engineer', '100 files may be truncated');
  assert.equal(fallbackReviewer(['docs/a.md'], 7).reviewer, 'Security Engineer', 'changedFiles larger than the list');
});
