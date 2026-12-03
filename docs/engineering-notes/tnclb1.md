# tnclb1: PR #26 test-fixture fixes (G2/G3 due-checkpoint fixtures, "Yesterday" label)

| Field | Value |
|---|---|
| Project | muse-claude-pilot, tools/pc2-worker |
| Completed | 2026-12-03 (dev complete; review cycle pending) |
| Board task / posts | task `tnclb1`; RECEIVED `ixdevm` |
| Muse review | pending (fresh Codex cycle required by the task) |
| Commits / PR | branch `feat/worker-due-checkpoints-first`, PR #26 |
| Deployment | not deployed; not merged |

## Requirement
PR #26 (due NOT-BEFORE checkpoints first in their lane; own-but-unusable attempt records CORRUPT everywhere) stopped
at the review-loop cap with two TEST-ONLY findings, plus one LOW follow-up from PR #24. Fix the tests only; no
production code change.

## Root cause
1. `due-checkpoint.test.js` G2 assertion: the fixture had 3 failures with the attempt at 26th 14:00. G3 backoff for
   3 failures is 6 h x 2^2 = 24 h, so at 17:00 G3 alone already rejected cp1. The assertion `notEqual(taskId, 'cp1')`
   passed with G2 removed (confirmed by mutation, see Tests).
2. Same file, G3 fixture: failed runs started at 10:00.. while the attempt `lastAt` said 14:00. `recordStart` writes
   both at the same instant, so the fixture described an impossible state.
3. `feedback-first.test.js` C4 restart test ran at the Thu Nov 26 clock with a post labelled "Today, Wed, Nov 25".

## Solution
- `failed(n, day, hour)` fixture: n failed runs one hour apart; attempt `lastAt` = the last failed run's start.
- G2: failures on Nov 25 10:00-12:00, so G3 (24 h after 25th 12:00) is over at 26th 17:00. Assert
  `action SKIP`, `reason ALL_ATTEMPTED_RECENTLY` and `blocked` = `{ cp1: { failures: 3 } }` (only the G2 branch writes
  the blocked map). Control: the same fixture with 2 failures is picked.
- G3: one failure at 26th 14:00 (run start = lastAt). With rv1 open, rv1 wins; alone, SKIP with no blocked map
  (not G2). Control: at 20:00 (past 6 h) cp1 is picked.
- C4 restart test uses `revAt('Yesterday, Wed, Nov 25, 11:50am EST')`.

## Files, functions, APIs, integrations changed
`tools/pc2-worker/test/due-checkpoint.test.js`, `tools/pc2-worker/test/feedback-first.test.js`. No lib/worker change.

## Database / configuration / infrastructure changes (before → after)
None.

## Decisions and reasoning
Assert the blocked map rather than a reason string alone: `ALL_ATTEMPTED_RECENTLY` is also the G3 reason, so only
the blocked map distinguishes G2. Controls added on both sides so each fixture is proven to be gated by exactly one rule.

## Tests (exact commands and results)
- `npm test` (repo root): 187 tests, 187 pass, 0 fail.
- Mutation: removed the G2 line in `lib.js` (`if (fails >= cfg.maxConsecutiveFailures) ...`), ran
  `node --test test/due-checkpoint.test.js`: r2-C3 FAILS (7 pass, 1 fail). Reverted with `git checkout -- lib.js`.

## Rollback
Revert the test commit; no runtime effect.

## Known limitations / remaining work
Fresh independent review cycle (Codex, max 3 rounds), then merge + reinstall only if all 8 OWNER-DECISIONS v25
conditions hold, with a backup of `%LOCALAPPDATA%\muse-ops-worker\app` first.

## Lessons learned
A negative assertion (`notEqual(taskId, X)`) on a fixture where several gates apply proves nothing about which gate
fired. Rule: a guard test asserts the guard's own signal (blocked map, reason) and has a control where only that
guard changes. Mutation-check the guard before calling the test done.

## Review cycle 2 (Codex)
- Round 1 (full PR vs main 658f7b6, head a4ae3d7): CHANGES. C1 MEDIUM: `strictTime` coerced non-strings
  (`String(s || '')`), so a JSON array `['<ISO>']` lastAt passed validation and an object with `toString: null` threw.
  C2 LOW: the G2 test could pass with only G2's `return false` removed, because the attempt cap (also 3) rejected it.
- Fix (bug class: coerced timestamps): `strictTime` returns null for any non-string, which covers attempt `lastAt` and
  board `blocked_at` (all 3 callers). Test c2r1-C1: array / object / number lastAt is corrupt (skipped alone, peer runs,
  stays parked under a Muse unpark signal, no throw) + string control. G2 test runs with `maxAttemptsPerTask: 10`.
- Tests: `npm test` 188/188. Mutations: restoring the coercing `String(s || '')` fails c2r1-C1; removing only G2's
  `return false` fails r2-C3. Both restored.
- Round 2 (diff-only, a4ae3d7..c5db906): PASS, 0 objections ("closes C1 and C2 without introducing a defect").
  CI `test` + GitGuardian green on c5db906. Review JSONs: board files `reviews/tnclb1/codex-c2r1.json`, `codex-c2r2.json`.
- Merge NOT done by the worker: worker rules 9/10 require Muse's explicit APPROVE and a DEPLOY task for any merge in an
  unattended run, stricter than the v25 standing authorization the task cites. Handed to Muse.
