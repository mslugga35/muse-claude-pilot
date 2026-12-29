# Maintenance runner (owner off the keyboard)

Runs approved maintenance jobs on a PC with nobody logged in. It is **not a remote shell**: a job runs only when its exact
content hash has independent approvals (spec/PROTOCOL.md section 4). It extends the existing worker pieces: the worker's
employer guard (`pc2-worker/isolation.js`), its read-only board client (`wake-poller/poller.js`), the install-safe pattern
(preflight, verify, automatic rollback) and the board's owner one-tap tasks.

| Piece | File |
|---|---|
| Broker (one cycle per scheduled start) | `broker.js` |
| Approval gate | `gate.js` (+ `gate-cli.js`, the privileged side's own re-check) |
| Job execution (any language, timeouts, heartbeats, rollback) | `runner.js` |
| Durable status, audit log, lock | `journal.js` |
| JEA endpoint (the ONLY privileged surface) | `jea/MuseOpsMaint/` |
| Secret store (DPAPI LocalMachine + folder ACL) | `secrets.ps1` |
| One-time owner setup / removal | `setup-maint.ps1` |
| Acceptance runner | `acceptance.ps1` |
| Spec (JSON schemas + protocol) | `spec/` |
| Linux reference (systemd timer + sudoers + `maint-op`) | `linux/` |

## What needs the owner physically at the PC

**Once per PC, about 5 minutes, admin PowerShell:**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\maint-runner\setup-maint.ps1 -Machine PC2 -WithWorkerKeys
powershell -NoProfile -ExecutionPolicy Bypass -File tools\maint-runner\setup-maint.ps1 -Machine PC1 -WithWorkerKeys   # on PC1
```

It asks for one thing: a **read-only** Crosswalk key (crosswalk.to/keys, name `Maintenance Runner (PC2)`, room museclaudepilot,
read only). With `-WithWorkerKeys` it also asks for the worker's 3 keys (Enter skips any). Everything else is generated.
Undo: the same command with `-Uninstall` (keeps the job history in `%ProgramData%\MuseOps\Maint-removed-<time>`).

Right after setup, from the same window: `tools\maint-runner\acceptance.ps1 -Machine PC2 -Phase Prepare`, then later
`-Phase Check` (details in the script header).

**Never again at the PC for:** routine jobs (two agents approve), privileged jobs (two agents approve + one owner tap on the
phone), results (status files, audit log, optional board result note).

**Still at the PC (by design):** adding or rotating a secret (`secrets.ps1 -Action Set`, admin, hidden prompt: secret values
never travel through agents or the board), changing the policy (trusted approvers, owner key), and updating the runner or
the JEA module itself (re-run setup). A UAC prompt is never answered remotely.

## How a job runs
1. An agent writes `<id>.json` (spec/job-manifest.schema.json) into `%ProgramData%\MuseOps\Maint\jobs` or the board file
   `maint/<PC>/<id>.json`, and prints its hash: `node tools/maint-runner/broker.js --hash <id>.json`.
2. Reviewers approve THAT hash: a board review task closed with first line `APPROVE <sha256>` by a trusted label (PC1, PC2,
   Muse), or a Codex verdict file with `task_id: "manifest:<sha256>"` and position `APPROVE`. Never the author.
3. Privileged jobs also need the owner: a task `for: owner` whose details show the full hash, with the option
   `Approve <first 32 hex>`; the owner taps it on crosswalk.to/me.
4. Pointers to those approvals go in `<id>.approval.json` (spec/approval-record.schema.json).
5. Within 5 minutes the broker verifies every pointer at its source and runs the job: preflight, run, verify, rollback on
   failure. Status: `%ProgramData%\MuseOps\Maint\state\jobs\<sha256>\status.json`; audit: `state\logs\audit.jsonl`.

Identities (three, none of them the owner):
- broker `museops-maint-<pc>`: standard user, Task Scheduler holds its generated password. Reads the board (read-only key),
  decides, supervises. Never runs job code.
- jobs `museops-job-<pc>`: standard user, no stored password. The JEA function `Start-ApprovedJob` re-checks the approval,
  stages the approved scripts admin-only, hands over only that job's secrets (from the admin-only job store) and starts a
  one-shot S4U task. It cannot read the broker's key, state or inbox. `Stop-ApprovedJob` ends every process of this user.
- privileged operations: named JEA functions (`Install-WorkerRelease`, `Restart-WorkerTask`, `Register-ApprovedTask`) run as a
  JEA virtual account after re-checking the approval with the endpoint's own key. Only `museops-maint-<pc>` may connect.

## Tests
`npm test` (all), or `node --test tools/maint-runner/test/*.test.js`. Windows-only tests (PowerShell 5.1, JEA module, setup in
`-TestMode`) skip elsewhere; Linux tests run natively on Linux and through WSL on Windows. No test registers a task, creates
a user, registers a JEA endpoint or touches a real key.
