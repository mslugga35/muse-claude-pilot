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

## Review round 1 (PR #43, Adversarial Evaluator + Security Engineer: CHANGES REQUIRED)
Fixed on the same branch, one test per finding in `tools/dispatcher/test/stage3-review.test.js` (each failed before
its fix, except 9/9b: the schema race did not reproduce, the fix is defensive). Bug classes and fixes:
1. Isolation drift (fail-open): the local regex is gone; the dispatcher uses the worker's `isEmployerTask` (now over
   every text field: title, details, blocked, note, repo, project, labels, assignee; plus the word "employer", task-only
   so the run guard does not block the worker's own "employer-isolated" note) and a small extra list.
2. ACKED terminal / lost tasks: the ACK must still hold and come from an eligible holder; otherwise REQUEUE (new
   generation) or CONFLICT. Board claims need `claimed_by` + a fresh `claimed_at`. Reopened tasks are requeued.
3. Stale outbox: every action is re-checked against the current board before sending, else CANCELLED + audited.
4. Unbounded retries: delivery tries capped (5, with backoff) then FAILED + one escalation; send success only on
   `true`/`{ ok: true }`; at most 2 moves per task, then PARK.
5. Concurrent delivery: per-action atomic claim with a lease; a 4-process test sees exactly one send.
6. Dry run no longer closes actions (`dry_at`), so the cutover to live still delivers.
7. PAUSE (dispatcher and worker home) stops the tick before the board read and stops the live executor.
8. LOCKED needs `BLOCKED:LOCKED` + a fence token, is checked after the ACK, audits once, clears `agent_ack_at`.
9. Schema and upgrade run inside one write transaction; ALTER tolerates a duplicate column.
10. `message.check` returns `LEDGER_ERROR` instead of throwing; hex-vs-base64 key decoding documented.
11. Private `#db`; `recover` STILL_RUNNING and every outbox change are audited.
12. A tick row is written on every path; per-task errors make the outcome ERROR.
13. The meter counts every fetch during a tick, model hosts separately.
14. Roster: future last-seen beyond 2 min skew is not available; Date/ISO accepted.
15. Ticks and tick costs pruned after 14 days.
Tests after round 1: `npm test` 476 / 476 pass (dispatcher files: 55 / 55).

## Review round 3 (PR #43, final round)
M1 isolation re-broadened (oracle-hcm, hcm-communicate, unanchored wjg; "Oracle HCM absence report" is skipped).
N1/C3 a bad or partial read never closes assignments or cancels actions; a reopen within 1 h keeps its move count.
N2 every column added since stage 2 is upgraded in place; a5ae8c5 dry-run rows go back to QUEUED, real sends to SENT.
N3/C2 a board claim of unknown or more-than-5-min-future age is held (CLAIM_AGE_UNKNOWN). N4 claims honor backoff.
N5 isolation scans every non-id field at any depth; unscannable shapes are isolated. N6 live mode needs workerHome; the
fetch meter's restore is idempotent; exactly-once delivery relies on the board's idempotency_key (documented).
Tests: one or more per item in `tools/dispatcher/test/stage3-round3.test.js`, all failing before the fixes.
Not changed: the worker's own `boardSkip()` also trusts a future-dated harness post until its time + 2 h (same clock
class). It fails closed for the worker (no duplicate run), so it was left as is; the dispatcher inherits it for
harness-post ACKs only.
