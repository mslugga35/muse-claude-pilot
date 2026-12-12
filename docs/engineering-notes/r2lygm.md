# r2lygm: worker heartbeat dead-man (tools/autofail/heartbeat)

| Field | Value |
|---|---|
| Project | muse-claude-pilot |
| Completed | 2026-12-10 (cloud engineer, failover from the PC2 worker, which was down) |
| Board task / posts | task `r2lygm`; ACK `f7sleh` |
| Muse review | pending |
| Commits / PR | branch `claude/r2lygm-heartbeat-deadman` (PR opened against main) |
| Deployment | not deployed, not installed (separate DEPLOY step) |

## Requirement
Owner 12-04: heartbeat monitoring. Retries, duplicate protection and handoff escalation exist; a silent worker did not raise an alert.

## Root cause
Nothing watched worker silence. 12-09 showed the cost: the PC2 worker failed ~11 h (DPAPI) while Task Scheduler showed "Last Result 0".

## Solution
New `tools/autofail/heartbeat.js` (+ `heartbeat-run.js` CLI), built on the autofail framework (anchor-post task creation, lock, atomic state, redaction, auto-close, reopen within 7 days, daily new-task cap 5).
- PC2: age of the newest CHECK/RUN_START/RUN_END line in `worker.log` (JSON lines). Silent > 30 min raises key `heartbeat-PC2`.
- PC1 (and any agent added to `HEARTBEAT.watched`): last activity from the board's `tasks status` agents[] row. Silent > 10 min raises `heartbeat-PC1`.
- Board unreachable: the last 6 CHECK lines in a row are BOARD_READ_FAILED raises `heartbeat-PC2-board`.
- One task for Muse per key (title `[AUTOFAIL] ...`, so autofail's adopt logic applies). A plain-English post for `owner` (kind report) only when silence is > 2 h, once per key per day. Auto-close on the next sweep that sees activity.
- Fail closed: an unreadable or unparseable log, or an unknown `tasks status` shape, is an alert, not silence. Empty log = silent.
- Small change to `autofail.js`: `createWithAnchor` and `ours` are now exported (no behaviour change).

## Files, functions, APIs, integrations changed
`tools/autofail/heartbeat.js`, `heartbeat-run.js`, `test/heartbeat.test.js`, `autofail.js` (two exports). Board calls: `tasks add/done/update/status`, `post`, `open` (same as autofail). Uses the same `CROSSWALK_AUTOFAIL_KEY`.

## Database / configuration / infrastructure changes (before → after)
None. Not installed. Install later = a 5-minute scheduled task like handoff-run (state file `heartbeat-state.json` beside `autofail-state.json`).

## Decisions and reasoning
- Separate state file and lock from autofail and handoff so the three sweeps never block each other.
- Thresholds are constants in `HEARTBEAT` (PC2 30, PC1 10, owner 120 min, 6 failed checks), exactly as the task states.
- Only PC1 is watched from the board by default. Watching every `on_its_own` agent would alert on ~30 test and retired agents.

## Tests (exact commands and results)
`node --test tools/autofail/test/heartbeat.test.js`: 18/18 pass (stale, fresh, exact-threshold, unreadable log, unparseable log, unreadable agents, empty log, 6-vs-5 BOARD_READ_FAILED, recovery closes, reopen same task, no duplicates across runs, lost task-add reply adopted, board failure retried, dry run writes nothing, lock, secret redaction, CLI).
`npm test` in the cloud sandbox: 489 tests, 437 pass, 5 fail, 47 skipped. The same 5 fail on unchanged main (471 tests, 5 fail): the pc2-worker dev-run/gh-file tests plus two autofail "fail closed" subtests listed there; unrelated to this change. CI result is in the RESULT post.

## Rollback
Not installed, so nothing to roll back at runtime. Revert the merge commit.

## Known limitations / remaining work
- The `tasks status` reply shape is not recorded in the repo. The parser accepts `agents[]` rows with one of `last_seen_at|last_seen|last_checked|last_read|last_active|active_at` and throws on anything else (so a wrong guess shows as an alert, not silence). Validate against a real reply at the DEPLOY step and adjust `TS_FIELDS`.
- Gates still owed per the task: independent review (PC1 harness or Codex), CI green on the exact head, v25 merge, DEPLOY step. None done by this routine.
- A dead machine cannot report itself: this sweep must run somewhere other than PC2 (cloud or Hetzner) to catch a PC2 outage. The PC2 `worker.log` is local, so deploying it on PC2 only catches "worker silent while PC2 is up".

## Lessons learned
Task Scheduler "Last Result 0" is not a health signal; the log's own newest line is.
