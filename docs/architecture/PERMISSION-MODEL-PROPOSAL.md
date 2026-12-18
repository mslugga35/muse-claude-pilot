# PERMISSION-MODEL-PROPOSAL: dedicated execution worker (P0-1218, INSPECT-PC1-1218-A)

Companion to `EXECUTION-WORKERS.md` (design v2). Reviewed so far by: Adversarial Evaluator and Security Engineer (both BLOCKER on v1 →
broker split adopted), Gemini round 2 (via Muse). Pending: Muse, ChatGPT, Duet. Not installed. Phase B needs the owner's scope approval.

## 1. Principle
The boundary is the operating system and the absence of credentials, not a list of strings. The AI that runs shell commands is a
separate standard Windows account (`museops-<pc>x`). Its only secret is its own Claude credential. It has no MCP server, no GitHub key and no board key. Everything
that needs a key (claim, clone, publish, post, close) is done by the existing worker process (the broker), which never runs AI-chosen commands.
`bypassPermissions` is NOT used. The tool list is explicit.

## 2. Allowed tools (execution sandbox) and why
| Tool | Why it is needed | Limit |
|---|---|---|
| Bash | build, test, run scripts, inspect output: the work itself | runs as the keyless sandbox account; job object (memory, process count); 45-min run limit; budget cap |
| Read, Glob, Grep | read the task folder and the repo snapshot | OS ACLs: own profile + its task folder only |
| Edit, Write | change files | guard: inside the task folder only |
| WebFetch, WebSearch | research tasks, docs | public internet only (section 4); output treated as untrusted |
| none else | no MCP (board, Drive), no Task/agent spawning, no NotebookEdit | |

**Disagreement with Gemini r2 ("shell limited to an allowlist"):** a command allowlist cannot express development work (node, npm,
python, git, test runners invoke arbitrary code by design). A string allowlist or denylist is also bypassable through interpreters (`node -e`,
encoded PowerShell), as both reviewers found in the existing guard. The enforceable boundary is the account plus the network plus no credentials. The guard
stays as a seatbelt: it refuses `git push`, `gh`, deploy CLIs, `schtasks`, `sc`, `net user`, `runas`, `wsl`, and edits outside the task folder.

## 3. Filesystem scope
- Read/write: its own profile, `ProgramData\MuseOps\<PC>-exec\{work,out}\<task>` (created by the broker, ACL for that account only).
- Read only: the repo snapshot the broker cloned (`--depth 1`, no `.git` credentials), the Claude binary.
- Denied (and proven denied as that account before the task is enabled): the owner's profile, every other user's profile, the review worker's
  and test account's folders, `ProgramData\MuseOps\<PC>` config, credential stores, HKLM Winlogon, other users' process command lines.
- The parent `C:\ProgramData\MuseOps` gets admins/SYSTEM-only ACLs. Elevated scripts check for reparse points before acting.

## 4. Network scope
Per-SID WFP filters (net-filter.ps1 made per-account; today it supports one account and a second install would wipe the first):
public IPv4 only. Blocked: LAN, VPN (100.64/10), loopback except its own port window, IPv6, the owner's own public IPs (Hetzner, home), SMTP ports
25/465/587/2525. Execute is denied on wsl.exe, wslhost.exe and bash.exe (WSL traffic bypasses per-user filters). A run refuses to start if the
filter probe (`networkClosed`) fails.

## 5. Credential boundaries
| Credential | Holder | Can |
|---|---|---|
| Claude credential (`claude setup-token`) per sandbox | sandbox account (DPAPI, own) | inference on the owner's subscription; budget-capped; revocable |
| Board key `Exec Worker PCn` (new) | broker (existing worker account) | claim, post, close its OWN tasks (existing guard rules) |
| Read-only GitHub key | broker | clone listed repos |
| worker-changes deploy key | broker | write the private patch repo only |
| Apply token (fine-grained) | `apply` task as its own identity, not the owner session | draft PRs on listed repos after a recorded review APPROVE |
| Owner credentials, production, money, DNS, Hetzner, Supabase, Stripe, Vercel/Cloudflare | nobody here | — |

## 6. Hooks and owner-only rules that stay in force
claim-guard and merge-guard (interactive sessions), the no-merge and no-deploy rules, owner-only installs (elevated installer), employer
isolation (refused in code before any run, `isEmployerTask`), Settings Guard, review independence (the other PC's review worker reviews).

## 7. Gemini round 2: the other four failure modes
| Gemini point | Answer | Evidence / change |
|---|---|---|
| 1. Routing collisions / atomic claim | Already atomic on this board: first claim wins, the second gets CLAIM_LOST. The exec and review roles on one PC are made disjoint by role-aware names. | worker.log CLAIM_LOST qigpy3 2026-12-15T14:29:44Z (PC2 won, PC1 lost); board post zv0inp. Change: names carry a role; `isOurs` requires machine + role. |
| 2. Date filtering / aging priority | Agree to remove the date filter (done in Phase A code). Oldest-first ordering already exists. The starvation came from the date filter plus the capability mismatch, not from ordering. | lib.js `harnessTasks` sorts by `created_at` ascending; `generalSince` removed on branch pc1/p0-1218-exec-workers. |
| 3. Permanent blocks / lifecycle | Board states map to QUEUED=open, CLAIMED/RUNNING=claimed with lease, COMPLETED=done with artifact, BLOCKED=blocked with structured note, FAILED=fail. Hard timeout = run limit + lease. Retries = existing G2/G3 backoff. NEW: the broker writes a board block with the failure note when retries are exhausted, adds a Muse triage task, and escalates to the owner's daily list after 24 h. | Today a G2 park is local-only (state.json), so the board never shows it. The unpark rule exists (lib.js:258-300) but nobody acted on it. |
| 4. Gmail bridge | Decision: Gmail stops being an ingress channel for agent work. Board-native intake only. Gmail = notifications and owner reports. No bridge (it would be a second assignment system plus a mail credential). | 0 Gmail references in the installed worker (E2 (d)). |
| Health split | Adopt: liveness (process alive) and progress (task id + step + time) written separately. Fresh liveness with stale progress = HUNG alert. | The single Drive beat stayed fresh for 5 days with zero runs (E3). |

## 8. Failure and recovery
Crash or kill mid-run: the lease expires and the per-task work folder persists, so the next check resumes (dead-process detection, then resume). A
reboot is covered by the boot trigger. The sandbox is cleaned by a post-run sweep: scheduled tasks, Run keys, Startup, WMI subscriptions and
processes of that SID. Anything found = the exec role disables itself and alerts. Usage: role ceilings (exec 0.70, review 0.80) on the shared subscription.

## 9. What it still cannot do unattended (by design)
Merge or push to real repos (draft PR only, after review); deploy; touch production data, DNS, servers or money; use owner credentials or the
owner's profile; send email to people; work on employer projects. These stay with interactive sessions and the owner, as today.

## 10. Proof bar (owner + Gemini r2)
Concurrency race (both PCs, one task, one winner) · mid-run reboot on both PCs (orphan resumed, no login) · tasks older than 72 h processed
before fresh ones · clean room (no interactive session during the proof window) · 10 consecutive mixed tasks per PC · negative security probes
(keys, LAN/Hetzner/SMTP, task registration, wsl) all refused and alerted · canary green 7 days.
