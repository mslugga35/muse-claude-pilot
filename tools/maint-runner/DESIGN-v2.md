# Maintenance runner v2: approval, retry and recovery redesign

Risk tier: **HIGH** (privileged automation, approvals). Supersedes the approval/retry layer of v1 (PR #49 @ 39e898f,
`spec/PROTOCOL.md` v1). Board design: `files/engineering-notes/maintenance-runner-v6.md` (v6 + v2 addendum). Owner
direction (post tvvqw7): routine maintenance is signed ONCE and then runs without the owner; phone signatures only for NEW
privileged operations.

## 1. What changed and why (one paragraph)
v1 trusted board labels and a verdict folder for "independent" approval, a board tap for the owner, and treated every
endpoint refusal as final. All three were identity or availability assumptions an agent could break or a reboot could
trigger. v2 makes **every approval a signature by a pinned key**, makes **every non-final failure typed and retried**, and
makes **recovery depend only on admin-only local records**. The JEA endpoint, WinRM and the broker account are gone: the
privileged side is one SYSTEM scheduled task (v6 E2, "the v5 updater renamed Runner") that reads only local files.

## 2. Threat model
| Actor | Can | Must not be able to |
|---|---|---|
| Any agent (runs as the owner's Windows account, unelevated; shares the owner's GitHub + board identity) | write request files into `inbox\`, read `outbox\`, sign with the ONE reviewer key on its own machine | approve its own request; supply two approvals; forge the owner; change what an approved request runs; read job secrets; make a failed job look succeeded |
| A job (owner-signed script) running as `museops-job-<pc>` | read its own run's `steps\`, write its own run's `work\`, read the secrets its statement names | kill or impersonate the host (SYSTEM); read other runs' folders, the trust store, the SYSTEM secret store or employer folders; change its own verify/rollback bytes |
| Network / board / GitHub | be down, slow, or serve wrong bytes | make an approved job disappear (it waits and retries); make wrong bytes run (hash-pinned) |
| Reboot / crash / power loss | kill the host or a step at any point | lose a started job; run a job twice blindly; block rollback |

Out of scope: a compromised elevated Administrator or SYSTEM (they own the machine), a stolen owner phone key (revoke by
re-pinning, section 8), and the worker's `[RUN]` tier (PC1 builds it in the worker, v6 E1).

## 3. Trust roots (all pinned at setup, all admin-only)
`%ProgramData%\MuseOps\Runner\trust\` and the app folder are owned by Administrators, writable only by Administrators and
SYSTEM. Agents run unelevated (UAC split token: the Administrators SID is deny-only), so they can read but never write them.
The host **refuses to start** when any of these files is owned by, or writable by, any other SID (`trust.js aclProblems`).

| Root | File | Holds |
|---|---|---|
| Owner key | `trust\allowed_signers` line `museops-owner namespaces="museops-job,museops-release,museops-credential" ssh-ed25519 ...` | the owner's PHONE key (Termux/a-Shell `ssh-keygen -Y sign`). Setup refuses to install without it. |
| Reviewer keys | same file, `reviewer-<name> namespaces="museops-review,museops-author" ssh-ed25519 ...` | one key per independent reviewer: `reviewer-pc1` (private key only on PC1), `reviewer-pc2` (only on PC2), later e.g. `reviewer-codex` (only inside a signer the agents cannot drive). One key = one principal: a key listed twice, or the owner key listed as a reviewer, is refused at load. |
| Statement verifier | `app\...\verify-statement.ps1` | PC1's verifier (c21bfcd6 @58f0312), reused: `ssh-keygen -Y verify`, namespace, seq/replay, expiry, max_runs, PC scope, path/hash rules. |
| Policy | `trust\policy.json` | machine, `reviewers_required` (floor 1, code-enforced), allowed repos, declared secrets, retry budget, employer roots. |
| Run records | `secure\` | journal, verified statements, pristine script bytes, grant counters. SYSTEM/Administrators only. |

Namespaces keep the roles apart even if a key were mis-listed: an owner signature is `museops-job`, a review is
`museops-review`, authorship is `museops-author`; `ssh-keygen -Y verify -I <principal> -n <namespace>` must match both.

## 4. Approval classes
Every runner job is an owner-signed `job` statement (PC1's schema plus `run_as` and `secrets`, section 4.1). The request
that asks the runner to run it carries the statement bytes, the owner signature, the author's signature and the reviews.

| Class | When | Required, all over the EXACT statement bytes | Owner effort |
|---|---|---|---|
| **standing** | `max_runs` > 1 (rotate logs, restart worker task, clear stale locks, refresh repos, self-check) | owner signature (once) + author signature + `reviewers_required` review signatures by distinct reviewer principals, none = author | one phone signature per script version; then any number of runs until `expires` / `max_runs` |
| **one-shot privileged** | `max_runs` = 1, or `run_as: "system"` for a NEW operation | the same | one phone signature |
| (removed) agent-only routine | v1 let two agent labels approve a script with no owner | - | routine work without an owner signature belongs to the worker's `[RUN]` tier (v6 E1), never to this runner |
| (removed) owner tap | v1 accepted `done_via = crosswalk.to/me` | - | a board tap is not an identity proof; signatures only (finding 2) |

Rules, enforced in `approvals.js` (floors in code; a weaker policy cannot lower them):
1. The author is a **verified** signer: `author.principal` must verify in namespace `museops-author`. No signature, no author.
2. Every review must verify in `museops-review`; principals must be `reviewer-*`, distinct from each other and from the author.
3. At least `max(1, policy.reviewers_required)` valid reviews, plus the owner signature. So every job has at least two
   independent pinned principals (owner + a reviewer that is not the author), and no single agent key can supply two.
4. A request is immutable: missing reviews do not "wait"; a new request with the reviews is submitted (TERMINAL
   `INSUFFICIENT_APPROVALS`).

### 4.1 Statement extension (`job` kind)
PC1's fields plus two, both required so the owner sees them when signing:
- `run_as`: `"job"` (standard user `museops-job-<pc>`, the default for standing maintenance) or `"system"` (SYSTEM; only for
  operations that need it).
- `secrets`: list of secret NAMES (values never in statements). Each must be declared in the policy; `MAINT_*` reserved.

## 5. Request lifecycle and retry state machine
A request (`inbox\<request_id>.json`, schema `museops.request/2`) is ingested once into `secure\requests\` (admin-only)
and the inbox copy is deleted. Same `request_id` + same bytes = the same request (duplicate is a no-op); same id + other
bytes = `REQUEST_ID_CONFLICT`, the original is untouched.

```
received ──verify──► refused (TERMINAL code)
    │         └────► waiting (RETRYABLE code, next_at, retries) ──(next_at reached)──► received
    ▼ (no active run; one job at a time per PC)
 preparing (fetch scripts by commit, hash, scan) ──RETRYABLE──► waiting
    │                                         └──TERMINAL──► refused
    ▼
 preflight ──exit≠0──► failed (nothing changed)
    ▼ exit 0           (job_runs += 1 here: a run is counted when its entry starts)
 entry ──exit≠0 / timeout──► rollback
    ▼ exit 0
 verify ──exit≠0 / timeout──► rollback
    ▼ exit 0
 succeeded
 rollback ──exit 0──► rolled-back            (or, after an INTERRUPT, back to waiting for a fresh run if attempts remain)
          └─exit≠0 / no rollback script──► rollback-failed = FAILED_DISABLED (job id disabled until a newer seq is signed)
 waiting ──retries > max_retries──► gave-up (TERMINAL)      waiting ──statement expired──► expired (TERMINAL)
```

Typed results (`outcomes.js`):
- **TERMINAL**: `BAD_REQUEST`, `BAD_SIGNATURE` / any statement refusal from verify-statement.ps1 except not-yet-valid,
  `EXPIRED`, `REPLAYED_SEQ`, `MAX_RUNS_REACHED`, `NOT_FOR_THIS_PC`, `INSUFFICIENT_APPROVALS`, `AUTHOR_NOT_VERIFIED`,
  `REPO_NOT_ALLOWED`, `SECRET_NOT_DECLARED`, `EMPLOYER_ISOLATED`, `TAMPERED_SCRIPT`, `BAD_SCRIPT_TEXT`, `JOB_DISABLED`,
  `REQUEST_ID_CONFLICT`, `GAVE_UP`.
- **RETRYABLE**: `NOT_YET_VALID` (waits until `not_before`, no budget used), `BUSY` (another run is active: stays queued,
  no budget used), `SOURCE_UNAVAILABLE` (GitHub/board/network, HTTP 429/5xx/404-before-propagation), `SECRET_STORE_UNAVAILABLE`,
  `VERIFIER_UNAVAILABLE` (ssh-keygen/PowerShell missing or timed out), `HOST_ERROR`.
- Backoff: `min(base * 2^(n-1), max)`, defaults 60 s / 1 h, `max_retries` 8; `next_at` and `retries` live in the request
  record, so a reboot resumes the schedule instead of restarting it.

## 6. Execution, evidence and recovery
- **Host** = `host.js --cycle` in the SYSTEM task `MuseOps-Runner-<PC>` (at startup + every 5 min, one instance). One
  cycle: take the lock, **reconcile** the active run, advance it, then start the next queued request; it keeps polling
  until its budget (4 min) ends and leaves everything persisted. A long script simply spans cycles.
- **Steps** run through an executor. Production: one one-shot scheduled task per step (`steptask.ps1`), principal SYSTEM
  or the job account (S4U, no password), the task's principal checked by **exact SID** before start. The step's result is
  Task Scheduler's own `LastTaskResult` for that launch: written by the Task Scheduler service, not by the job.
- **Separation**: host = SYSTEM, job = `museops-job-<pc>`: a job cannot open, kill or impersonate the host. A job that
  kills its own step process only makes that step fail. Success = entry exit 0 **and** a fresh `verify` launch exits 0,
  after the host has ended every leftover process of the job account (so nothing from the entry step can tamper with
  verify). Job-written files (`work\`) are never read as evidence.
- **Per-run folders**: `runs\<run_id>\steps` (admin write, job read; the host re-checks each step file's sha256 against the
  pristine bytes in `secure\` before every launch and restores it if changed), `runs\<run_id>\work` (job modify, this run
  only). At run end the job ACE is removed, so later runs cannot read earlier runs. `runs\` itself grants the job nothing.
- **Secrets**: only the names in the signed statement, from the SYSTEM-only DPAPI store, into `runs\<id>\secret\<step>.json`
  readable by the step's principal only; the shim reads and deletes it; the host deletes it again after the step.
- **Reconcile before deciding** (finding 3): for the active run the host asks the executor about the recorded launch:
  `running` (keep waiting, or kill at the deadline), `exited <code>` (apply the transition; the step is NOT re-run),
  `lost` (reboot/crash killed it) → INTERRUPTED: preflight lost = nothing changed, re-queue; entry/verify lost = rollback
  first, then a fresh run only if attempts remain (`max_attempts`, default 2), never a blind re-run; rollback lost = run the
  rollback again (bounded), then FAILED_DISABLED.
- **Recovery is authorized by the original record** (finding M1): rollback and resume use the verified statement, the
  pristine script bytes and the counters stored in `secure\` when the run started. They never read the board, never
  re-check approval age or statement expiry, never re-fetch from GitHub. A new run (retry after a verified rollback) is
  re-verified like any start.
- **Timeouts**: `timeout_min` from the statement bounds the whole run (wall-clock deadline persisted at start); on expiry
  the step's process tree is killed and the rollback runs.

## 7. Invariants that are tested
| Lifecycle (owner tvvqw7 / v6 D) | Test (file: title starts with) |
|---|---|
| concurrent jobs: one active run per PC, others queue; two cycles never overlap | host: "one job at a time per PC ... a live lock skips the cycle" |
| long script spans several cycles | host: "long script spans cycles" |
| timeout kills the process tree, then rollback | host: "timeout" |
| reboot mid-job: rollback first, then a fresh verified run; never a blind re-run | host: "reboot mid-entry" |
| host crash after a step finished: the recorded exit is used, the step is not re-run | host: "host crash after a step finished" |
| duplicate requests / request id conflict | host: "duplicate request = one run" |
| standing job signed once, max_runs | host: "standing job" |
| expired / not-yet-valid / other PC / tampered statement / replayed seq | verify-statement (PC1) + approvals: "statement rules", "H2: the owner is a signature"; host: "not yet valid", "auto recovery" (older seq of a disabled job) |
| tampered script (commit bytes) and tampered staged step file | host: "tampered script", "a staged step file changed by the job" |
| credential isolation | host: "credential isolation"; trust: "M2: per-run ACL plan"; host: "M2: per-run ACLs" |
| automatic recovery: verify fails -> rollback; rollback fails -> FAILED_DISABLED | host: "auto recovery" |
| retryable vs terminal, persisted backoff across host restarts | outcomes (all); host: "H3: GitHub/board down" |
| persistent Bypass Permissions untouched | bypass (both) |

## 8. Owner steps (the only physical ones)
1. On the phone: `ssh-keygen -t ed25519 -a 200 -C museops-owner -f museops-owner` (Termux or a-Shell). Send the `.pub` line.
2. Each PC's agent creates its reviewer key with no passphrase in its own profile (`ssh-keygen -t ed25519 -C reviewer-pc2`)
   and posts the `.pub` line. (Custody: a PC's reviewer key never leaves that PC.)
3. Admin PowerShell once per PC: `setup-runner.ps1 -Machine PC2 -OwnerPublicKey "<line>" -ReviewerKeys @{ 'reviewer-pc1'='<line>'; 'reviewer-pc2'='<line>' }`.
   It creates `museops-job-<pc>` (standard user), the folders and ACLs (including explicit DENY of the job account on
   employer folders), pins the keys, registers the SYSTEM task, and verifies. It never touches `~\.claude`.
4. Sign the standing catalog once (one signature per statement): `ssh-keygen -Y sign -f museops-owner -n museops-job <file>`.
Revoking a key = re-run setup with `-RepinKeys` (admin). Rotating the owner key needs the owner at the PC by design.

## 9. Finding -> fix -> test
| PC1 finding (hz2hbf) | Fix (file) | Test (file: title starts with) |
|---|---|---|
| H1 one agent supplies both approvals (regex labels; writable verdicts) | `approvals.js`: signatures by pinned principals only; author verified; distinct reviewers, none = author; owner required; floor in code. Board labels and the verdict folder removed. `trust.js`: allowed_signers rules (one key = one principal, namespaces per role); `production.js`: the host refuses to run if a trust file is owned by or writable by a non-admin SID | approvals: "H1: ..." (4 tests); trust: "H1: allowed_signers", "H1: trust-file ACL rule", "H1: the real ACL of a file an agent created", "H1: the production host refuses" |
| H2 owner approval by tap | owner = `ssh-keygen -Y verify` by the pinned owner key through PC1's verify-statement.ps1; tap removed; `setup-runner.ps1` refuses without `-OwnerPublicKey` | approvals: "H2: the owner is a signature"; setup: "H2: setup refuses to install without the owner's public key" |
| H3 temporary refusals were terminal | `outcomes.js` typed TERMINAL/RETRYABLE; `journal.js` persists `retries/next_at`; `host.js` reconciles the active run (executor evidence) before deciding anything new | outcomes (4); host: "H3: GitHub/board down", "reboot mid-entry", "host crash after a step finished" |
| M1 recovery blocked by board / 14-day age | rollback/resume run from `secure\` records and pristine bytes only | host: "M1: rollback after a reboot needs no board, no GitHub and no fresh approval" |
| M2 job and host share an account; job reaches older runs | host = SYSTEM task, job = `museops-job-<pc>`; evidence = Task Scheduler record + a fresh verify launch after killing leftovers; per-run ACLs, revoked at the end; staged step files re-checked against pristine bytes | host: "M2: job-written files are not evidence", "M2: per-run ACLs", "a staged step file changed"; trust: "M2: per-run ACL plan" |
| M3 Enable-PSRemoting -SkipNetworkProfileCheck | WinRM/JEA removed entirely: no remoting endpoint exists | setup: "M3: setup opens no remoting endpoint" |
| M4 Register-ApprovedTask user match | named operation removed; the one place a task principal is set (`steptask.ps1`) checks the exact SID and removes a mismatching task | trust: "M4: a task principal matches only by exact SID" |
| M5 employer isolation by keyword only | setup applies (and verifies) an inherited DENY for the job account on the owner's SharePoint folder, every profile folder the worker's guard flags, and `-EmployerRoots`; `trust.js employerDenyProblems` | trust: "M5: employer folders need an inherited DENY"; setup: "setup -TestMode: ... plans employer DENY ACEs" |
| M6 stale `ops/jobs/pc2-worker-install-04bb365.json` | deleted | - |
| Preserve: Bypass Permissions | the runner never references the Claude configuration | bypass: "no runner file refers ...", "a full job lifecycle leaves ... byte-identical" |

## 10. Notes for reviewers
- PC1's verifier counts `max_seq` per kind. The host passes it **per job id** (`journal.verifierState`): an older version of
  the same job never runs after a newer one, but a catalog signed in one batch can be used in any order. Runs are counted per
  `id@seq`, so a newly signed version starts at zero.
- A run is counted when its entry starts (also for a fresh run after an interrupt).
- The production executor (`steptask.ps1`) cannot be exercised without registering tasks; tests use a process executor and a
  fake Task Scheduler with the same interface. The first live run is setup step 8.

## 11. Codex review round 1 (on 9d21a8a): REQUEST CHANGES, 22 objections -> dispositions
Fixed in the round-1 commit (tests in brackets):
- C1 result recorded before cleanup: `recordEnded` persists `run.ended` first; `transition` resumes from it [host "C1/C3"].
- C2 Task Scheduler inspection: not-found vs unavailable distinguished; Queued = running; a recorded exit survives a reboot;
  only a termination (0x41306) after a reboot is "lost"; unavailable never becomes an outcome (`steptask.ps1`).
- C3 containment confirmed: `kill`/`cleanup` return `{ok}`, steptask re-snapshots the job account's processes (3 passes); the
  host advances only on ok [host "C1/C3"]. Job Objects are not used (see "not changed").
- C4 run created as `preparing`; `prepare()` (counters, request, folders, ACLs) is idempotent and re-run after a crash.
- C5 run count = idempotent reservation keyed by the entry launch name, taken after the launch intent is persisted.
- C6 request record is the commit point (bytes overwritten on re-ingest); ingest errors cannot stop reconciliation [host "C6/C22"].
- C7 already fixed in 5dfd01f (single handle, no links, settle time) [host "inbox"].
- C8 work/ and secret/: the job may change children but never delete or relink the folder; a log that cannot be opened no
  longer stops a step; links left in work/ are removed, never followed, at the seal [trust "M2: per-run ACL plan", host "C8"].
- C9 the shim redacts every secret value of the step (stream-safe) and caps output; logs are kept in secure\ [host "credential isolation"].
- C10 a missing launch prerequisite (secret store, Task Scheduler) defers the launch with backoff; a rollback is never given up
  or counted as failed for it [host "C10"].
- C11 seal = copy logs, delete work/ and secret/ (so nothing job-owned remains), remove job ACEs without /T; a failed seal is
  retried and blocks new runs [host "C11"].
- C12 setup checks node.exe: under Program Files\, no reparse point on its path, admin-owned, not writable by others;
  `production.js` ACL-checks node and every interpreter and its folder.
- C14 setup verifies the DENY on each employer root and every first-level child (adds an explicit DENY where inheritance is
  protected). An installed-account read test remains an acceptance step on the real machine.
- C15 validity window re-checked at the commitment point. C16 verifier timeout -> `TimeoutException` -> VERIFIER_UNAVAILABLE
  (one-line change to PC1's file). C17 the run deadline is checked before every forward launch [host "C17"]. C18 interrupt
  retries use the persisted backoff. C19 interpreters must be pinned absolute paths [host "C19/C20"]; loader variables can
  never be secret names; setup pre-creates admin-owned `node_modules` guards above the data root. C21 lowercase job ids
  enforced case-sensitively. C22 records are fsync'd before rename; a present-but-corrupt record stops the host [host "C6/C22"].
Not changed (evidence-based, for round 2):
- C13 (author portable / reviews not bound to author): every accepted request still carries two different pinned principals'
  signatures over the same bytes plus the owner's. An agent holding one key cannot produce the second signature; "moving" a
  genuine author signature from another envelope only reuses another principal's real endorsement of the same bytes.
- C20 (SYSTEM jobs could edit the Claude configuration): P2 is about the runner. A job is owner-signed code; additionally the
  host now refuses any step script that names that configuration (`PROTECTED_CONFIG`).
- C3 part 2 (same-account shim exit code): success is never taken from the entry alone; it needs a fresh verify launch after
  confirmed containment. A per-launch Job Object supervisor is a further hardening, not done here.
