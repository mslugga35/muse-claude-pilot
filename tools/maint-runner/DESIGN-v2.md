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

## 4. Approval classes (owner 2026-12-12; simplified in round 4)
The class is decided by the runner (`policy.js`), mechanically, from the owner-signed STANDING POLICY. It is never taken
from the request. There is no path list and no script-text scanning: a ROUTINE job can do exactly what the owner pinned.

| Class | What it is | Who signs (all over the exact statement bytes) | Runs as |
|---|---|---|---|
| **ROUTINE** | EXACTLY an operation named in the standing policy: each step's bytes equal the sha256 the policy pins **for that step** (`preflight`/`entry`/`verify`/`rollback`, each its own hash, `null` = the step must be absent; a hash moved to another step is refused); the **interpreter is the operation's** (`node`/`powershell`/`python`/`bash`) and each step is staged under ONE fixed name per interpreter (`<phase>.cjs` / `.ps1` / `.py` / `.sh`), so the request never chooses the extension or the loader; `args` are EXACTLY the literal strings the policy pins, byte for byte (no patterns); always the job account; no secrets; repo, timeout, `max_runs` and validity inside the policy | author key + `reviewers_required` review keys, each a **different identity on a different host** (identities and hosts are policy data; any number); NO owner signature | the operation's `run_as` |
| **PRIVILEGED** | everything else: any ad-hoc job, **anything as SYSTEM**, credentials/secrets, Claude configuration, identity/ACL/task changes, any change to the standing policy or allowed_signers | owner phone signature (verify-statement.ps1) + author + reviewer | job account or SYSTEM |
| **PRIVILEGED standing statement** (pre-authorized admin maintenance) | one owner-signed job statement used again and again: it pins each step's bytes (`files` sha256 per step), the exact `args`, `run_as`, an expiry and a run limit (section 4.3); every run is still verified against it and still needs author + independent reviewer | owner signs ONCE; author + reviewer per run | as signed (usually SYSTEM) |

ROUTINE never runs as SYSTEM (round 4, PC1 + owner): SYSTEM cannot be safely enforced from a hash list alone, so admin
maintenance is owner-signed, but signed once per operation, not once per run.

Standing policy (`museops-policy` namespace, owner-signed once, admin-only `trust\standing-policy.json` + `.sig`): hosts
(`pcs`), identities (`reviewers`: key principal -> `{identity, host}`), `reviewers_required`, repos, `max_runs`,
`max_validity_days`, and `operations`: `{ interpreter, steps: {preflight|null, entry, verify, rollback|null},
args: [literal strings], max_timeout_min }`. There are no name lists: what keeps ROUTINE away from the protected
configuration is the OS boundary (4.5). A policy window or job window that does not parse is refused (no NaN comparisons).

Rules in code: author verified (`museops-author`); reviews verified (`museops-review`), distinct keys, never the author, and
for ROUTINE a different identity AND a different host than the author, each identity counted once; floor of one review.
No PC1/PC2 allowlist anywhere: a host is a name (`[A-Za-z0-9][A-Za-z0-9-]{1,31}`) in the policy. Without a valid
standing policy every job is PRIVILEGED.

### 4.1 Key protection (threat: a compromised agent on host A must not sign as B)
Each identity's private key lives only in that identity's own account on its own host, is owned by that account and is
readable by NOBODY else: not Administrators, not another agent account, not SYSTEM (`node trust.js --check-key`). Setup
makes this mandatory and proves it by CHALLENGE: for every `-SigningKeys` entry (`path=account`) setup signs a fresh random
nonce with the private key (namespace `museops-keyproof`, stdin from a file so no prompt can hang it) and verifies the
signature against the pinned public key of the principal its `<path>.pub` names; a swapped `.pub` fails. Every
standing-policy reviewer whose host is this machine must be proven; anything else stops the install. Setup runs as the
account that owns the keys. **SYSTEM** may never read an identity key, with no exception: the runner signs nothing, so it
needs no key (if it ever does, that key is its own, SYSTEM-owned). An agent on A holds at most
A's key, so it can author OR review, never both. The owner key never leaves the phone.

### 4.3 Owner-configurable expiry and run limit (owner 12-12)
Every job statement carries `max_runs` and `period_days`, chosen by the owner when he signs:
- `period_days: 0`, `max_runs: N`: N runs in total within the validity window.
- `period_days: P`, `max_runs: N`: N runs in every rolling P-day window (e.g. 4 per 30 days); the count resets as the
  window moves, so recurring maintenance needs no new approval.
- `max_runs: 0`: unlimited runs within the expiry (if this runner allows it).
- Expiry: `expires - not_before` up to the runner's `statement_limits.max_validity_days`.

Defaults and hard maximums (runner `policy.json` `statement_limits`, admin-only): `max_validity_days` default 366 (1 year),
hard maximum 732; `allow_unlimited_runs` default true; `period_days` 0-366; `max_runs` 0-100000. Runs are charged once
per run id with a timestamp (`grants.json` `runs: [{id, at}]`); the verifier gets the count inside the current window.
ROUTINE statements additionally stay inside the standing policy's own `max_runs` and `max_validity_days`.

### 4.5 The ROUTINE boundary is the OS (N2; accepted by PC1; B3/B4)
A ROUTINE job runs ONLY as the job account. Pinned bytes and exact arguments say WHAT runs; the OS says what it can reach.
This is PROVEN, fail closed, by a **real-token probe**: `probe.ps1` runs AS the job account through the same executor and
step shim as a job step (the worker isolation-proof pattern) and asks Windows for EACH native right separately
(CreateFileW with exactly that right; nothing is read, written or created): read = READ_DATA; write = each of WRITE_DATA,
APPEND_DATA, WRITE_EA, DELETE_CHILD, WRITE_ATTRIBUTES, DELETE, WRITE_DAC, WRITE_OWNER; a missing path is judged by its
nearest existing ancestor (ADD_FILE, ADD_SUBDIR must be denied). Granted = reached; ACCESS_DENIED = denied; ANY other
result or exception = unknown = FAIL (an error is never a denial). The host's own tree walk fails on any folder it cannot
list (only an absent root is accepted). Targets (`boundary.js`):
- CANNOT READ OR WRITE: the owner profile root, the runner policy, `allowed_signers`, the standing policy and its signature.
- CANNOT WRITE: the owner's settings files, hooks and approval pin (`-ClaudeSettingsFiles`, `-ProtectedFiles`; folders are
  walked), the trust store, the runner code (the whole installed app tree), every interpreter and its folder, every folder
  on the step PATH.
- CANNOT READ: the secure folder, the owner's `.secrets` folder, every employer root.
- The host (SYSTEM) walks each tree and hands the probe every entry BY NAME, so a planted Allow on a deep file is found
  (the job cannot list a folder it is denied). A tree over 100,000 entries is "too large to prove" (fail closed).
- Controls: POSITIVE, the probe must be able to write its own work folder (else its refusals prove nothing: exit 5);
  NEGATIVE, a fresh admin-only canary in the secure folder must be refused.
- B3: every employer root must also carry the inherited DENY for the job account (`employerDenyProblems`).
Any reach, a failed control, a probe that cannot launch, is lost, times out or exits non-zero = NOT proven. It runs at
setup (step 8, `production.js --check-boundary`; the install fails) and at every host start before a NEW job; failure =
quarantine (no new jobs, owner alerted), recovery continues. SYSTEM jobs exist only under an owner-signed statement; for
those the boundary is the owner's signature plus the mandatory post-check and rollback (6). The trust folder grants the
owner (not Authenticated Users) read. SYSTEM steps get a fixed System32-only PATH; step cleanup also removes any
scheduled task the job account registered.

### 4.4 What this design does NOT protect against (stated plainly)
- An **elevated agent on a PC** (Administrator or SYSTEM) can rewrite that PC's trust store, policy, standing policy and
  host code. The runner protects against non-admin agents and job accounts; admin rights on a PC are outside the boundary.
- The Claude Code permission **classifier is a lint, not a boundary**; the runner never relies on it.
- **Reviewer keys never sync between PCs**: each identity's key exists only on its own host (4.1).
- Secrets reach a step through a **short-lived plaintext file** `runs\<id>\secret\<step>-<n>.json`, readable by the step's
  principal only, written just after the step is recorded as dispatched, deleted by the shim on read and again by the host
  after the step (the host refuses to continue while one survives). An attacker with the step's own account during that
  window can read it; that account is the one meant to receive it.

### 4.2 Statement extension (`job` kind)
PRIVILEGED statements: PC1's fields plus required `run_as`, `secrets` and `period_days`. ROUTINE statements: the same fields plus
`operation` (exact key set; the round-3 `touches` field is gone), validated in `policy.js routineCheck`.

## 5. Request lifecycle and the ONE run rule
Requests: `received` -> verified -> a run, or `refused` (TERMINAL) / `waiting` (RETRYABLE, persisted `retries`/`next_at`,
bounded backoff; `NOT_YET_VALID`/`BUSY` use no budget; exhausted = `GAVE_UP`). Same id + same bytes = one request.

Runs follow one rule (round-3 simplification; the earlier pending/defer/closing/replay states are deleted):
- A phase is **NOT DISPATCHED** (`run.next = {phase, tries, at}`): it may be retried (only a prerequisite such as the secret
  store can fail here), the bounded counter written in the same journal write as the state.
- Or **DISPATCHED** (`run.launch` set in the same write that clears `run.next`): it is **never dispatched again**. It is
  resolved from evidence only (Task Scheduler record / process + exit evidence): running = wait; exited = its code;
  lost/unclear = failed.
- Interrupted entry: the entry is not re-run; a fresh **verify** checks the actual state: passes = COMPLETE, fails =
  ROLLBACK (from the stored signed record). Lost verify = rollback. Lost preflight = nothing changed, request re-queued.
  Lost rollback = `rollback-failed` + owner alert + job disabled (never dispatched twice).
- The deadline is checked **once, at dispatch**; what is left is the step's own time limit (shim kill -> exit 124; Task
  Scheduler `ExecutionTimeLimit` as backstop). A run is charged once (by run id), the signed cap checked at the charge.
- **Close** = the final state and its close record (fixed request disposition) in one write; applying it (seal, request,
  outbox, alert) is idempotent and repeated until `close.done`; no new run starts while a close is not done.

Typed results (`outcomes.js`): TERMINAL `BAD_REQUEST`, `BAD_STATEMENT`, `BAD_SIGNATURE`, `EXPIRED`, `REPLAYED_SEQ`,
`MAX_RUNS_REACHED`, `NOT_FOR_THIS_PC`, `INSUFFICIENT_APPROVALS`, `AUTHOR_NOT_VERIFIED`, `REPO_NOT_ALLOWED`,
`SECRET_NOT_DECLARED`, `EMPLOYER_ISOLATED`, `TAMPERED_SCRIPT`, `BAD_SCRIPT_TEXT`, `JOB_DISABLED`, `REQUEST_ID_CONFLICT`,
`GAVE_UP`, `NO_INTERPRETER`, `PRIVILEGED_REQUIRES_OWNER`; RETRYABLE `NOT_YET_VALID`, `BUSY`, `SOURCE_UNAVAILABLE`,
`SECRET_STORE_UNAVAILABLE`, `VERIFIER_UNAVAILABLE`, `CLOCK_ROLLBACK`, `HOST_ERROR`, `INTERRUPTED`.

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
  first, then a fresh run only if attempts remain (`max_attempts`, default 2), never a blind re-run; rollback lost =
  `rollback-failed`, job disabled, owner alerted (a dispatched step is never dispatched twice; section 5).
- **Recovery is authorized by the original record** (finding M1): rollback and resume use the verified statement, the
  pristine script bytes and the counters stored in `secure\` when the run started. They never read the board, never
  re-check approval age or statement expiry, never re-fetch from GitHub. A new run (retry after a verified rollback) is
  re-verified like any start.
- **Timeouts**: `timeout_min` from the statement bounds the whole run (wall-clock deadline persisted at start); on expiry
  the step's process tree is killed and the rollback runs.
- **Logs** (C28): the shim keeps one UTF-8 decoder, one pending buffer and one file per stream (`<step>-<n>.out.log`,
  `.err.log`). Redaction is by position: every occurrence of every secret value in the pending text is masked, text is
  emitted only up to a cut that keeps the last (longest secret - 1) characters pending, and the cut never splits a masked
  range. A secret split across chunks, even inside a multi-byte character, never reaches a log.
- **Mandatory post-check** (N8, `postcheck.js`): on EVERY terminal path where any step ran (success, failure, preflight
  failure, rollback, rollback failure, lost rollback), and as the gate before every NEW job, the host (1) runs the owner's permission drift checker, installed by setup as an admin-owned copy pinned by
  sha256 (never run from the profile, because it runs as SYSTEM), and requires exit 0 or 1 (warnings), and (2) requires
  `permissions.defaultMode` = the bypass mode in every settings file named at setup. Fail after verify = automatic rollback +
  owner alert. Failing on any other terminal path = owner alert + **quarantine**: no NEW job starts while the gate fails
  (re-checked each cycle; it lifts when the check passes again). A missing, unsafe or crashing checker fails the check, so
  it holds new jobs, but it NEVER blocks recovery or rollback of a run already in progress. A PRIVILEGED owner-signed job
  MAY change Claude configuration; it cannot leave the bypass mode or the drift check broken unnoticed. Updating the
  drift checker = re-running setup (it is pinned).
- **Journal format** (N6): `secure\format.json` = `museops.journal/2`. A journal without it (or with another format) is
  refused with a message saying what to do; nothing is migrated. A journal folder that cannot be enumerated (any error but
  "does not exist") is fatal: it is never treated as fresh and no marker is written. Counter records of any other shape stop the run.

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

## 12. Round 2 (5dfd01f..b2046e8) -> round 3
| r2 | Bug class | Fix | Test |
|---|---|---|---|
| C23, C24, C25, C26, C32 | too many retry/replay states | the one run rule above; launch errors resolved from evidence; one charge per run, cap at charge; rollback never re-dispatched; deadline only at dispatch; tracked secret handoffs must be gone before anything continues | host "C23/C24", "C25", "C26", "C32", "interrupted entry" |
| C27 | replayed close not idempotent | close record carries the fixed disposition; history de-duplicated by key | host "C27" |
| C28 | redaction | every value masked, no minimum length, one buffer per stream | shim |
| C29 | adopting an existing dir | a pre-existing guard dir stops setup | setup "C29" |
| C30 | undo misses DACLs | one `Add-EmployerDeny` path: save + record before every deny (roots and children) | setup "C30" |
| C31 | counter format | ledger `{count, ids}` migrates numeric and array forms | host "C31" |

## 13. Round 4 (owner GO: simplification, not patches) on 6370e17

| Finding | Sev | Round-4 resolution | Test |
|---|---|---|---|
| N2, N3 (path list / script scanning bypassable) | HIGH | deleted: ROUTINE = an exact policy operation, per-step hashes, policy interpreter, arg schema | routine: "anything that is not exactly...", "interpreter comes from the policy" |
| PC1 wf4ib8 #2 (SYSTEM as ROUTINE) | HIGH | ROUTINE SYSTEM tier deleted; admin maintenance = owner-signed PRIVILEGED standing statement (4.3 limits) | routine: "SYSTEM is always PRIVILEGED", "pre-authorized admin op", both "owner-configurable limits" |
| PC1 wf4ib8 #1 (policy.js missing from install) | HIGH | see N1; plus a test that loads production.js from a tree built only from `$need` | setup: "N1: the host and production modules load..." |
| outages dropped after ~3 h | MED | `SOURCE_UNAVAILABLE`/`VERIFIER_UNAVAILABLE` cost no budget until the statement expiry (capped at 30 days) | (outcomes) |
| reboot test timing | LOW | waits for the phase instead of a fixed budget | host: "reboot mid-entry", "interrupted entry" |
| N8 (protected config refusal removed for owner-signed) | HIGH | owner ruling: PRIVILEGED may change config; mandatory post-check after every job, rollback + alert | postcheck: all |
| N1 (policy.js not in setup copy / trust check) | HIGH | `policy.js` + `postcheck.js` in `$need` and APP_FILES; test derives the list from the imports | setup: "N1" |
| N5 (key ACL optional, SYSTEM tolerated) | HIGH | mandatory, bound to pinned keys via `.pub`, owner-only; SYSTEM only for the runner's own key | trust: "key protection"; setup: "N5 + N9" |
| N6 (old journal format) | HIGH | format marker; older journal refused with a clear message; ledger migration deleted | host: "N6" |
| C28 (redaction / decoding) | HIGH | per-stream StringDecoder, position-mask redaction, separate files | shim: both |
| N9 (PC1/PC2 allowlists) | MED | removed from verify-statement(.ps1/-cli), steptask, production, setup, board | setup: "N9", "N5 + N9" |
| N4 (NaN windows) | MED | ISO + finite parse required for policy and routine windows | routine: "standing policy rules" |
| C26 (deadline before slow secret read) | MED | deadline computed after the secret read | (existing C26 test) |
| C32 (existsSync misses dangling links) | MED | lstat-based presence check | (existing C32 test) |
| N7 (close replay repeats disable/alert/audit) | MED | effects applied once (`close.applied`), only the seal retried | (covered by close-replay tests) |

Not done (non-blocking): a launch that definitely never started is still charged as a run (the executor cannot yet
prove "never started" apart from "started and lost"; over-charging only refuses early, it never runs extra). `board.js`
deleted (unused); `employer-roots.js` kept (setup uses it); `reviewers_required` kept (the owner asked for N identities).

## 14. Minimal-design cut (after Codex round 4; owner pre-authorized "simplify if serious problems persist")

| Finding | Cut | Test |
|---|---|---|
| N2 | arguments are exact literals; pattern AND name-list code deleted (K1); boundary = OS, proven at setup and every host start (4.5) | routine: "anything that is not exactly...", "standing policy rules" |
| R2 | one fixed staged name per interpreter (`<phase>.cjs/.ps1/.py/.sh`) | routine: "R2: interpreter AND loader..." |
| N8 | post-check on every terminal path; failure = alert + quarantine; missing checker holds new jobs, never recovery | postcheck: "missing checker...", "N8: ... every terminal path", "still failing after the rollback" |
| N6 | unreadable journal folder is fatal | host: "N6: a journal folder that cannot be enumerated..." |
| N5 | key proven by nonce challenge against the pinned key; SYSTEM-read exception deleted | setup: "N5 + N9"; trust: "key protection" |
| N9 | job account = `museops-job-` + first 8 characters of the host name (fits the 20-character limit for any policy host name) | setup: "N5 + N9" (host BUILD-07) |

Round 6 (after Codex round 5): K3 alerts are best-effort and written only after the final journal state (a failed write is
logged as `outbox-write-failed`); K5 the challenge requires an OpenSSH private key FILE and runs ssh-keygen with the agent
unreachable, and the pinned-key lookup is exact and case-sensitive; S1 the quarantine gate is re-checked at the commitment
point before a run is created.

Round 7 (PC1 nkvix4 B1-B4 + Codex round 6): B1 a failed outbox write is kept PENDING in `secure\outbox-pending\` and
retried first every cycle (the close always reaches applied/done); B2 a ROUTINE job's id must equal its operation, so its
seq/run/disable ledgers cannot be reset by a fresh id; B3/B4 as 4.5 (the ACL-arithmetic check is deleted); K5 the key is
opened ONCE with an exclusive lock, its ACL read from that handle, its bytes copied into a private temp folder, the public
key DERIVED from that copy must equal the pinned key exactly, the copy signs with the agent unreachable, then is
overwritten and deleted; T1 the signed window is re-checked after the gate.

Round 8 (Codex round 7): N2 native per-right probe (`probe.ps1`, replaces `probe.js`), any non-denied result fails; U1 the
probe creates every folder its ACL plan names; U2 an unlistable folder fails the proof; B1 the retry record is written
before (and independently of) the audit line, and a close is applied/done only when every notification is delivered or
durably queued; B3 the employer DENY check runs at every host start, idle or not, and alerts; K5 a failed wipe or removal
of the private key copy fails setup; U3 cleanup matches job-owned scheduled tasks by exact SID and treats an unreadable
task list as not contained.
