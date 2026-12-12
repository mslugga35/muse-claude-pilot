# Maintenance runner v2 (owner off the keyboard)

Runs owner-signed maintenance jobs on a PC with nobody logged in. It is **not a remote shell**: the only thing that runs is
the exact script bytes an owner-signed `job` statement pins, after an independent reviewer has signed the same bytes.
Design, threat model and finding map: [DESIGN-v2.md](DESIGN-v2.md). Review guide: [REVIEW.md](REVIEW.md).

| Piece | File |
|---|---|
| Host (SYSTEM task, one cycle per start: reconcile, verify, run) | `host.js` (+ `production.js` wiring and trust-file ACL checks) |
| Approval gate (owner + author + reviewer signatures) | `approvals.js` |
| Owner statement verifier (PC1, reused) | `verify-statement.ps1` (+ `verify-statement-cli.ps1`) |
| Pinned keys, signature checks, ACL rules | `trust.js` |
| Typed TERMINAL / RETRYABLE outcomes, backoff | `outcomes.js` |
| Durable records, counters, lock | `journal.js` |
| Step executors (Task Scheduler in production) | `executor.js`, `steptask.ps1`, `step-shim.js` |
| Secret store (DPAPI LocalMachine, admin-only) | `secrets.ps1` |
| One-time owner setup / removal | `setup-runner.ps1` (+ `employer-roots.js`) |
| Optional board fetcher (board files -> inbox) | `board.js` |

## Owner steps (once)
See DESIGN-v2.md section 8: create the phone key, collect the reviewer public keys, run `setup-runner.ps1` as admin once per
PC, then sign the standing catalog (one `ssh-keygen -Y sign -n museops-job` per statement). After that, routine standing jobs
run on request with no owner step; a NEW privileged operation needs one phone signature.

## Asking for a run
`node host.js --make-request --id <request-id> --statement s.json --owner-sig s.json.sig --author reviewer-pc2=a.sig
--review reviewer-pc1=r.sig > <inbox>\<request-id>.json` (or put it on the board at `maint/<PC>/<request-id>.json` and let
`board.js` fetch it). Result: `<outbox>\<request-id>.json`.

## Tests
`node --test tools/maint-runner/test/*.test.js`. Real ed25519 keys and SSH signatures in temp folders, real child processes,
fake GitHub, fake clock. No test creates an account, a task, an ACL or a remoting endpoint, or reads a real key.
