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

## Evidence
Tests: `node --test tools/maint-runner/test/*.test.js` (Windows: all 51; Linux/WSL: gate + broker + linux = 36 run, the PowerShell
and Windows-only ones skip). Whole repo `npm test`: 535 tests, 530 pass, 5 fail = the pre-existing temp-ACL failures in
isolation-remediate.test.js / review-findings.test.js (same 5 fail on main 6d9a68a locally; they pass in CI).
