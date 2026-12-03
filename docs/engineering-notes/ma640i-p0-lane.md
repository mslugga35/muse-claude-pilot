# ma640i (part): P0 priority lane in the PC2 worker

| Field | Value |
|---|---|
| Project | muse-claude-pilot (tools/pc2-worker) |
| Completed | 2026-12-03 ~04:00 ET (development) |
| Board task / posts | task `ma640i`; RECEIVED `h8yozm`; diagnosis RESULT `fcvhls`; Muse APPROVE of diagnosis `smh2wj` |
| Muse review | pending |
| Commits / PR | branch `feat/worker-p0-lane` off main 658f7b6 |
| Deployment | not deployed (worker reinstall only after Muse APPROVE + green CI + a DEPLOY task) |

## Requirement
Owner P0 (Dec 2): "P0 supersedes routine queue order until done." The ma640i diagnosis (`fcvhls`, approved `smh2wj`)
found the worker had no priority lane for it.

## Root cause
`decideRun` orders by soft fairness → lane (DEPLOY, this repo, rest) → fresh feedback → least recently attempted.
A P0 task from Muse with no `REPO:` line lands in lane 2 with every routine task. Measured 2026-12-02: P0 `ma640i` sat
05:35-10:37 ET behind 13 older tasks. A multi-run P0 would also yield to routine work after 2 runs a day (soft rule).

## Solution
A P0 key sorts first: a task whose title STARTS with `P0` or `[P0]` (case-sensitive, word boundary) goes ahead of every
lane, DEPLOY included, and is exempt from the soft 2-runs-a-day yield. Everything else is unchanged: G1 hard daily
ceiling (6), backoff, attempt cap, failure breaker, circuit, memory gate and the trust filter (only trusted tasks are in
the list at all).

## Files, functions, APIs, integrations changed
- `tools/pc2-worker/lib.js` `decideRun`: new `p0()` key in the sort comparator.
- `tools/pc2-worker/test/p0-lane.test.js`: 5 tests.

## Database / configuration / infrastructure changes (before → after)
None.

## Decisions and reasoning
- P0 ahead of DEPLOY: the owner's words make P0 supersede routine order; DEPLOY tasks are short and run next.
- Title-prefix only (not anywhere in the title, not details): avoids "follow-up to P0 item" jumping the queue.
- Soft fairness exemption, hard ceiling kept: a P0 can take up to 6 runs a day, never unlimited.
- Several open P0s order among themselves by the existing lane / feedback / least-recently-attempted rules.

## Tests (exact commands and results)
- `npm --prefix <worktree> test` → 184 pass / 0 fail (179 existing + 5 new).
- Falsifier: with the lib.js change stashed, `node --test tools/pc2-worker/test/p0-lane.test.js` → 3 fail / 2 pass
  (the 2 passing are the guards: no false match, hard ceiling still applies).

## Rollback
Revert the commit; reinstall the worker from main (`install-worker.ps1`). No state format change.

## Known limitations / remaining work
- Anyone allowed to create a trusted task can title it P0; that is the same trust as today's DEPLOY lane.
- Rest of ma640i (unattended logon mode = owner step; leases/heartbeat PR #21; dispatcher b7x5zv/PR #28; PC1 test;
  runbook fold-in) is tracked on the task, not here.

## Lessons learned
A lane rule keyed on one word (DEPLOY) misses priority words the board actually uses (P0). Priority words in titles
need a test per word the board uses.
