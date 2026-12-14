# r2lygm: worker heartbeat dead-man in tools/autofail

| Field | Value |
|---|---|
| Project | muse-claude-pilot (tools/autofail) |
| Completed | 2026-12-14 (ET) |
| Board task / posts | task `r2lygm`; ACK `te8la6` (cloud engineer failover from the PC2 worker, which had no post on it for 9 days); RESULT see board |
| Muse review | pending |
| Commits / PR | branch `claude/r2lygm-heartbeat-deadman`, PR to main (not merged) |
| Deployment | NOT deployed. Gate: independent review + CI green on the exact head + v25 merge, then a DEPLOY step (add `--heartbeat` to the 5-minute handoff-run schedule). Hetzner untouched. |

## Requirement
Owner 12-04: heartbeat monitoring. Retries, duplicate protection and handoff escalation already exist; missing piece = a dead-man: a silent PC1/PC2 worker becomes ONE board task for Muse, plus a post for the owner only after more than 2 h of silence; auto-close on the next activity; also alert on 6+ failed board reads in a row.

## Root cause
Nothing watched the workers themselves. The verifier's HEARTBEAT check is daily and read-only; a dead worker could stall tasks for hours (known-issues #2).

## Solution
`tools/autofail/heartbeat.js` (decision + board client + one sweep) and `heartbeat-run.js` (CLI), same pattern as `handoff.js`: injected seams, lock, atomic state file (`heartbeat-state.json`), anchor-post task creation, `[AUTOFAIL]` task titles so `findLinkedTask` adopts a task whose add reply was lost.
- PC2: newest `CHECK` or `RUN_*` line of `%LOCALAPPDATA%\muse-ops-worker\worker.log` (JSON lines `{ts,event,...}`); stale when older than 30 min.
- Other agents: `tasks status` `agents[]` rows with `on_its_own` and note "checks about every N min"; limit = max(3 x N, 10) min (PC1: 10 min). Last activity = newest `assignee_seen` over that agent's open tasks (`tasks list`, up to 5 pages).
- Board unreachable: trailing `CHECK` lines with `outcome: BOARD_READ_FAILED`; 6 in a row = alert (task only, no owner post).
- Fail closed: log missing/unreadable/no valid activity line/newest line in the future = ALERT ("status unreadable"); `tasks status` or `tasks list` in an unknown shape = alert on key `heartbeat-board-status`. An agent with no board evidence is `unverifiable`: no alert, never closes anything.
- One task per dedupe key `heartbeat-<agent>` per outage; owner post once when silent > 2 h (skipped for the board-unreachable alert); recovery closes the task and forgets the outage. Caps: 3 new tasks per run, 5 per UTC day.
- `handoff-run.js --heartbeat` (opt-in) runs it after the sweep. Default schedule is unchanged until DEPLOY.

## Files, functions, APIs, integrations changed
New: `tools/autofail/heartbeat.js`, `tools/autofail/heartbeat-run.js`, `tools/autofail/test/heartbeat.test.js`, this note. Changed: `tools/autofail/handoff-run.js` (opt-in `--heartbeat`). Crosswalk calls: `tasks status`, `tasks list`, `tasks add/done/update`, `open`, `post` (all via the existing autofail key `CROSSWALK_AUTOFAIL_KEY`).

## Database / configuration / infrastructure changes (before → after)
None. No installed task, key, or setting changed.

## Decisions and reasoning
- Separate state file, not autofail's, so the two never fight over one JSON file.
- Log-line format taken from `worker.js` `log()`; board `agents[]` and `assignee_seen` shapes taken from live replies on 2026-12-14.
- Owner post is a yes/no question (rule 7) so it reaches the owner; the board-unreachable alert skips it because the owner cannot fix Crosswalk.

## Tests (exact commands and results)
- `node --test tools/autofail/test/heartbeat.test.js`: 22 pass, 0 fail (stale, fresh, unreadable log, recovery closes, no duplicate across runs, lost add reply adopted, 6 board failures, PC1 board silence, storm cap, dry run, lock, CLI).
- `npm test`: 614 tests, 521 pass, 5 fail, 88 skipped. The same 5 fail on plain main (592 tests, 5 fail, 88 skipped) (tests 218 and 220-223: the dev-run / automatic pull request / saved-change tests), none touch this change.

## Rollback
Delete `--heartbeat` from the schedule (or never add it); revert the PR. State file `heartbeat-state.json` can be deleted; an open `[AUTOFAIL] heartbeat:` task is closed by hand.

## Known limitations / remaining work
- NOT run against the live board or a real PC2 log (the cloud engineer has neither); only fixtures and the live reply shapes above. The DEPLOY step should start with `--dry-run` on PC2.
- An agent that holds no open task has no `assignee_seen`, so PC1 is `unverifiable` while its queue is empty (it is today: 0 open). Closing that gap needs PC1's own `worker.log` read on PC1, or a machine-readable last-seen field from Crosswalk. Follow-up.
- A deliberate worker pause (PAUSE file, LIMIT_PAUSE) that stops CHECK lines would alert; Muse closes it.

## Lessons learned
Autofail's `tasks add` has no idempotency key: keep the write-ahead anchor post pattern for every new task source.
