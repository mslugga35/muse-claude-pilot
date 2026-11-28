# bsay88: refresh stale rows 1-2 in docs/known-issues.md

| Field | Value |
|---|---|
| Project | muse-claude-pilot |
| Completed | 2026-11-28 |
| Board task / posts | task `bsay88`; ACK `cti8sb` |
| Muse review | pending |
| Commits / PR | branch claude/bsay88-known-issues-refresh (docs-only) |
| Deployment | not applicable (docs only) |

## Requirement
Row 2 said Pilot Harness has no unattended worker; row 1 needed rechecking against current worker/poller behaviour.
## Root cause
The rows were written 2026-11-24 and not updated when the PC2 worker shipped (PR #13, PR #14).
## Solution
Row 2 marked resolved with PR/commit evidence. Row 1 kept (still true for the poller: it only makes read/open peek calls, no task listing) and clarified that the PC2 worker does read the task board.
## Files, functions, APIs, integrations changed
docs/known-issues.md (rows 1-2), this note. No code or config.
## Database / configuration / infrastructure changes (before → after)
None.
## Decisions and reasoning
Evidence: tools/wake-poller/poller.js (READ_ONLY_TOOLS read/open; no tasks call), tools/pc2-worker/worker.js (read all `<crosswalk>/tasks`), git log 1c8e0ef/7a52bd0, board posts z5hlvg and uccpah for install/verify dates. Install status is taken from those harness posts; not independently verifiable from the cloud.
## Tests (exact commands and results)
Docs-only; no test run needed. CI result reported in the RESULT post.
## Rollback
Revert the PR.
## Known limitations / remaining work
Row 1 has no fix planned.
## Lessons learned
Update known-issues rows in the same PR that resolves them.
