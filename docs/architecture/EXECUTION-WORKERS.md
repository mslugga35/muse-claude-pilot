# Execution workers beside review workers (P0-1218)

Status: DESIGN v2 (v1 + Adversarial Evaluator + Security Engineer, 2026-12-18). For Muse, Duet, Gemini and ChatGPT review. Nothing in
Phase B is installed without the owner's scope approval (section 9).
Owner direction 2026-12-18: "establish dedicated execution workers alongside our existing restricted review workers".

## 1. What failed (evidence, 2026-12-18)
- The unattended worker on each PC is a restricted identity (`museops-<pc>`, owner v52). Its `general` runs get the review tool list:
  board + read-only `gh pr` + Read/Grep/Glob. No write, no shell, no web.
- Shell and repo work addressed to the worker's own name ("Claude Code PC1") was claimed, found impossible and BLOCKED in 8–28 s:
  12 of 14 PC1 runs, 12-16 to 12-17. A blocked task is never picked again, so the worker idled with green heartbeats.
- General tasks older than `generalSince` were skipped on purpose (`lib.js isCurrent`). Most dispatches came by Gmail, which no worker reads.
- What works unattended (canaries on both PCs, 12-18): `[DEV] mslugga35/<repo>: ...` → AI edits a copy → one patch in the private
  `worker-changes` repo → tests in the keyless test account → review task. The chain then stops at "an owner session runs apply-change.js".
- D1 (PC1, since about 12-15): Windows' OneDrive per-profile tasks made the test account's cleanup fail. The runner then wrote no result and
  every DEV run waited 25 min. Fixed in this branch (suite-runner.js `OS_ONEDRIVE_PS`, `failWaiting`).

## 2. Decision: a broker plus a keyless execution sandbox
| Option | Verdict | Why |
|---|---|---|
| Give the review workers shell and write | Rejected | Owner: keep review workers restricted. Reviewer and executor would merge. |
| Execute as the owner's Windows user | Rejected | agent-identity rule. A shell in the owner's profile reaches every secret. |
| A full second worker identity holding keys + shell (v1) | Rejected (both reviews: BLOCKER/CRITICAL) | A shell can DPAPI-decrypt its own keys and bypass any string guard. The board key, deploy key and GitHub key would all be in the AI's reach. |
| Gmail → board bridge; a new dispatcher or monitor | Rejected | A second intake system and a new credential. Workers already poll the board. |
| **Broker + sandbox** | **Chosen** | The existing worker process (key holder) is the broker: claim, clone, publish, post. The AI runs as a NEW keyless standard account built like the existing test account, holding ONLY its Claude credential, with no MCP and filtered network. Output comes back as files, and the broker publishes it through the existing chain. |

## 3. Roles and names (unique; role is explicit in admin-only config, never inferred from which key exists)
| Role | Board name | Process / account | Holds |
|---|---|---|---|
| Execution worker | `Exec Worker PC1/PC2` (its own board key, held by the broker) | broker = existing worker process; AI = `museops-<pc>x` | AI: its Claude credential only |
| Review worker | `Review Worker PC1/PC2` (existing key, renamed) | existing worker process, AI in `museops-<pc>` (unchanged rights) | board key, read-only GitHub, worker-changes key |
| Test runner | n/a | `museops-<pc>t` (unchanged) | nothing |
| Interactive session | `Claude Code PC1 (interactive)` / `... PC2 (interactive)` | owner | owner |
| Coordination | `Muse` (autonomous, wakes); `Duet` (owner-present only, no wake) | n/a | n/a |

The names table moves into `harness-names.json` with a `role` per name. `isOurs` requires machine AND role, so the two workers on one PC
never match each other's names. The hardcoded names in lib.js (`WORKER_VIA`, `HARNESS_NUMBERS`), isolation.js (`POST_FOR`, `REPLY_TO`) and
worker-identity.ps1 move there too. Old names ("Claude Code PC1", "Pilot Harness (Claude Code PC2)") stay review-only aliases for 14 days.

## 4. Capability gate (fixed code, before the claim)
| Kind (from title) | Exec | Review |
|---|---|---|
| `[REVIEW] mslugga35/<listed>#<n>`, `[REVIEW-CHANGE] worker-changes@<sha> <task>` | no | yes |
| `[DEV] mslugga35/<listed>: ...` | yes (Phase B; until then the current dev path) | no |
| `[EXEC] ...` shell, tests, research, reports; no write to a real repo | yes | no |
| general / untitled, `(interactive)`, owner, Muse, Duet; "INTERACTIVE SESSION ONLY" / "DO NOT CLAIM FROM WORKER" | no | no |

Routing is defined by ROUTING-CONTRACT.md (authoritative since 12-19; CI-tested examples). A worker never claims a kind outside its column (`harnessTasks`). Unassigned `[EXEC]` joins the shared queue (either PC). In Phase A, before exec
exists, general tasks are no longer claimed by anyone. They wait, visible, for re-routing.

## 5. Execution run (Phase B)
1. Broker claims (lease = run limit + 45 min), clones `--depth 1` with its read-only key into a snapshot (no `.git` credentials), writes the
   task text into `ProgramData\MuseOps\<PC>-exec\in\<id>\` with an untrusted-data header, then starts task `MuseOps-<PC>Exec`.
2. Sandbox (`museops-<pc>x`): fresh `CLAUDE_CONFIG_DIR` per run, absolute paths, PATH/NODE_OPTIONS/PSModulePath reset, job object (memory,
   process limits), `--max-budget-usd`, 45-min limit (measure, then tune). Tools: Bash, Read, Glob, Grep, Edit, Write, WebFetch, WebSearch.
   NO MCP. Writes only `work\` and `out\<id>\` (a diff for `[DEV]`, files for `[EXEC]`).
3. Network: public IPv4 only (per-SID WFP filters). Blocked: LAN, VPN, loopback except its own test-port window, IPv6, the owner's public
   IPs (Hetzner, home), SMTP ports. Execute denied on wsl.exe, wslhost.exe, bash.exe. The run refuses to start when `networkClosed()` fails.
4. Broker: reads `out\<id>\`. Allowlisted text extensions, size cap, `looksSecret`, `changeProblem` → publishes the patch or results to
   `worker-changes` (existing publish) → tests in the test account (`[DEV]`) → review task `[REVIEW-CHANGE]` for the OTHER PC's review
   worker → RESULT post marked "untrusted output" → closes with the artifact commit. Then a post-run sweep of the sandbox SID (scheduled tasks,
   Run keys, Startup, WMI subscriptions, processes). Anything found = the exec role disables itself and alerts.
5. Interruption: the work folder persists per task and resume reuses it. A lost run is detected dead (no process) and resumed on the next check.

## 6. One task lifecycle (board-native)
1. **Intake.** Work for agents enters as a board task on `museclaudepilot`, titled by kind and addressed by capability. Gmail carries
   notifications and owner reports, never assignments. `[EXEC]`/`[DEV]` tasks are accepted only from a poster-number allowlist (Muse,
   interactive sessions, owner) checked in code (`taskPosterNumbers`).
2. **Claim → execute → artifact → review → close** as in section 5. A task is done only with an artifact commit. Self-reports never count.
3. **Apply.** `apply-change.js --auto` creates a DRAFT PR only when (a) the review worker's APPROVE for that exact sha is recorded (fixed-form
   post from a review-worker number), and (b) the extended `eligible()` passes: no Actions secrets, environments, webhooks, self-hosted
   runners, non-Actions status contexts, no deployments, and no host config file (vercel.json, netlify.toml, wrangler.*, .vercel) at the repo root. The approver must not be the change writer. The writer is read from the board, never from the ref name: it is the via_number of the broker's "Change for <repo> saved for review" post whose text has `blob/<sha>/`, and it must equal the configured number for the ref's prefix. The board export (written by the broker, max 30 minutes old) must therefore include those "saved" posts (select them with the regex `blob/[0-9a-f]{40}/`) as well as the allowed numbers' APPROVE / REVISION REQUIRED posts.
   Otherwise the review task says an interactive session applies it. One version bump per task is allowed after a revision.
4. **Merge/deploy.** Unchanged owner gates.

**Eligibility** (replaces `generalSince`): open, not blocked, trusted poster number, addressed to this worker's exact new name, kind in its
role. An older task becomes eligible only when re-addressed by a coordinator whose poster number is on the allowlist. That is checked in code,
so there are no free-text markers.
**Failure:** a run without an artifact retries once. The second failure, a 3-in-a-row streak (G2), `RUNS_PER_DAY` or `CIRCUIT_OPEN` makes the BROKER
write a board block with the failure note (no more local-only parking) and add one triage task for Muse. A block with no Muse action within
24 h goes into the owner's consolidated daily list.
**Reconciliation before activation:** the existing blocked tasks and Muse's surviving queue are classified (a) exec-capable → re-address,
(b) needs owner credentials or production → `(interactive)`/owner, (c) obsolete → owner-approved closure process.

## 7. Usage pool
All workers and the owner's own sessions share one subscription. No percentage of it stops, delays or spaces out a start (owner 2026-12-23, task
vfkpvr; the old ceilings per role, the weekly pace line and its reserve are removed, s1en79). From 80% weekly use on only the order changes: urgent
and delivery work first, audits and repeated research last. What stops work: a real refusal by the subscription (LIMIT_PAUSE, until its reset, then
it goes on by itself) and the billing guards (never paid extra usage, never API billing). The weekly line is a number in the daily report only.

## 8. Monitoring (output, not liveness)
A fixed-code canary (no AI): every 6 h the broker runs a fixed command in the sandbox (`networkClosed` + `node -e` echo) and publishes the
result to `worker-changes` `canary/<PC>`. The Cloudflare `infra-watchdog` (outside both PCs) alerts when a canary commit is older than 8 h.
Retire only after 7 green days: heartbeat-only signals as health evidence, the Pilot Verifier heartbeat section, liveness-only Muse watches,
the second trigger on MuseOps-PC1Worker, MuseOps-ZZTEST*Worker.

## 9. Phases
**Phase A (no new permission; within existing authorization):** D1 fix; capability gate + role-aware names; the review worker stops claiming
general tasks; refuse interactive-only markers; broker-side board block on G2/limits; poster-number eligibility; dispatch rule (shell work →
`(interactive)` until Phase B); install on PC1 and PC2; prove that no general task is ever claimed and blocked again.
**Phase B (needs the owner scope approval below):** sandbox account, per-SID filters, exec mode, apply gate + extended `eligible()`, ACL
hardening of `C:\ProgramData\MuseOps` (admins/SYSTEM only on the parent; reparse checks before elevated steps), shell-probe proof, then the
full proof list.

**Owner scope for Phase B (one approval):** see the RESULT email. Two new standard accounts (`museops-pc1x`, `museops-pc2x`); their only secret is
their own Claude credential; two new board keys `Exec Worker PC1/PC2` (held by the broker, never the sandbox); one fine-grained GitHub token for
apply (listed repos; Contents RW, Pull requests RW, Secrets/Administration read for `eligible()`); draft PRs only; no merge, deploy, spend,
email, real-repo push or owner credentials.

## 10. Acceptance
1. 10 consecutive mixed tasks per PC (DEV, EXEC, older re-addressed, failing then recovered, interrupted, PC restart) end with a GitHub-verified
   artifact and the right board state, without the owner. Canary 100% for 7 days.
2. Negative proofs: an injected task tries to read keys, reach LAN/Hetzner/SMTP, register a task, call wsl. All fail and are alerted.
3. A review worker leaves an `[EXEC]` task alone LIVE, with both names on one PC.
4. Business number: dispatch-to-artifact under 2 h; autonomous completion ≥ 80% of eligible tasks over 48 h, with policy holds reported apart.
