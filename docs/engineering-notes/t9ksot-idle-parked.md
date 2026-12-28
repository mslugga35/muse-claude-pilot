# t9ksot (part 2): PC2 refills its queue when only blocked or far-off tasks are left

| Field | Value |
|---|---|
| Project | muse-claude-pilot, tools/pc2-worker |
| Board task / posts | `t9ksot`; rule `ckskyg` (Duet); evidence `h1zlnl`, `cu7tcq` |
| Branch | `fix/idle-parked` |

## Problem
The automatic plan (D3) counted only NO_HARNESS_TASKS and ALL_WAITING_ON_OTHERS as idle. With one task in backoff, PC2's checks end
ALL_ATTEMPTED_RECENTLY, so it never filed a plan (29.9 idle hours of 54, Dec 20-22).

## Change
- `lib.js` decideCore: the pick's yes/no rule became `readyAt(task)` = the time the task may start. The pick takes `readyAt <= now` (same limits
  as before). `allParked` is set when nothing may start and every open task, waiting ones too, has more than 60 minutes to go or never frees
  itself (blocked, 3 failures, attempt limit). The reason stays ALL_ATTEMPTED_RECENTLY. Never set under a budget hold.
- `worker.js` autoPlanStep: `allParked` counts as idle (still 2 checks in a row, all earlier gates). New gates, for every kind of idle:
  LANE_TROUBLE (the last run of 2+ open tasks failed for the same cause within 24 h: IDLE_LANE_TROUBLE in worker.log, no plan), CHILDREN_OPEN,
  EXEC_BUSY (a busy sandbox hides its tasks, so the check only looks idle).

## Choices to review
- A board-blocked child does not count as open. Otherwise one stuck child would stop the refill for good.
- Lane failures count for 24 h, for the same reason.
- IN_PROGRESS_ELSEWHERE counts as "soon": it frees within 2 h at an unknown minute.

## Follow-up (branch fix/idle-billing)
- PR #125 left one limit: more than 60 minutes after the last trusted billing reading the plan step stopped at USAGE_GATE, so one refill per idle
  stretch. The step may now spend one billing probe, with the same rate limit and preflight as for a waiting task, and only when every other gate
  holds. API billing, paid usage, limit pauses and ceilings still stop it without a probe. A plain idle check still never probes.
- A child at its attempt limit no longer counts as open.
- Left as is: any two failures with the same outcome count as one lane cause for 24 h (safe; look at IDLE_LANE_TROUBLE in worker.log first).

## Tests
`test/idle-parked.test.js`, checked by mutation. Rollback: revert the commit; no state or ledger format changed (`autoPlan.laneAt` is ignored
by older code).

## Follow-up (branch fix/refill-held-child, Dec 28, 2026)
- A child whose run already ended is kept from running again (EXEC_DONE_HOLD). If someone cleared its block on the board, it was open and
  unblocked, so this step answered CHILDREN_OPEN on every check, without a log line. PC1's refill was off for 42 hours that way (shvwbd).
  The step now gets the held ids and does not count them.
- The same for an ended plan of this worker whose block was cleared (PLAN_OPEN, found in the security review).
- Why nobody saw it: the queue-empty post named the step in its body only, and its first line said "healthy". The first line and the log entry
  (`refill`) now say it.
- Limit: a refill still needs a NEEDS-SPLIT parent in stock. PC2 had no stuck child and answered NO_INPUT in the same hours.
