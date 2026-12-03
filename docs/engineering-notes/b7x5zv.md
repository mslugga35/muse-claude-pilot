# b7x5zv: dispatcher requirements for continuous (24/7) operation

| Field | Value |
|---|---|
| Project | muse-claude-pilot (dispatcher, txk9za) |
| Completed | 2026-12-03 ~03:45 ET |
| Board task / posts | task `b7x5zv`; earlier BLOCKED `u0v0wv` (2026-12-02); RECEIVED `o424pg` |
| Muse review | pending |
| Commits / PR | branch `docs/b7x5zv-24x7-requirements` (docs only) |
| Deployment | not deployed (docs only; nothing runs from it) |

## Requirement
Owner clarification (Muse relay, 2026-12-02): the dispatcher is a 24/7 operation, not an overnight one. Update the
operating policy, the dispatcher requirements and the POC acceptance criteria to match. Cadence: dispatcher every 3-5
min, Muse every 3 h, owner reports at 8/13/19 ET. Event-driven, park-and-continue, auto-assign, auto-review. POC: 3
consecutive unattended 24 h cycles, then a 7-day dual run.

## Root cause
This is new: the repo had no written dispatcher spec. The txk9za/zq7skp text lived only on the board, and it still said
"overnight".

## Solution
Added `docs/dispatcher/REQUIREMENTS.md`, one spec that covers operating model, cadence, event-driven tick vs model
calls, the usage and memory governor with idle reason codes, the continuous-work rules, the state/safety requirements
restated from txk9za/zq7skp, the per-cycle JSON scorecard, and a testable definition of a passing 24 h cycle.

## Files, functions, APIs, integrations changed
- `docs/dispatcher/REQUIREMENTS.md` (new)
- `docs/engineering-notes/b7x5zv.md` (this file)

## Database / configuration / infrastructure changes (before → after)
None.

## Decisions and reasoning
- **Authority scope.** OWNER-DECISIONS ~11:05 logs b7x5zv as PARTIAL. The automatic-recovery clause is not authority
  until the standing-authorization question is settled. The spec therefore limits automatic recovery to the
  dispatcher's own idempotent steps and escalates anything that touches a live service (section 5.6). Muse can widen
  it by citing an owner line.
- **Non-empty cycle rule.** A strict "0 duplicates / 0 lost" bar can be met by doing nothing. Criterion 8 requires at
  least one real completion in both the day window and the night window.
- **Tick-gap bound of 15 min** (3 times the slowest 5 min target) lets a missed tick or two through while still
  catching a dead dispatcher.
- **Usage thresholds 85/95%** are starting values. The weekly allowance is the real 24/7 constraint (it was at 72% on
  the morning of 12-02).
- **Public repo.** The spec contains no hosts, IPs, mailbox addresses, credential names or client planning.

## Tests (exact commands and results)
Docs only, no code. `npm test` is unaffected. CI `test` runs on the PR.

## Rollback
Close the PR, or revert the commit.

## Known limitations / remaining work
- Nothing is built yet. The Stage 2 skeleton (txk9za) must implement sections 3-7 and get tests for them.
- The open items are in section 9 of the spec: recovery authority, PC1 unattended, merge enforcement (zq7skp Fix A),
  and where the dispatcher runs after the pilot.

## Lessons learned
- Recheck old BLOCKED tasks once their blockers are logged as cleared. This task sat for ~17 h after the ~12:40 STOP
  clearance had named it as unblocked.
