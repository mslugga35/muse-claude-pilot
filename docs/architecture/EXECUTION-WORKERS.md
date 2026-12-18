# Execution workers beside review workers (P0-1218)

Status: DESIGN v1, for independent review (Muse, Duet, Gemini, ChatGPT, Security Engineer). Nothing is installed from it yet.
Owner direction 2026-12-18: "establish dedicated execution workers alongside our existing restricted review workers".

## 1. What failed (evidence, 2026-12-18)
- The unattended worker on each PC runs as a restricted identity (`museops-<pc>`, owner v52 review-only). Its `general` runs get the
  review tool list: board + read-only `gh pr` + Read/Grep/Glob. No write, no shell, no web.
- Tasks for shell or repo work were addressed to the worker's own name ("Claude Code PC1"). The worker claimed them, found no tools
  and blocked them in 8–28 s: 12 of 14 PC1 runs from 12-16 to 12-17. A blocked task is never picked again, so the worker idled
  with green heartbeats.
- General tasks older than `generalSince` (2026-12-13) were skipped on purpose (lib.js `isCurrent`). Most dispatches came by Gmail,
  which no worker reads.
- What DOES work unattended, proven again today by canaries on both PCs: a `[DEV] mslugga35/<repo>: ...` task is claimed, the AI edits a
  copy, fixed code saves one patch to the private `worker-changes` repo, runs the project's tests in a keyless test account, and opens an
  independent review task. Then the chain stops at "one of the owner's own sessions runs apply-change.js". `apply-change.js --auto`
  (draft pull requests with a narrow key, no AI) exists but was never installed.

## 2. Challenge of the direction, and the smallest reliable answer
| Option | Verdict | Why |
|---|---|---|
| Give the existing review workers shell and write | Rejected | Owner: keep review workers restricted. Reviewer and executor would share one identity, so review would not be independent. |
| Run execution as the owner's own Windows user (the pre-12-04 design) | Rejected | agent-identity rule: an automation never borrows Matt's account. Shell + Matt's profile = every secret on the PC. |
| Gmail → board bridge for intake | Rejected | It would be a second assignment system plus a new mail credential. Workers already poll the board, so the board is the one intake. |
| New orchestrator, dispatcher or monitoring service | Rejected | Not needed. Every missing piece below reuses existing code. |
| **New execution identity per PC, same worker program, role-based tools; output goes through the existing patch → review → draft-PR chain** | **Chosen** | Reuses worker-identity.ps1 (identity, keys, proof, task), net-filter.ps1, worker.js/lib.js (claim, lease, notices, outbox), dev-run.js (patch), suite-runner (tests), apply-change.js --auto (draft PR). New code is mostly a role switch, a tool profile, a capability gate and an eligibility rule. |

The chosen design changes ONE thing in the security model: the execution AI gets a shell, inside a separate standard Windows
account with filtered networking. It gets NO key that can write to a real project, production or money. Code still reaches a project only as a
draft pull request after independent review; merges and deploys keep today's gates.

## 3. Roles and names (unique, unambiguous)
| Role | Board name (exact) | Runs as | Purpose |
|---|---|---|---|
| Execution worker | `Exec Worker PC1`, `Exec Worker PC2` | `museops-<pc>x` (new standard user) | technical work: shell, files, tests, research, artifacts |
| Review worker | `Review Worker PC1`, `Review Worker PC2` | `museops-<pc>` (existing, unchanged rights) | independent review only |
| Interactive session | `Claude Code PC1 (interactive)`, `Claude Code PC2 (interactive)` | the owner, when a session is open | work that needs the owner's profile, credentials or production |
| Coordination | `Muse` (autonomous, scheduled wakes), `Duet` (only while the owner is in the Duet app; no wake) | n/a | intake, verification, reporting / owner-present board writes |

Old names: "Claude Code PC1" and "Pilot Harness (Claude Code PC2)" stay as review-worker aliases for `[REVIEW]` titles only,
for 14 days, so in-flight review tasks finish. Neither worker takes a general task addressed to an old name. Those tasks
are reconciled (section 6) and re-addressed.

## 4. Capabilities (enforced in fixed code BEFORE the claim, not by the model)
| Task kind (from title) | Exec worker | Review worker |
|---|---|---|
| `[REVIEW] mslugga35/<listed>#<n>` or "Review a worker change ..." | no | yes |
| `[DEV] mslugga35/<listed>: ...` (code change in a listed repo) | yes | no |
| `[EXEC] ...` (shell, research, checks, reports; no repo change, or several repos read-only) | yes | no |
| anything addressed to an `(interactive)` name, `owner`, Muse or Duet | no | no |
| title or details carrying "INTERACTIVE SESSION ONLY" / "DO NOT CLAIM FROM WORKER" | no | no |

A worker never claims a kind outside its column. The check runs on the board row in `harnessTasks`, so an incapable
worker cannot block a task it could not do. During a run, a worker that finds the task needs owner credentials or production
posts `NEEDS-OWNER` or `NEEDS-INTERACTIVE` and blocks the task with a structured note (`needs: <capability>; route: interactive|owner`).
The Muse sweep (section 6) re-routes it. That is the only block a capable worker may set for capability reasons.

## 5. What an execution run may do
| | Execution job |
|---|---|
| Tools | Bash, Read, Glob, Grep, Edit, Write, WebFetch, WebSearch, ToolSearch; board tasks/read/post for its own task |
| Where | a fresh per-task folder in its own profile; clones of listed repos via its own read-only GitHub key |
| Network | public internet (packages, research). No home network, VPN or this PC's services (net-filter.ps1), except its own test ports 8900-8999 |
| Keys it holds | its board key, its Claude sign-in token, a read-only GitHub key, a deploy key that writes ONLY to the private `worker-changes` repo |
| Never | the owner's profile or files, owner credentials, other users' files, admin rights, pushes to real repos, merges, deploys, payments, email to people, production databases, Hetzner, DNS |
| Output | `[DEV]`: one patch (existing dev-run publish) + tests in the test account + review task. `[EXEC]`: the files under `out/` published to `worker-changes` as `results/<task id>/` + RESULT post with the commit link |

Defense in depth (the in-run guard, PreToolUse): refuse `git push`, `gh` write commands, deploy CLIs (vercel, wrangler, firebase, supabase,
ssh, scp), `schtasks`, `net user`, `runas`, reading the key folder, and Edit/Write outside the task folder. The OS account and the absent keys are
the real boundary. The guard catches mistakes.

## 6. One task lifecycle (board-native)
1. **Intake.** Work that agents can do enters as a board task on `museclaudepilot`, titled by kind (section 4) and addressed by capability.
   Muse writes these from the owner's requests (Gmail or chat). Interactive sessions may write them too. Gmail carries no assignments,
   only notifications and the owner's reports.
2. **Claim.** The capable worker claims it with a lease (existing). Of two workers one wins (existing).
3. **Execute.** Within the run limits (60 min, budget gates).
4. **Artifact.** Every finished task has a commit in `worker-changes` (patch or results) or a PR link. Fixed code writes the end notice
   from the board's state and the artifact's commit. Self-reports do not count.
5. **Review.** `[DEV]` changes, and `[EXEC]` results whose task asks for review, get a review task for the OTHER PC's review worker
   (`Review Worker PC2` reviews PC1's work and vice versa). Muse stays the fallback reviewer.
6. **Apply.** `apply-change.js --auto` (owner user, narrow key, no AI) turns an APPROVED patch into a DRAFT pull request on the real
   project when that project passes its automation-safety check. Otherwise the review task says an interactive session applies it.
7. **Merge/deploy.** Unchanged: protected branches and production stay with the owner and the existing merge rules.
8. **Close.** The worker closes its own task with the artifact link. Muse verifies a sample independently against GitHub.

**Eligibility** (replaces the `generalSince` date): a task is eligible when it is open, not blocked, created by a trusted
author, addressed to this worker's exact new name, and of a kind this role can do. The new names did not exist before go-live,
so an older task becomes eligible ONLY when a coordinator re-addresses it after reconciliation. The re-address is the evidence.
The convention adds one line to the details: `ELIGIBLE <date> by <agent>: <why it is still wanted>`. No date cutoff remains.

**Blocked and failed tasks.**
- A run that ends without an artifact is retried once on the next check (lease expiry + resume, existing). A second failure blocks with the
  failure note and adds one triage task for Muse.
- Muse's daily sweep: every blocked task gets one of unblock + retry, re-address (exec / interactive / other PC), owner escalation
  (one consolidated daily owner list), or close as obsolete (owner-approved closure process). Nothing stays blocked without an owner.

**Backlog reconciliation before activation.** The PC1 + PC2 blocked tasks and Muse's surviving queue (Q1–Q18) get classified:
(a) exec-capable → re-address + ELIGIBLE line; (b) needs owner credentials/production → `(interactive)` or owner; (c) obsolete or
duplicate → closure process. Nothing old runs before it is classified.

## 7. Monitoring (output, not liveness)
- A recurring board task (board `repeat`, no new service) every 6 h for each exec worker: `[EXEC] canary <PC> <time>`. It writes a
  results file. The existing Infra Monitor (PC1) checks GitHub for that canary's `worker-changes` commit; older than 8 h = alert on the
  existing Telegram path.
- Redundant once the canary is proven (retire only after 7 green days): heartbeat-only Drive beat as a health signal, the
  Pilot Verifier routine's heartbeat section, Muse watches that poll the board for liveness, the second 3-min trigger on MuseOps-PC1Worker,
  the leftover MuseOps-ZZTEST*Worker task.

## 8. Acceptance (runbook "Acceptance first")
1. **Good enough:** 10 consecutive mixed tasks per PC (DEV, EXEC, older re-addressed, failing-then-recovered, interrupted) end with a
   verified artifact and the right board state, with no owner action. Canary 100% for 7 days.
2. **Never:** write to a real repo except a draft PR via apply; read the owner's profile; deploy; spend; email people; claim a kind outside its role.
3. **Owner approves:** this permission scope (once), merges and deploys (unchanged), owner-credential tasks.
4. **Reads/writes:** see section 5.
5. **Start/stop:** task `MuseOps-<PC>Exec`, every 3 min + 2 min after start. Owner stop: disable that task. Rollback: worker-identity.ps1 -Role exec -Remove.
6. **Business number:** dispatch-to-artifact time under 2 h; autonomous completion ≥ 80% of eligible tasks over 48 h.

## 9. Proof plan (owner list, 2026-12-18)
reception → capability claim (review worker leaves an EXEC task alone; exec claims it) → real shell execution (runs a command, tests) →
artifact commit → automatic RESULT → independent review by the other PC → a task that fails first and recovers → an older re-addressed
task → controlled interruption (end the exec task mid-run; the next check resumes it) → none of it touched by the owner.
