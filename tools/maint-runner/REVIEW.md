# REVIEW.md for PC1: maintenance runner (feat/maintenance-runner)

**Risk tier: HIGH** (privileged execution, credentials, a new security boundary). Matt approves the specific commit. Do not
merge on agent approvals alone. Nothing here registers a task, creates a user, registers a JEA endpoint or stores a real key:
that happens only when the owner runs `setup-maint.ps1` as admin.

## What to review, in this order
1. `gate.js` + `canon.js` + `manifest.js`: the only decision point. Fail closed? Every pointer verified at its source? Author
   excluded? Owner required for every non-routine class? Effective class can only go up?
2. `jea/MuseOpsMaint/MuseOpsMaint.psm1` + `RoleCapabilities/MuseOpsMaint.psrc`: each visible function takes only a validated
   hash, stages the bundle once, re-runs the gate with the endpoint's own key, validates params, then
   preflight/run/verify/rollback. No Invoke-Expression, no Start-Process, no caller text in a program path.
3. `broker.js` + `runner.js` + `journal.js`: child env (no broker keys), redaction, kill-tree, heartbeat, crash recovery,
   idempotency (a terminal hash never runs again).
4. `setup-maint.ps1`: ACLs (state broker-M; jobs/verdicts owner-M; secure admin-only; policy admin-W), JEA session
   (RestrictedRemoteServer, NoLanguage, virtual account, transcripts, role = broker user only), task principal, rollback.
5. `linux/`: sudoers allows one root-owned file; `maint-op` mirrors the JEA contract.
6. `ops/jobs/pc2-worker-install-04bb365.json` (hash `babb942018e53125388409c2f612129781e34bdb63f8f2b911c0d17f8b2f480e`).

## Known limits and open risks (please challenge these)
- **R1 Owner tap authenticity rests on Crosswalk's stamp.** The gate accepts a tap only when the owner task is closed with
  `done_via = "crosswalk.to/me"` and the exact option text. Agents on the owner's account choose their own `agent` label;
  whether Crosswalk refuses an agent calling itself `crosswalk.to/me` is NOT verified (verifying needs a board write, out
  of scope here). If it does not, any agent could forge a tap. Mitigation built in: policy `owner.proof = "signature"` or
  `"both"` requires an ed25519 owner signature with a key pinned at setup (`-OwnerPublicKeyFile`). Recommendation: verify
  the stamp on a scratch board before relying on taps for the `updater` class, or set `both` for it.
- **R2 Agent approvals are label-based**, like the rest of the board (design v5 M#1): all agents act as one account. The
  owner's standing rule R2 accepts two independent agent approvals for routine work; privileged work also needs the owner.
- **R3 Codex verdict files** are produced by an agent session on the owner's account (`codex-review.sh`), so a session
  could write a fake one. Same trust as today's council reviews; noted, not solved.
- **R4 The first real manifest will be refused (by design) until the installer changes.** `install-safe.ps1` at 04bb365
  prompts for 3 keys (preflight.ps1, worker-identity.ps1 `Read-Host`). `Install-WorkerRelease` checks the installer's param
  block for `-KeysFromEnv` and refuses before any change if it is missing (tested). Follow-up: add `-KeysFromEnv` to
  install-safe/preflight/worker-identity reading `MUSEOPS_CROSSWALK_KEY`, `MUSEOPS_CLAUDE_TOKEN`, `MUSEOPS_GITHUB_TOKEN`.
- **R5 JEA on Windows 11 Home** is not proven on this machine (no admin registration in tests). Setup's verify step fails
  closed (and rolls back) if the endpoint does not expose exactly the named functions. Enabling WinRM opens a listener
  (5985); the endpoint's role covers only `museops-maint-<pc>`; the Public-profile firewall blocks it by default.
- **R6 bash jobs on Windows** go through `wsl.exe`; WSL distros are per user and the broker user has none. Set
  `policy.interpreters.bash` to Git Bash, or install a distro for that user. Python: pin `policy.interpreters.python`.
- **R7 Repo scripts are fetched anonymously** (`raw.githubusercontent.com` at an exact commit, sha256-pinned): public repos only.
- **R8 Read-only key scope** for `files list/get` on the board is assumed, not verified. The local jobs folder works regardless.
- **R9 `privilege: worker` is reserved** and refused. Worker-level work stays with the worker.
- **R10 Owner option = 128-bit hash prefix** (40-char option limit); the task details must carry the full hash.
- **R11 (fixed in round 1)** Script jobs no longer share the broker's identity: on Windows they run as `museops-job-<pc>`
  (S4U one-shot task started by the JEA function `Start-ApprovedJob`), with only their own secrets (admin-only job store).
  The Linux reference still runs them as the broker user (`script_executor: local`).
- **R12 A privileged operation interrupted by a broker crash** is marked failed by the broker. The endpoint keeps a claim
  file: the same hash is then refused ("interrupted; owner checks the journal") instead of being re-run blind.
- **R13 Install-WorkerRelease runs the release's own installer as administrator.** That is what an updater is: the owner
  approves the exact commit and every file hash (updater class = 2 agents + owner). The endpoint fixes the repo, the
  installer path, the file set (tools/pc2-worker, tools/wake-poller only) and the lists, but not what the approved installer does.

## Codex round 1 (6011dbb): REQUEST CHANGES, 18 findings. Disposition
| id | sev | disposition |
|---|---|---|
| R1-01, R1-02 | High | Accepted as residual (R1, R2): label/stamp provenance is Crosswalk's; `owner.proof` signature/both mode exists. Owner decision. |
| R1-03 | Critical | FIXED: separate job identity via `Start-ApprovedJob`/`Stop-ApprovedJob`; the broker never runs job code on Windows. |
| R1-04 | High | FIXED: steps staged admin-only, read-only to the job user; recovery refuses a stored copy whose hash changed. |
| R1-05 | Critical | Accepted by design (R13), owner-approved updater class. |
| R1-06 | High | FIXED: allowed_repos + forbiddenPath for operation repos/paths; Register-ApprovedTask scripts employer-scanned. Runtime filesystem isolation = the job identity's own rights (cannot read the owner's profile). |
| R1-07 | High | FIXED: bundle read once through one handle (Windows) / O_NOFOLLOW fd (Linux); fresh staging folder per call; endpoint lock. |
| R1-08 | High | FIXED in part: Stop-ApprovedJob ends every process of the job identity (containment), installer drains both pipes and kills its tree on timeout, broker backstop deadline. Per-step timeouts remain per step. |
| R1-09 | High | FIXED: async children (no blocked event loop), lock beats during collection/recovery, 10 min stale window, board connected lazily after local recovery. |
| R1-10 | High | FIXED: stored result per hash (no replay, bound to the operation), claim file for interrupted runs, replaced task definition restored from its export. |
| R1-11 | High | FIXED in part: reasons redacted before status/audit/report; secrets shorter than 8 chars refused; installer log redacted, only fixed RESULT words reported. |
| R1-12, R1-13 | High | FIXED: pre-existing folders/module/users refused; root + secure ACL set before anything is written; WinRM start type recorded first and restored with a check. |
| R1-14 | High | FIXED: sudoers staged in a root-private mktemp dir, visudo-checked, owner/mode verified after install. |
| R1-15 | High | FIXED: rollback verifies the real active/inactive state; unit allows writes to secure/ (root-only by permission). |
| R1-16 | Medium | FIXED: strict JSON (duplicate keys, invalid UTF-8), own-property lookups, typed fields, policy floors (2 agents, owner off routine) in code. |
| R1-17 | High | REJECTED (false positive): `04bb365f8c14e88ada7c57f620e55af4abf78bd7` is 40 hex characters; spec.test.js asserts the manifest validates. |
| R1-18 | Medium | FIXED: A1 needs zero interactive sessions and the job identity; A4 needs a specific tamper verdict and a positive denial; A6 counts only cycles after Prepare; A7 needs rollback evidence; release stub removed. |

## Codex round 2 (12fc5e6, diff-only): REQUEST CHANGES, 10 findings. Disposition
| id | sev | disposition |
|---|---|---|
| R2-01 | High | FIXED: the Windows adapter allows `Start-ApprovedJob`/`Stop-ApprovedJob` (separate list, not manifest operations, not on Linux); `jeaCommand` tested. |
| R2-02 | High | FIXED: the job-writable status is only a liveness hint. The result is the host's exit code as recorded by Task Scheduler, read by `Stop-ApprovedJob`; replay and recovery come from the endpoint's admin-only record (`state\jobruns`), and recover/attempt reach the host through the admin-written spec. Residual: a job could attach to its own host process (same user) and change its exit code. |
| R2-03 | High | FIXED: the secrets file is created empty, gets its final ACL (job identity only), then the content is written; removed on any failure. |
| R2-04 | High | FIXED: Stop takes the endpoint lock, refuses a run that is not the active task's, matches `DOMAIN\user`, does not suppress task errors, and verifies the task, the job processes and the secrets file are gone. |
| R2-05 | High | FIXED: retry only after a verified `rolled-back`. |
| R2-06 | High | FIXED: a stopped-before-finished run is `queued` (not terminal); the next cycle starts it in recovery mode (rollback first), bounded by the endpoint's start limit. |
| R2-07 | High | FIXED: the busy path has no side effects; only the invocation that took a claim (under the lock) clears it. |
| R2-08 | High | FIXED: scripts must be strict UTF-8 (no UTF-16 BOM, no NUL), so the scanner and the interpreter see the same text. |
| R2-09 | Medium | FIXED: full RESULT line matched; only fixed labels are reported. |
| R2-10 | Medium | FIXED: per-call staging removed in `finally` for every function. |

## Codex round 3 (50be718, diff-only, last round under the 3-round cap): REQUEST CHANGES, 5 findings. Disposition
| id | sev | disposition |
|---|---|---|
| R3-01 | High | FIXED: Stop waits up to 60 s for a host that already wrote its result to exit before it classifies the run. |
| R3-02 | High | FIXED: the outcome Task Scheduler recorded is persisted in the endpoint record BEFORE the task is stopped/unregistered; Start reconciles any finished task nobody stopped before it decides. |
| R3-03 | High | FIXED: the host beats during the recovery rollback; the broker deadline counts the rollback twice. |
| R3-04 | High | FIXED: containment matches the job account's SID (GetOwnerSid), not a user name. |
| R3-05 | High | FIXED: a host failure exits 20 (not a job verdict); the endpoint keeps that run pending recovery. |
| concern | - | Host and job children share the job principal, so the exit code is a strong signal but not an independent trust boundary (R2-02 residual). A per-run supervisor principal would close it. |
| concern | - | Production ACLs, Task Scheduler and process cleanup are exercised only by the owner's acceptance run (tests use fakes). The forged-status test now writes the forged file through the Start adapter. |

**The round-3 fixes (after 50be718) have had no independent review: the 3-round cap is reached.** They need PC1 and the
Security Engineer before the owner approves the commit.

## Evidence
Tests: `node --test tools/maint-runner/test/*.test.js` (Windows: 70 maint-runner tests, all run, plus the 2 repo-wide ps1 parse tests; WSL as root: 45 pass, 25 skip (PowerShell and
root-refused maint-op); WSL as a normal user: linux.test.js 5 pass). Whole repo `npm test` locally: the 5 pre-existing temp-ACL
failures in isolation-remediate.test.js / review-findings.test.js (same on main 6d9a68a; they pass in CI).
