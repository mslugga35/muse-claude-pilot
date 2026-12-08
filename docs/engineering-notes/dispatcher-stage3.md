# dispatcher-stage3: routing, ACKs, retries, escalation (isolated build, disabled)

| Field | Value |
|---|---|
| Project | muse-claude-pilot |
| Built | 2026-12-07 |
| Board task / posts | follows txk9za (stage 2); no board post made from this build |
| Muse review | pending |
| Commits / PR | local branch `feat/dispatcher-stage3` on PC2 (`86a7131`, `8e96033`, docs commit). Not pushed, no PR |
| Deployment | not deployed, nothing scheduled, `DISPATCHER_LIVE` unset |
| Risk tier | Medium as shipped (dry-run only). Turning the live executor on is High |

## Requirement
The dispatcher becomes the communication backbone: tasks reach the right agent automatically, are acknowledged within
5 minutes, are retried without duplicates, escalated and reassigned when nobody answers, and never routed when they
are owner or isolated (employer / job-search) work. $0, no new infrastructure. Design: `docs/dispatcher/STAGE3.md`.

## Root cause
Tasks stalled waiting for an agent, or for the owner to relay them, because the dispatcher leg was never finished:
stage 2 only recorded what the PC2 worker would pick. Nothing decided WHICH agent owns a task, nothing noticed a missed
acknowledgment, and nothing retried or escalated it.

## Solution
- `route.js`: a pure router (no I/O, no clock, no model) returning ASSIGN / ACK_PENDING / ACKED / RETRY / ESCALATE /
  REASSIGN / LOCKED / SKIP per task.
- `ledger.js`: `assignments`, `outbox` (idempotency keys), append-only `audit` (SQLite triggers), `tick_cost`;
  `step()` writes one decision atomically.
- `dispatch.js`: the tick, a dry-run executor (default), a live executor stub gated by `DISPATCHER_LIVE=1` and the stop
  flag with an injected `send()`, and the idle-cost report.
- Stage 2 security-review fixes: machine allowlist in `claim`, task id validated in every public ledger method;
  monotonic heartbeat (`MAX(expires_at, ?)`) plus a beat counter compared in `recover`; async probes count as unknown;
  `message.check` never throws and needs a key that decodes to 32 bytes (hex or base64); `seen` pruned after
  MAX_AGE + SKEW (at-most-once delivery documented); undatable runs count as live; `PAUSE` reaches `decideRun`; no
  `Math.max` spread; the CLI fails when `LOCALAPPDATA` is unset instead of writing to `.`.

## Files, functions, APIs, integrations changed
`tools/dispatcher/{ledger,message,shadow,route,dispatch}.js`, `tools/dispatcher/test/{dispatcher,stage3}.test.js`,
`docs/dispatcher/STAGE3.md`. No integration is called.

## Database / configuration / infrastructure changes (before → after)
Ledger file only (none exists in production): new tables `assignments`, `outbox`, `tick_cost`; new columns
`leases.beats`, `audit.detail`, added in place on an existing stage 2 file. Message key format: any string of 32+ bytes
→ 32+ decoded bytes (hex or base64). No config, no scheduler, no Hetzner change.

## Decisions and reasoning
- The router is pure and runs inside the ledger transaction, so two dispatchers can never both assign a task.
- A pinned task stays with its machine; moving it needs `[ANY-CLAUDE]`. Unassigned tasks are not routed without it.
- Isolation is checked before anything else and leaves no ledger trace. The list is broad on purpose (it also hides the
  owner's own oracle-hcm-tables tasks); a false skip costs a manual hand-off, a false route breaks isolation.
- A silent Muse escalates to the owner queue (read in the daily report), not an interrupt.
- LOCKED is blocked-not-failed with a fresh ACK window after unlock, so the claim guard never causes a retry storm.

## Tests (exact commands and results)
- `node --test tools/dispatcher/test/stage3.test.js tools/dispatcher/test/dispatcher.test.js`: 35 tests, 35 pass.
- `npm test --prefix C:\Users\mslug\wt\dispatcher` (whole repo): 456 tests, 456 pass, 0 fail (433 before this change).
- Idle cost, simulated 24 h (288 ticks, 20 open tasks, board read stubbed): 12 ticks/h, ~34 ms wall/h, ~27 ms CPU/h,
  0 model calls, ledger 68 KB.

## Rollback
Leave `DISPATCHER_LIVE` unset (default), or create `STOP` in the dispatcher home, or revert the branch's commits.

## Known limitations / remaining work
- No scheduled entry point, no real `send()`, no roster source: deliberately out of stage 3.
- Agent-ACK from posts relies on the worker's `boardSkip()`, which recognises the PC2 harness's posts; PC1 and Muse
  ACK via board claim or ledger claim until their posts are recognised too.
- `ticks` and `tick_cost` grow by about 288 rows a day each; pruning is not built yet.
- Not yet reviewed independently (Codex + Security Engineer), and no 24 h shadow run yet.

## Lessons learned
Keep the decision pure and the write atomic: every concurrency and crash test then reduces to "one transaction, one key".
