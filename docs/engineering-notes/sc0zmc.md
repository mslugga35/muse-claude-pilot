# sc0zmc: crash resume (code part of the dispatcher + council unification)

| Field | Value |
|---|---|
| Project | muse-claude-pilot |
| Built | 2026-12-04 ET |
| Board task / posts | task `sc0zmc`; RECEIVED `xgp8nc` |
| Muse review | pending |
| Deployment | not deployed |
| Risk tier | Medium (internal scheduling; worst case is a delay or one extra run) |

The rest of sc0zmc (15-item reliability status, council findings, Hetzner verdict, POC-004 spec) is a board file:
`files/council/UNIFIED-OPERATING-MODEL.md`.

## Requirement
sc0zmc item 3: worker crash recovery, implemented or validated with evidence.

## Root cause
A run that dies with the PC never records an outcome. The worker counted it as an ordinary failure, so the task waited
the normal 6 h retry delay. Earlier council notes said recovery took about 2 h; the POC-004 rehearsal measured 6 h.

## Solution
`tools/pc2-worker/lib.js`, `decideRun()`: a task whose last run has no outcome is retried after `crashResumeMinutes` (120),
once. A second crash in a row gets the normal backoff.

## Decisions
- Two hours, not 10-15 minutes (the owner's target). The old Claude process can outlive a dead worker, and the worker
  cannot prove it stopped. Reaching the target needs the dispatcher's lease ledger (txk9za) or PR #21.
- The attempts cap, the daily ceiling and the 3-failures stop all still apply.

## Tests
- `npm test`: see the PR for the run on the exact head. New file: `tools/pc2-worker/test/crash-resume.test.js` (6 tests; the main one fails without the fix).
- Codex review, read-only: round 1 found 1 defect (a crash right after an ordinary failure still waited 12 h). Fixed, with a test.
- One existing fixture changed: the G5 duplicate-title test had an earlier run with no outcome. It now says `EXITED_OK`.
- POC-004 rehearsal (installed code → this branch): crash before any post 6 h → 2 h; crash after RECEIVED 6 h → 2 h 10 min.

## Rollback
Revert the PR and reinstall the worker. No state format change.

## Known limitations / remaining work
- The 2 h wait is above the owner's 10-15 min target (see Decisions).
- PR #32 edits the line just below this change, so whichever merges second needs a small conflict fix.

## Lessons learned
Measure recovery by simulating the crash against the real scheduler. Reading the code gave the wrong number.
