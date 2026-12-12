# Dispatcher stage 3: routing, ACKs, retries, escalation

Status: **code and tests only. Ships disabled. Nothing is scheduled, installed or live.** Spec: `REQUIREMENTS.md`.
Builds on stage 2 (`ledger.js`, `message.js`, `shadow.js`). Risk tier: Medium while dry-run; the change that turns
the live executor on is High (it sends board posts) and needs its own review and owner approval.
Revised after review rounds 1 and 3 (PR #43): see sections 10-11. Shadow-run entry point: section 8.

## 1. What it does
One tick (every 3-5 min, no model call):
1. `STOP` or `PAUSE` file in the dispatcher home or the worker home? Stop before reading anything (`STOP_FLAG` / `PAUSED`).
2. Read the board once (the worker's `readOpenTasks` shape: `{ open, rows }`). A read whose `open` is not an array is
   `BOARD_READ_FAILED`: nothing is decided from it.
3. For each open task, inside ONE SQLite transaction (`BEGIN IMMEDIATE`): read its assignment and lease, call the pure
   router `route()`, write the decision, its audit line and any outbound action.
4. Assignments whose task is no longer open become `CLOSED`, but only from a complete (not truncated), non-empty read.
   An empty list is treated as a bad read (like a truncated one): nothing is closed and no queued action is cancelled,
   so one bad read cannot set off a requeue storm on the next good one.
   **Known limitation:** when the LAST open task closes, the read is empty, so that assignment is not marked `CLOSED`
   (and its queued actions wait) until some other task is open again; at that point it is closed and its actions are
   cancelled as `NOT_OPEN`. A reopen of that task is still caught, through its `created_at`/`reopened_at` signature.
5. Deliver due actions: claim each one atomically, re-check it against the board just read, then hand it to the
   executor. On a truncated read, an action whose task is not in the snapshot is skipped this tick (not cancelled). `STOP` is checked again before each action.
6. Record the tick and its cost (wall time, CPU, bytes read, network calls, model calls). The tick row is always
   written, even when something failed; any error makes the outcome `ERROR`, never `IDLE`.

| File | Role |
|---|---|
| `tools/dispatcher/route.js` | Pure routing: `route()`, `actionCheck()`, `taskClass()`, `agentAck()`, `lockOf()`, `isIsolated()`, `available()` |
| `tools/dispatcher/ledger.js` | SQLite (private handle): leases, `assignments`, `outbox`, append-only `audit`, `tick_cost` |
| `tools/dispatcher/dispatch.js` | `dispatchTick()`, `dryRunExecutor`, `liveExecutor()`, `chooseExecutor()`, `idleCostReport()`, meter |

## 2. Routing rules
Decisions: `ASSIGN`, `ACK_PENDING`, `ACKED`, `CONFLICT`, `RETRY`, `ESCALATE`, `REASSIGN`, `REQUEUE`, `PARK`, `LOCKED`, `SKIP(reason)`.

Checked in this order:
1. Bad task id: `SKIP(BAD_ID)`.
2. Isolation: the worker's own shared list (`isEmployerTask` in `tools/pc2-worker/isolation.js`: SharePoint, Formgen,
   WJG, oracle-hcm-suite, Power Automate, Dataverse, Power Apps, safety forms, lockout-tagout, LOTO, dossier, job
   search, interview, HCM Communicate, "employer") plus `claritev|mycheatsheet|dossier|job-search|interview|oracle-hcm|
   hcm-communicate|wjg` (unanchored), over every field except the id, nested objects and arrays and their keys included
   (description, body, notes, summary, tags, url, label objects, ...): `SKIP(ISOLATED)`, no ledger trace. A task shape
   that cannot be scanned (cyclic, deeper than 8 levels, over 2000 values) counts as isolated. Fail closed throughout:
   any Oracle HCM text is isolated, including the owner's own oracle-hcm-tables (he hands those over himself).
3. Class from the assignee (`for`), using the worker's own `names.js` rules:
   - owner / Matt: `SKIP(OWNER_TASK)`. Owner tasks are never assigned to an agent.
   - Muse / lilSlug: class `muse`, agent `Muse`.
   - a PC1 name: `PC1` only. A PC2 name (including the generic "claude code"): `PC2` only. With `[ANY-CLAUDE]` in the
     title or details, either Claude worker may take it.
   - an interactive session, Codex, a relay on a PC: `SKIP(OTHER_AGENT)`. Empty: `SKIP(UNASSIGNED)` unless `[ANY-CLAUDE]`.
4. Status done/closed/cancelled: `SKIP(CLOSED)`. `by`/`via` outside the worker's trusted lists: `SKIP(UNTRUSTED)`.
5. Lease DEAD (stage 2 retry limit): `SKIP(RETRY_LIMIT)`. Lease lapsed: `SKIP(LEASE_LAPSED)` (`recover()` verifies first).
6. Someone holds it (section 3): an **eligible** holder gives `ACKED`; any other holder gives `CONFLICT` (never adopted,
   the assignment keeps its agent, one escalation). A held task is never reassigned. The ACK check comes before the lock
   check, so a lock never downgrades a live ACK.
7. Claim-guard lock (section 4): `LOCKED`. Any other blocked note: `SKIP(BLOCKED)`. `after` in the future: `SKIP(NOT_YET)`.
8. Not yet assigned: `ASSIGN` to an available eligible agent, else to the pinned one.
9. The task reopened: `created_at`/`reopened_at` changed, or the assignment was `CLOSED`. `REQUEUE` from scratch
   (moves reset) only if it was closed for over 1 h; a reopen within 1 h keeps its move count (parks if out of moves).
10. It was `ACKED` (or in `CONFLICT`) but nobody holds it now (released, failed, claim cleared, claim gone stale):
    `REQUEUE` to the same agent if still eligible, new generation, fresh window. Not lost, not terminal.
11. Assigned, no agent-ACK: wait until `next_retry_at`, then `RETRY` (attempts 2 and 3; deadlines +5, +10, +20 min),
    then `ESCALATE` once (claude tasks to Muse; Muse's own tasks to `OWNER_QUEUE`, read in the daily owner report, never
    an interrupt), then after 10 min of grace `REASSIGN` to another available agent of the same eligible list.
12. **At most `maxMoves` (2) reassignments/requeues per task**, then `PARK`: it stays with the coordinator, no more
    notices (no PC1/PC2 ping-pong). A pinned task has no other agent, so after escalation it parks.

An agent is available when `wakeable`, or seen in the last 15 min and not more than 5 min in the future (clock skew).
`lastSeenAt` may be ms, a `Date` or an ISO string.

Defaults (`ROUTE_DEFAULTS`): `ackWindowMs` 5 min, `maxAttempts` 3, `escalateGraceMs` 10 min, `maxMoves` 2,
`liveWindowMs` 15 min, `skewMs` 5 min, `reopenGraceMs` 1 h, `boardAckHorizonMs` 2 h, `lockRecheckMs` 10 min, `maxSendTries` 5,
`sendBackoffMs` 1 min, `sendLeaseMs` 2 min, `keepHistoryMs` 14 days.

## 3. ACK definitions
Both are rows in `assignments` and lines in `audit`, with timestamps.
- **dispatcher-ACK** (`dispatch_ack_at`, audit `DISPATCH_ACK`): the tick that first sees a routable task records it and
  its intended assignee (`dispatchAckMs` = 0 from first sight; `sinceCreatedMs` measures from the board's `created_at`).
- **agent-ACK** (`agent_ack_at`, audit `AGENT_ACK`), only while it still holds:
  - a live ledger lease (HELD, not expired) whose machine is eligible;
  - a board claim with `claimed_by` naming an eligible agent and `claimed_at` within 2 h (a bare `status: claimed`
    without a claimer does not count). A `claimed_by` whose `claimed_at` is missing, unparseable or more than 5 min in
    the future is `SKIP(CLAIM_AGE_UNKNOWN)`: held, never ACKed, never re-notified (fail closed);
  - the PC2 harness's own IN PROGRESS / RECEIVED / awaiting-review post, as the worker's `boardSkip()` reads it (2 h).
  When the ACK goes away the task is requeued (section 2, step 10). `agent_ack_at` is cleared on lock, conflict,
  reassign and requeue. `agentAckMs` = `agent_ack_at - assigned_at`.
- `Ledger.ackMetrics(taskId)` returns both, plus attempt and generation.

## 4. Coexistence with the repo claim guard (PC1, built separately)
- The dispatcher decides **which agent owns a TASK**. The guard decides **who may edit or deploy a REPO**. Shared key:
  the board task id.
- LOCKED needs the structured marker `BLOCKED:LOCKED` in the blocked note **and** a non-empty fence token
  (`fence=<token>` in the note, or a `fence` string field). Anything looser is an ordinary `BLOCKED`.
- LOCKED is **blocked, not failed**: no retries, no escalation, no notification while locked; queued actions for the
  task are cancelled at send time. The fence token is stored (`assignments.fence_token`, audited once per change);
  `recheck_at` = the task's `lock_expires_at`, else now + 10 min, renewed when it passes.
- When the lock clears, the task waits for its ACK with a **fresh** window (audit `UNLOCKED`): no burst of retries.
- The dispatcher never writes the guard's state and never reads the repo.

## 5. Outbound actions, idempotency and delivery
- Every action is a row in `outbox`, keyed `<kind>:<task>:g<generation>:<agent>:<tag>` (`a<attempt>`; `ac` conflict,
  `ap` parked, `af` delivery failed), inserted with `INSERT OR IGNORE` in the same transaction as the decision. A
  repeated decision or a second dispatcher queues nothing new.
- States: `QUEUED` → `SENT` | `CANCELLED` | `FAILED`. Every change is audited (`ACTION_SENT`, `ACTION_DRY_RUN`,
  `ACTION_CANCELLED`, `SEND_RETRY`, `SEND_FAILED`).
- **One sender per action:** a dispatcher claims the row (`claimed_until`, `claimer`) in a write transaction before
  sending, and only once its backoff (`next_try_at`) has passed; only that claimer can settle it. If it crashes
  mid-send, the hold lapses after 2 min and the next tick sends again under the same key. **Exactly once on the board
  therefore relies on the board refusing a second post/task with the same `idempotency_key`**; without that, a crash
  in the middle of a send can produce one duplicate.
- **Re-check before send** (`actionCheck`, against the board read in the same tick): the task must still be open,
  routable (not isolated, owner, closed, untrusted, locked or blocked), in the same generation; a notify must be the
  current attempt for the current assignee and not yet ACKed. Otherwise `CANCELLED` with the reason.
- **Bounded delivery:** a send counts as delivered only when `send()` returns `true` or `{ ok: true }`. Failures back off
  1, 2, 4, 8 min; after 5 tries the action is `FAILED` and one `escalate` (tag `af`) is queued.
- Kinds: `notify`, `update` (reassign: change `for`), `escalate`, and `claim` (reserved; claiming is the agent's own act).
- Executors: `dryRunExecutor` (default) shows each action once (`dry_at`) and leaves it `QUEUED`, so a later live run
  still delivers what is still valid. `liveExecutor({ home, env, send, workerHome })` (workerHome is required: the worker's STOP/PAUSE count) refuses (not counted as a try)
  unless `DISPATCHER_LIVE=1` and no `STOP`/`PAUSE` file, and calls the injected `send()`. Stage 3 has **no real
  `send()`**; no test reaches a real service.

## 6. Idle cost
Each tick records wall ms, CPU µs (`process.cpuUsage`), bytes read, network calls and model calls. While a tick runs,
every `fetch` is counted; calls to model hosts (anthropic.com, claude.ai, openai.com) count as model calls, so the
"0 model calls" figure is measured, not assumed (a test makes one and sees it counted). `idleCostReport(ledger, from,
to)` gives per-hour totals over ticks that sent nothing. Ticks and tick costs older than 14 days are pruned.

Measured on PC2 (ARM64, Node 24), simulated 24 h at one tick per 5 min, 20 open tasks, board read stubbed at 8 KB:
**12 ticks/h, ~34 ms wall/h and ~27 ms CPU/h for the dispatcher's own work, 12 board reads/h, 0 model calls**.
The real board read (one Crosswalk session per tick) is the dominant cost and must be measured in the shadow run.

## 7. Still needed before it goes live
1. Scheduling the entry point (`tools/dispatcher/tick.js` exists, section 8; it is NOT scheduled) and a real `send()`
   wired to Crosswalk with the dispatcher's own least-privilege key (never the owner's), passing `idempotency_key`.
2. A roster source (agents' last-seen times), read-only. Confirm Crosswalk task fields `claimed_by` / `claimed_at` /
   `reopened_at`; the ACK and reopen rules assume them.
3. **24 h shadow run** of stages 2 + 3 together in dry-run, on PC2, comparing its decisions with what actually happened.
4. **Independent code review (Codex) and security review (Security Engineer)** of this branch.
5. Owner approval of the specific commit that sets `DISPATCHER_LIVE=1` (High tier: outbound posts).
6. The 9 live acceptance checks, each measured from the ledger and the board:

| # | Check | How it is measured |
|---|---|---|
| 1 | Delivery to the correct agent | Every `ASSIGN`/`REASSIGN`/`REQUEUE` agent is in the task class's eligible list; audit vs board `for` |
| 2 | ACK within 5 min | `ackMetrics`: `agentAckMs` ≤ 5 min (or a `RETRY` row exists), per task, over the run |
| 3 | Execution starts without the owner | Tasks reaching agent-ACK with no owner post between assign and ACK |
| 4 | Agents talk directly | Every outbound action's target is PC1/PC2/Muse (`OWNER_QUEUE` only for a silent Muse) |
| 5 | Retries, no duplicates | Board posts/tasks per outbox key = 1; rows with `tries` > 1 still produce one post |
| 6 | Survives reboots and outages | Tick gaps from `ticks`; drills: kill mid-send, reboot, board outage (`BOARD_READ_FAILED`) |
| 7 | No blanket permissions | Dedicated key with post/task rights only; no admin; stop flag, pause and isolation intact |
| 8 | Minimal idle cost | `idleCostReport` over 24 h; model calls = 0 (measured by the fetch meter) |
| 9 | Owner, status, audit per task | Every routed task has an `assignments` row (agent, state) and an `audit` trail |

## 8. How to run the 24 h shadow run
**NOT INSTALLED. Starting it is an attended (owner or operator) step on PC2; nothing in this branch schedules it.**

Run it from a **stable checkout of the merged or pinned commit**, never from a feature worktree (a branch checkout
changes under the task as work continues). `<STABLE_CHECKOUT>` below is a placeholder for that folder, for example a
clone checked out at the merged `main` commit or a pinned tag.

One tick, by hand (dry run; the key comes from the wake poller's DPAPI file, only into this process):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File <STABLE_CHECKOUT>\tools\dispatcher\run-shadow.ps1
```

The same tick without the wrapper (any shell; set the key in the environment first, never on the command line):
`node tools/dispatcher/tick.js` (optional `--roster <file>`; default `tools/dispatcher/roster.json`).

Every 5 minutes for the shadow run. **NOT INSTALLED: do not run this until the owner approves starting the shadow run.**

```
schtasks /Create /TN "MuseDispatcherShadow" /SC MINUTE /MO 5 /F /TR "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <STABLE_CHECKOUT>\tools\dispatcher\run-shadow.ps1"
```

Stop it: `schtasks /Delete /TN "MuseDispatcherShadow" /F` (or create `%LOCALAPPDATA%\muse-dispatcher\STOP`).

What it does and touches:
- Reads the board with the read-only poller key through the stage 2 shadow's read path (`readOpenTasks` in
  `tools/pc2-worker/worker.js`). No board writes: the wrapper removes `DISPATCHER_LIVE`, and `tick.js` wires no
  sender, so it is a dry run even if `DISPATCHER_LIVE=1` were set (logged as "live requested; no sender in stage 3").
- Writes only `%LOCALAPPDATA%\muse-dispatcher\`: `dispatch.db` (its own ledger, separate from the stage 2
  `ledger.db`), `ticks.log` (one JSON line per tick: outcome, mode, ms, decisions by type, action results, network
  and model calls) and `scorecard-<ET date>.json` (rewritten every tick: ticks, longest tick gap, outcomes, audit event
  counts, idle cost; the REQUIREMENTS section 7 fields it cannot measure yet are listed under `notMeasured`).
- The key is read from `CROSSWALK_POLLER_KEY`, or from a file named by `CROSSWALK_POLLER_KEY_FILE` that must be
  outside the repo. It is never printed: every log line and the scorecard are scrubbed of it.
- Roster: `tools/dispatcher/roster.json` (Muse, Claude Code PC1, Claude Code PC2, the PC2 worker). PC2's liveness is
  the worker's `state.json` modification time; Muse is wakeable; PC1 is neither until its worker runs unattended.

## 9. Rollback
- It is off unless `DISPATCHER_LIVE=1`. Unset it: every action is refused and stays queued (or use the dry run).
- `STOP` or `PAUSE` file in the dispatcher home (or the worker home): the tick stops before reading the board.
- Code: revert the stage 3 commits. The upgrade is **not purely additive**: it adds columns in place (stage 2 code
  ignores them and the new tables) and rewrites a5ae8c5-era outbox rows (a dry run's `sent_at` moves to `dry_at`, real
  sends get `state = 'SENT'`). Code from before that upgrade would read those dry-run rows as still pending, so after a
  rollback below round 1, use a fresh ledger file or keep `DISPATCHER_LIVE` unset.

## 10. Review round 1 (PR #43) changes
Shared isolation list on every field; ACK only while it holds and only from an eligible holder (CONFLICT otherwise);
requeue on release and reopen; pre-send re-check and cancellation; bounded delivery retries and a move cap with PARK;
atomic per-action claims; dry run no longer closes actions; PAUSE honored; structured LOCKED marker; schema created in
one write transaction; `message.check` returns `LEDGER_ERROR` instead of throwing; private db handle; a tick row on
every path; a real model-call meter; roster skew; history pruning. One test per item in `test/stage3-review.test.js`.

## 11. Review round 3 (PR #43) changes
Isolation re-broadened (any Oracle HCM, HCM Communicate, unanchored wjg) and widened to every non-id field at any depth,
failing closed on unscannable shapes; no CLOSED marks from empty, malformed or truncated reads, and a reopen within 1 h
keeps its moves; truncated reads skip (never cancel) actions for unlisted tasks; every column added since stage 2 is
upgraded in place with an outbox backfill; a board claim of unknown or far-future age fails closed
(`CLAIM_AGE_UNKNOWN`, 5 min skew); `claimAction` honors `next_try_at`; live mode requires `workerHome`; the fetch
meter never restores a null `fetch`. Tests: `test/stage3-round3.test.js`.
