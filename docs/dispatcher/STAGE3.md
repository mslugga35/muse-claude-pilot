# Dispatcher stage 3: routing, ACKs, retries, escalation

Status: **code and tests only. Ships disabled. Nothing is scheduled, installed or live.** Spec: `REQUIREMENTS.md`.
Builds on stage 2 (`ledger.js`, `message.js`, `shadow.js`). Risk tier: Medium while dry-run; the change that turns
the live executor on is High (it sends board posts) and needs its own review and owner approval.

## 1. What it does
One tick (every 3-5 min, no model call):
1. Stop flag (`STOP` in the dispatcher home)? Stop before reading anything.
2. Read the board once (the worker's `readOpenTasks` shape: `{ open, rows }`).
3. For each open task, inside ONE SQLite transaction (`BEGIN IMMEDIATE`): read its assignment and lease, call the pure
   router `route()`, write the decision, its audit line and any outbound action.
4. Hand every undelivered outbound action to the executor. The stop flag is checked again before each action.
5. Record the tick's cost (wall time, CPU, bytes read, network calls, model calls).

| File | Role |
|---|---|
| `tools/dispatcher/route.js` | Pure routing: `route()`, `taskClass()`, `agentAck()`, `isIsolated()` |
| `tools/dispatcher/ledger.js` | SQLite: leases (stage 2), `assignments`, `outbox`, append-only `audit`, `tick_cost` |
| `tools/dispatcher/dispatch.js` | `dispatchTick()`, `dryRunExecutor`, `liveExecutor()`, `chooseExecutor()`, `idleCostReport()` |

## 2. Routing rules
Decisions: `ASSIGN(agent)`, `ACK_PENDING`, `ACKED`, `RETRY`, `ESCALATE`, `REASSIGN(agent)`, `LOCKED`, `SKIP(reason)`.

Checked in this order:
1. Bad task id: `SKIP(BAD_ID)`.
2. Isolation: title, details, blocked note, note or assignee matching
   `sharepoint|formgen|wjg|oracle-hcm|hcm-communicate|safety-forms|dossier|job-search|interview|claritev|mycheatsheet`:
   `SKIP(ISOLATED)`. Nothing is written to the ledger for it.
3. Class from the assignee (`for`), using the worker's own `names.js` rules:
   - owner / Matt: `SKIP(OWNER_TASK)`. Owner tasks are never assigned to an agent.
   - Muse / lilSlug: class `muse`, agent `Muse`.
   - a PC1 name: class `claude`, agent `PC1` only. A PC2 name (including the generic "claude code"): `PC2` only.
     With `[ANY-CLAUDE]` in the title or details, either Claude worker may take it.
   - an interactive session, Codex, a relay on a PC: `SKIP(OTHER_AGENT)`. Empty: `SKIP(UNASSIGNED)` unless `[ANY-CLAUDE]`.
4. `by`/`via` outside the worker's trusted lists: `SKIP(UNTRUSTED)`.
5. Claim-guard lock (section 4): `LOCKED`. Any other blocked note: `SKIP(BLOCKED)` (parked, never retried on a timer).
   `after` in the future: `SKIP(NOT_YET)`.
6. A HELD lease that is still live, a board claim, or the assignee's own IN PROGRESS / RECEIVED post: `ACKED`. A task held
   under a live lease is **never** reassigned. A lapsed lease: `SKIP(LEASE_LAPSED)`; `Ledger.recover()` handles it
   (verify-not-running first).
7. Not yet assigned: `ASSIGN` to an available eligible agent (seen in the last 15 min, or `wakeable`), else to the pinned one.
8. Assigned, no agent-ACK: wait until `next_retry_at`, then `RETRY` (attempts 2 and 3; deadlines +5, +10, +20 min),
   then `ESCALATE` once (claude tasks to Muse; Muse's own tasks to `OWNER_QUEUE`, which the daily owner report reads,
   never an interrupt), then after 10 min of grace `REASSIGN` to another available agent **of the same class's
   eligible list**. For a pinned task that list has one agent, so it stays escalated and is never moved to the other PC.

Defaults (`ROUTE_DEFAULTS`): `ackWindowMs` 5 min, `maxAttempts` 3, `escalateGraceMs` 10 min, `liveWindowMs` 15 min,
`lockRecheckMs` 10 min.

## 3. ACK definitions
Both are rows in `assignments` and lines in `audit`, with timestamps.
- **dispatcher-ACK** (`dispatch_ack_at`, audit `DISPATCH_ACK`): the tick that first sees a routable task records it and
  its intended assignee. By construction this is the same tick (`dispatchAckMs` = 0 from first sight;
  `sinceCreatedMs` measures from the board's `created_at`, so it includes tick spacing and any dispatcher downtime).
- **agent-ACK** (`agent_ack_at`, audit `AGENT_ACK`): the assignee claimed the task: a live ledger lease, a board claim
  (`status` claimed/in progress or `claimed_by`), or its own harness post that the worker's `boardSkip()` reads as
  IN PROGRESS / RECEIVED / awaiting review. `agentAckMs` = `agent_ack_at - assigned_at`.
- `Ledger.ackMetrics(taskId)` returns both, plus attempt and generation.

## 4. Coexistence with the repo claim guard (PC1, built separately)
- The dispatcher decides **which agent owns a TASK**. The guard decides **who may edit or deploy a REPO**. Shared key:
  the board task id.
- The dispatcher treats a task as LOCKED when its blocked note contains `BLOCKED:LOCKED` (or starts with `LOCKED`), or
  when the task carries a guard fence token (`fence` field or `fence=<token>` in the blocked note).
- LOCKED is **blocked, not failed**: no retries, no escalation and no new notification while locked. The fence token is
  stored (`assignments.fence_token`); `recheck_at` = the task's `lock_expires_at`, else now + 10 min.
- When the lock clears, the task goes back to waiting for its ACK with a **fresh** window (audit `UNLOCKED`), so a
  released lock never triggers a burst of retries.
- The dispatcher never writes the guard's state and never reads the repo.

## 5. Outbound actions and idempotency
- Every action is a row in `outbox`, keyed `<kind>:<task>:g<generation>:<agent>:a<attempt>`, inserted with
  `INSERT OR IGNORE` in the same transaction as the decision. The same key can only ever exist once, so a repeated
  decision or a second dispatcher queues nothing new.
- An action stays queued until the executor reports success. A failed or refused send is retried next tick **under
  the same key**; the live `send()` must pass that key to Crosswalk as `idempotency_key`, so the board also refuses a
  duplicate post or task. A crash between commit and send loses nothing: the next tick (after a restart) sends it.
- Kinds: `notify` (tell the assignee), `update` (reassign: change `for`), `escalate`, and `claim` (reserved; claiming
  stays the agent's own act).
- Executors: `dryRunExecutor` (the default) marks each action `DRY_RUN` and sends nothing. `liveExecutor({ home, env,
  send })` refuses with `NOT_LIVE` unless `DISPATCHER_LIVE=1`, refuses with `STOP_FLAG` while a `STOP` file exists
  (checked per action), and calls the injected `send()`. Stage 3 has **no real `send()`**: none is wired to Crosswalk,
  and no test reaches a real service.

## 6. Idle cost
`dispatchTick` records per tick: wall ms, CPU µs (`process.cpuUsage`), bytes read and network calls (reported by
`readTasks`/`send` through the meter), model calls (always 0) and actions. `idleCostReport(ledger, from, to)` gives
per-hour totals over ticks that sent nothing.

Measured on PC2 (ARM64, Node 24), simulated 24 h at one tick per 5 min, 20 open tasks, board read stubbed at 8 KB:
**12 ticks/h, ~34 ms wall/h and ~27 ms CPU/h for the dispatcher's own work, 12 board reads/h, 0 model calls**;
the ledger file was 68 KB after the day. The real board read (one Crosswalk session per tick, as the worker already
does) is the dominant cost and must be measured in the shadow run.

## 7. Still needed before it goes live
1. A CLI/scheduled entry point for `dispatchTick` (not written: stage 3 must not schedule anything) and a real `send()`
   wired to Crosswalk with the dispatcher's own least-privilege key (never the owner's).
2. A roster source (agents' last-seen times: worker state files, board posts), read-only.
3. **24 h shadow run** of stages 2 + 3 together in dry-run, on PC2, comparing its decisions with what actually happened.
4. **Independent code review (Codex) and security review (Security Engineer)** of this branch.
5. Owner approval of the specific commit that sets `DISPATCHER_LIVE=1` (High tier: outbound posts).
6. The 9 live acceptance checks, each measured from the ledger and the board:

| # | Check | How it is measured |
|---|---|---|
| 1 | Delivery to the correct agent | Every `ASSIGN`/`REASSIGN` agent is in the task class's eligible list; audit vs board `for` |
| 2 | ACK within 5 min | `ackMetrics`: `agentAckMs` ≤ 5 min (or a `RETRY` row exists), per task, over the run |
| 3 | Execution starts without the owner | Tasks reaching agent-ACK with no owner post between assign and ACK |
| 4 | Agents talk directly | Every outbound action's target is PC1/PC2/Muse (`OWNER_QUEUE` only for a silent Muse) |
| 5 | Retries, no duplicates | Board posts/tasks per outbox key = 1; outbox `tries` > 1 rows still produce one post |
| 6 | Survives reboots and outages | Tick gaps from `ticks`; drills: kill mid-tick, reboot, board outage (`BOARD_READ_FAILED`) |
| 7 | No blanket permissions | Dedicated key with post/task rights only; no admin; stop flag and isolation intact |
| 8 | Minimal idle cost | `idleCostReport` over 24 h; model calls = 0 |
| 9 | Owner, status, audit per task | Every routed task has an `assignments` row (agent, state) and an `audit` trail |

## 8. Rollback
- It is off unless `DISPATCHER_LIVE=1`. Unset it: every action is refused and stays queued (or use the dry run).
- `STOP` file in the dispatcher home: the tick stops before reading the board and before each action.
- Code: revert the stage 3 commits. The ledger's new tables are additive; stage 2 code ignores them.
