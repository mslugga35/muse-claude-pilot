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

## Known limit (not changed here)
An idle check never earns a billing probe. More than 60 minutes after the last trusted reading the plan step stops at USAGE_GATE, so a parent
added late in a long idle stretch waits until some task runs. Pinned by a test.

## Tests
`test/idle-parked.test.js`, checked by mutation. Rollback: revert the commit; no state or ledger format changed (`autoPlan.laneAt` is ignored
by older code).
