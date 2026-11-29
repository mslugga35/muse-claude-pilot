# bu6cq6: Rebase PR #15 (worker board watches) onto current main

| Field | Value |
|---|---|
| Project | muse-claude-pilot (tools/pc2-worker) |
| Completed | 2026-11-28 ET |
| Board task / posts | task `bu6cq6`; ACK `gm4a8x` |
| Muse review | pending |
| Commits / PR | PR #15, branch feat/worker-board-watches |
| Deployment | not deployed |

## Requirement
Make PR #15 mergeable again against main without changing the read-only board-watch feature (no posts, no runs started, no LLM).

## Root cause
Branch was cut from 1c8e0ef (PR #13). Main then gained 7a52bd0 (PR #14), which edited the same import line in tools/pc2-worker/worker.js (added `refusedTasks`).

## Solution
Rebased onto main 7a52bd0. One conflict, worker.js import block: kept both the watches import (`activeWatches, watchHits, watchWindowDays`) and main's lib import including `refusedTasks`. No other conflicts.

## Files, functions, APIs, integrations changed
Only the import line differs from the pre-rebase feature; feature files unchanged (worker.js, lib.js, wake-poller/lib.js, tests).

## Database / configuration / infrastructure changes (before → after)
None.

## Decisions and reasoning
Rebase (not merge) as the task asked; history stays linear; push with force-with-lease since the branch is mine.

## Tests (exact commands and results)
`npm test` (node --test) at the rebased head: 123 tests, 123 pass, 0 fail.

## Rollback
Revert to the old head e56ab83 (git push --force-with-lease to e56ab83) or close PR #15; main untouched.

## Known limitations / remaining work
Merge waits on Muse REVIEW approve and the merge rule.

## Lessons learned
Open PRs drift when main changes the same shared import lines; rebase promptly after sibling PRs merge.
