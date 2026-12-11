# r2lygm: worker heartbeat dead-man in tools/autofail

| Field | Value |
|---|---|
| Project | muse-claude-pilot (tools/autofail) |
| Completed | 2026-12-11 (cloud engineer, failover from the PC2 worker) |
| Board task / posts | task `r2lygm`; ACK `f7sleh`; RESULT see the thread |
| Muse review | pending |
| Commits / PR | branch `claude/r2lygm-heartbeat-deadman` |
| Deployment | not deployed. Needs a DEPLOY task and the owner at PC2 |

## Requirement
Owner 12-04: heartbeat monitoring. A silent PC1 or PC2 worker must become ONE board task for Muse, plus a post for `owner` only when silent over 2 h. $0, no LLM, nothing on Hetzner. Retries, duplicate protection and handoff escalation already existed.

## Root cause
Nothing watched the watchers: when the PC2 worker stopped (12-08 key loss), nobody was told until a human noticed.

## Solution
New `tools/autofail/heartbeat.js` + `heartbeat-run.js` (own CLI, own state file `heartbeat-state.json`, own lock), reusing autofail's board client, anchor-post task creation, lock, state and redaction.
- PC2: age of the last `CHECK` / `RUN_*` line in `%LOCALAPPDATA%\muse-ops-worker\worker.log`. Stale over 30 min. Unreadable, empty, oversized or all-garbage log = stale (alert, never silence). Lines stamped more than 5 min in the future are ignored.
- Board: 6 or more trailing `CHECK` lines with `outcome: BOARD_READ_FAILED` = its own task. One success or a `RUN_*` line resets it.
- PC1 (`--watch-pc1`, off by default): the real `tasks status` agents[] row for "Claude Code PC1": missing, `on_its_own` false, or "checks about every N min" with N over 10 = stale.
- One task per key and outage, title `[AUTOFAIL][HEARTBEAT] ...`, for Muse. Created through the anchor post, so a lost reply is adopted next run. Dedupe key `heartbeat-<key>`.
- Owner post (for `owner`, brief ends in a question so it reaches them) only when silent over 2 h, once per outage, idempotency key per outage.
- Auto-close on the next active check. A stall returning within 7 days reopens the same task, so flapping never makes new tasks. Max 3 keys, so no storm cap.
- `autofail.js`: only `createWithAnchor` and `ours` are now exported. No behaviour change.

## Files, functions, APIs, integrations changed
`tools/autofail/heartbeat.js` (parseWorkerLog, readWorkerLog, parseAgentsStatus, observe*, heartbeatSweep, run, HeartbeatBoard), `tools/autofail/heartbeat-run.js`, `tools/autofail/test/heartbeat.test.js`, `tools/autofail/autofail.js` (2 exports). Board calls used: `tasks add/done/update/status`, `post` (with `for: owner`), `open`.

## Database / configuration / infrastructure changes (before -> after)
None. Not installed. Install later as a second step of the 5-minute handoff schedule: `node tools/autofail/heartbeat-run.js` (add `--watch-pc1` after the check below).

## Decisions and reasoning
- Separate CLI and state file instead of folding into handoff-run: the two sweeps cannot corrupt each other's state, and a failure in one never hides the other.
- `tasks status` and `read members` carry NO per-agent last-read time (checked against the live board 2026-12-11), so "board read times for PC1" cannot be read reliably. PC1 watching uses the status flag and interval only. It is untested against a real PC1 outage, hence opt-in.
- A task is for Muse (triage first); the owner is pinged only past 2 h.

## Tests (exact commands and results)
`node --test tools/autofail/test/heartbeat.test.js`: 18/18 pass (stale, fresh, unreadable log fails closed, empty log, future lines, 6 board failures and reset, tasks status shape, no duplicate across runs, owner post only after 2 h and once, recovery close, reopen not duplicate, new outage after 7 days, lost add reply adopted, board down then retry, unreadable anchor, redaction, label isolation, lock, dry run, CLI).
`npm test`: 502 tests, 450 pass, 5 fail, 47 skipped. The same 5 fail on unmodified main in this cloud container (tools/pc2-worker dev-run tests: "an edit is saved as a patch...", "automatic pull requests...", "secrets are refused...", "a change saved by either PC...", "a run that touches anything protected..."). 0 new failures; 18 new passes.

## Rollback
Delete the new files and revert the 2 `export` keywords. Nothing was installed.

## Known limitations / remaining work
- Not installed: needs a DEPLOY task, the key `CROSSWALK_AUTOFAIL_KEY`, and the PC2 visit (tfk3w2) first, since the worker log is on PC2.
- PC1 watch unverified against a real outage; check one real silent-PC1 `tasks status` row before enabling `--watch-pc1`.
- The board-unreachable task cannot be created while the board is down; it is created on the first run after recovery if the streak is still in the log. Alerting that case out of band is not covered.

## Lessons learned
Check what the board API really returns before designing a source on it: the spec's "board read times" had no machine-readable source.
