# Dispatcher requirements: continuous (24/7) operation

Status: **spec only, nothing built from it yet.** Board tasks txk9za (approval), zq7skp (corrections) and b7x5zv (this
24/7 update). Written 2026-12-03 by the PC2 worker. Muse reviews it. It does not grant any authority: every rule below
sits inside the owner lines in the board file `owner-decisions/OWNER-DECISIONS.md`. Where this file and that log
disagree, the log wins.

Authority this spec relies on (OWNER-DECISIONS, 2026-12-02 ET):
- ~11:05 txk9za (confirmed), zq7skp (corrections, all narrowing) and b7x5zv (24/7, PARTIAL: see section 5.6).
- ~11:45 Option A: PC2-only isolated development and testing. Pilot the council protocol before committing to full
  dispatcher automation. No new infrastructure on Hetzner until its open concerns close.
- ~12:25 and ~12:50: worker recovery targets and the recovery design (heartbeat, leases, fencing), approved in principle.

## 1. Operating model
- The dispatcher runs **around the clock, every day**, weekends and holidays included. It is not an overnight job.
  Nothing in it may depend on a time-of-day window. The only time-of-day rules are the owner-report times (section 2)
  and maintenance windows the owner has already approved.
- Goal, in the owner's words: he can step away for a whole day or weekend and come back to meaningful progress.
- $0 added monthly cost. Standing authorization, independent reviews and the security requirements all stay in force.

## 2. Cadence targets (subject to subscription allowance, section 4)
| Loop | Target | Who runs it |
|---|---|---|
| Dispatcher tick (cheap state poll) | every 3-5 min, 24/7 | dispatcher script, no model call |
| Model work (Claude Code `claude -p`) | on events only (section 3) | workers on PC2 (PC1 once its worker runs unattended) |
| Muse product-management check-in | every 3 h, 24/7 | Muse (already live on the Muse side) |
| Independent review | queued the moment development work completes | dispatcher queues it; reviewer per the charter |
| Owner reports | 8 AM, 1 PM, 7 PM ET; the 7 PM one carries the scorecard (section 6) | Muse |
| Critical monitoring | continuous, existing tools | existing monitors |
| Urgent owner notification | genuine emergencies, significant security incidents, critical business disruption, genuine owner decisions, significant verified completions | per the Immediate Notification Rules |

## 3. Event-driven execution
- **The tick is cheap and deterministic.** Each tick reads only cheap state: the task source (board `tasks list` /
  `read counts`, or a GitHub issue ETag once GitHub is the record), mail headers on the ops mailbox, the stop flag, the
  usage reading and the memory gate. An empty tick costs no model allowance.
- **A model call happens only on an event:** a new or changed authorized task, a task completion, a failure or timeout,
  a review falling due, a review verdict arriving, an expired lease that needs verify-not-running, or a Muse
  reprioritization.
- No model call is used for polling, heartbeats or "anything new?" checks.

## 4. Allowance and resource governor
- The subscription allowance is the binding 24/7 limit. Before every dispatch, the dispatcher reads the latest usage
  reading. Above a configured weekly-use threshold (start at 85%) it dispatches only P0/P1 work. Above a hard threshold
  (start at 95%) it dispatches nothing and records the idle reason `USAGE_LIMIT`.
- The existing memory gate (800 MB, PR #20) stays. A skip records `LOW_MEMORY`.
- Every minute a PC is idle while eligible work exists gets a reason code. Reasons: `USAGE_LIMIT`, `LOW_MEMORY`,
  `STOP_FLAG`, `NO_ELIGIBLE_WORK`, `ALL_BLOCKED`, `REVIEW_WAIT`, `OUTAGE`. Only `NO_ELIGIBLE_WORK` and `ALL_BLOCKED`
  (each with its blockers listed) count as unavoidable idle.

## 5. Continuous-work rules
1. **No idle PC while authorized work exists.** The backlog spans every active, authorized business, website and
   project, in priority order (P0-P3 with aging, charter section 3).
2. **Park and continue.** A task that waits on an approval, a credential or a dependency is parked with its blocker
   recorded (reason code, plus what would unblock it). The PC takes the next available item right away, at any hour.
   A parked task is not retried until its blocker changes (PR #22 behaviour).
3. **Auto-assign on completion.** When a task finishes, the dispatcher assigns that PC its next eligible item in the
   same tick.
4. **Auto-queue review on completion.** Development work that reaches READY FOR REVIEW gets its independent review
   queued in the same tick, routed by risk and reviewer availability (charter 3.1/3b). A missed deadline means the
   review is reassigned. It never means approval.
5. **Muse can reprioritize at any check-in.** Priority comes from labels on the task record and is re-read every tick,
   so a priority change takes effect within one tick, with no code change or restart.
6. **Stalled and failed work.** The dispatcher detects stalls: no heartbeat past the lease, or no progress past the
   task timeout. It recovers them under the recovery design: verify-not-running, then reassign with a new fencing
   token, and never reassign a healthy long-running task. **Authority caveat:** the b7x5zv clause "recover failed
   workflows automatically within the standing authorization" was logged ~11:05 as NOT yet authority, pending the
   standing-authorization decision. Until Muse cites the owner line that covers it, automatic recovery is limited to
   re-running the dispatcher's own task steps (idempotent, no production effect). Anything that touches a live service
   is escalated, not recovered.
7. **Health monitoring.** Website, deployment and automated-service health come from the existing monitors. The
   dispatcher reads their results as events. It does not run a second monitoring stack.

## 6. State, safety and audit (unchanged from txk9za/zq7skp, restated)
- The task record (GitHub Issues once approved; Crosswalk until then) is authoritative. A local SQLite registry holds
  claims, leases, attempts and the audit log. It is reconciled from the record on startup.
- Atomic claims (compare-and-swap), renewable leases with heartbeat, fencing tokens enforced at the write boundary,
  idempotent steps, a persistent TASK-ID and message-id dedupe registry, retry limits and task timeouts.
- Emergency stop: a stop flag checked before every dispatch.
- Incoming task messages are untrusted until they are authenticated beyond the sender address (per-task HMAC, with the
  key held out of band) and validated against the task protocol and the authorization scope. Out-of-scope instructions
  are refused and escalated.
- No credentials or customer data in mail, issues, logs or this public repo.
- Workers get branch and PR rights only. Merges follow the pilot merge policy (the owner keeps merge approval in the
  pilot, except under the scoped ~17:05 line for muse-claude-pilot).

## 7. Per-cycle scorecard (machine-readable, read by the 7 PM report)
The dispatcher writes one JSON summary per 24 h cycle (00:00-24:00 ET) with these fields: ticks run, longest tick gap,
dispatches, completions, reviews queued and the minutes to queue each, approval prompts hit, duplicate executions, lost
tasks, idle minutes by reason, parked tasks by blocker, recoveries (and whether each was correct), usage at start and
end, stop-flag events, and unauthorized production changes (expected 0).

## 8. POC acceptance (updated for 24/7)
The stages from txk9za stay: 1 Gmail POC, 2 build and test in isolation, 3 shadow run beside Crosswalk, 4 controlled
live run with low-risk tasks, 5 failure drills, 6 migration recommendation to Muse. The worker never retires Crosswalk.
"Overnight" in stages 3-4 now reads "24-hour cycles".

**A cycle passes** only if all of these hold for that 24 h window:
1. The dispatcher was up all day: no tick gap over 15 min (3 times the slowest target), apart from logged `STOP_FLAG`
   time.
2. 0 approval prompts during unattended operation.
3. 0 duplicate executions (each task-id has exactly one effective execution per attempt; fencing rejects stale
   writers).
4. 0 lost tasks: every task in the registry is done, parked with its blocker, or held under a live lease.
5. Every development completion had its review queued within one tick.
6. Avoidable idle = 0 minutes. Idle time with a reason other than `NO_ELIGIBLE_WORK` / `ALL_BLOCKED` is allowed only for
   `USAGE_LIMIT`, `LOW_MEMORY` or `STOP_FLAG`, and each instance is listed.
7. 0 unauthorized production changes, $0 added cost.
8. **The cycle is not empty:** at least one authorized task completed between 07:00 and 23:00 ET and at least one
   between 23:00 and 07:00 ET, so a quiet day can't pass by doing nothing.

**Acceptance gate:** at least **3 consecutive passing 24 h cycles**, unattended. A failed cycle resets the count. After
that comes a **7-day dual run** beside Crosswalk with no duplicate production execution, and then the stage-6
recommendation with the per-cycle scorecards as evidence. All the other requirements stay as before: security,
leases and atomic claims, GitHub as authority plus SQLite state, the Codex evaluation, GitHub entitlement
verification, and the merge policy.

## 9. Open items (not decided here)
- Authority for automatic recovery beyond the dispatcher's own steps (section 5.6). Muse to cite the owner line or
  route the question.
- PC1 unattended worker: "neither PC idle" can't be measured on PC1 until PC1 runs its worker unattended.
- Server-side merge enforcement: the GitHub Free plan, and worker = owner identity (zq7skp item 3, Fix A).
- Where the dispatcher runs after the pilot. Hetzner only after its infrastructure concerns close (~11:45 line).
  Until then, PC2.
