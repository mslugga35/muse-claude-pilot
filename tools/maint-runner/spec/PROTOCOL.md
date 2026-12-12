# MuseOps maintenance protocol v1 (language-neutral)

Any node that implements this document can join: Windows (reference: `broker.js` + JEA module), Linux (reference:
`broker.js` + `linux/maint-op` + systemd timer + sudoers). Schemas: `job-manifest.schema.json`,
`approval-record.schema.json`, `job-status.schema.json`, `job-result.schema.json`.

## 1. Roles
- **Author**: an agent that writes a manifest. Its identity goes in `author`.
- **Approvers**: agents with trusted board labels or verdict files (policy `approvers`), and the **owner** (one tap on a
  Crosswalk owner task, or an ed25519 signature with a pinned key).
- **Broker**: one per node, unprivileged identity, started by the OS scheduler at boot and every 5 minutes. Decides and
  supervises; on Windows it never runs job code: script jobs go to the endpoint's `Start-ApprovedJob`, which runs them as a
  separate job identity (the Linux reference runs them as the broker user: `script_executor: local`).
- **Endpoint**: the only privileged surface. A fixed set of named operations, each taking only the manifest hash, each
  re-checking the approval with its own read-only board key before it changes anything.

## 2. Canonical form and hash
`canonical(v)`: objects with keys sorted by UTF-16 code unit, no insignificant whitespace, strings escaped as JSON
(`JSON.stringify`), numbers are safe integers only, no `undefined`. `hash = lowercase hex sha256(UTF-8(canonical(manifest)))`.
A file's formatting does not matter; any value change is a new hash. Derived strings:
- owner option: `"Approve " + hash[0:32]` (40 chars, the Crosswalk option limit, 128-bit prefix)
- agent approval line: `"APPROVE " + hash` (first line of the review task's done note)
- signed statement: `"museops.approval/1\n" + hash + "\n"` (ed25519, raw)

## 3. Manifest (`museops.job/1`)
- `kind: script` = steps `preflight?`, `run`, `verify?`, `rollback?`; each names an interpreter (any language; `exec` with an
  absolute `interpreter_path` for anything else) and a source: inline text, or `{repo, commit (40 hex), path, sha256}`.
  Runs at `privilege: user` as the broker identity.
- `kind: operation` = one named endpoint function with validated params. `privilege: system`.
- `secrets`: names only. Values live in the node's secret store and are injected into the job's environment only.
  Names starting `MAINT_` are reserved for the runner and never injected.
- `expires` (UTC), `timeout_sec`, `heartbeat_sec`, `retry_on_interrupt`, `max_attempts`, optional `report_task`.

## 4. Approval
The record (`museops.approval/1`) is a list of pointers; it grants nothing. Each pointer is verified at its source:

| type | verified how |
|---|---|
| `board-task` | task on the policy's board, `status done`, not failed, closed within `max_approval_age_days`, `done_via` matches a trusted approver label, first line of `done_note` = `APPROVE <hash>`, `verdict` absent or `approved`, not an owner task |
| `verdict-file` | plain file name in the verdict folder, content sha256 equals the pointer, JSON `agent` is a trusted verdict agent, `task_id = "manifest:<hash>"`, `position = "APPROVE"` exactly |
| `owner-tap` | task `for: owner`, closed `done_via` in policy `owner.via` (crosswalk.to/me), `done_note` = owner option exactly, task `details` contain the full hash, fresh |
| `owner-signature` | ed25519 over the signed statement with a key pinned in policy `owner.keys` |

Effective class = max(declared, derived): `privilege != user` => privileged; operation minimums
(Restart-WorkerTask privileged, Register-ApprovedTask security-boundary, Install-WorkerRelease updater); each secret's
policy `min_class` (unknown => credential); an `interpreter_path` not in `trusted_interpreters` => privileged.

Sufficiency (policy `required`): distinct agent identities >= `agents` (default 2), none equal to `author`; and for every class
except routine, owner >= 1 (policy `owner.proof`: `tap` accepts tap or signature, `signature`, or `both`).
Fail closed: anything missing, unreadable, ambiguous, expired, for another hash or another machine => not ready.

## 5. Execution and status
Single instance per node (lock with heartbeat; stale after 120 s). Per cycle: recover, collect, decide, run.
- **Recover**: a status still `running` while this broker holds the lock belongs to a dead broker (crash, reboot): run the
  stored rollback; with `retry_on_interrupt` and attempts left, re-queue (the gate is checked again).
- **Decide**: terminal hash => skip (idempotent). Refused (schema, employer, expired, unlisted repo/secret) => terminal.
  Not approved => `pending-approval` (re-checked every cycle).
- **Run**: `preflight` fails => `failed`, nothing changed, no rollback. `run` or `verify` fails (exit != 0, timeout, missed
  heartbeat) => `rollback` => `rolled-back` | `rollback-failed`; no rollback step => `failed`. Timeouts and missed
  heartbeats kill the whole process tree.
- Status is written atomically per job (`museops.status/1`); every event is appended to `logs/audit.jsonl` with secrets
  redacted (exact values first, then token shapes; 40/64-hex hashes stay readable).

## 6. Privileged endpoint contract
Functions: `Start-ApprovedJob` / `Stop-ApprovedJob` (script jobs as the job identity), `Install-WorkerRelease`,
`Restart-WorkerTask`, `Register-ApprovedTask`, `Get-MaintEndpointStatus`. One operation at a time (endpoint lock); a hash
that finished is never run again (stored result returned); a run that was interrupted is not re-run blind.
Input: operation name + hash. The bundle `{manifest, approval}` is read from `<data>/inbox/<hash>.json`, copied once into
admin/root-only staging, hashed, and re-verified with the endpoint's own key (`gate-cli.js verify`). The manifest must be
that operation. Output: one JSON line `{state, reason, hash}`. Windows: JEA endpoint `MuseOps.Maint`
(RestrictedRemoteServer, NoLanguage, virtual account, transcripts, role = broker identity only). Linux: sudoers allows the
broker user exactly `/opt/museops/maint/bin/maint-op`, env reset.

## 7. Employer isolation
Every string of the manifest, every fetched script and every repo name is checked with the worker's own guard
(`pc2-worker/isolation.js` `mentionsEmployer`, `repoOk`, `forbiddenPath`). A hit refuses the job before approvals are read.
