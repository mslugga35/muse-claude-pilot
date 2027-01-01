# Onboarding a new machine (PC3 and later)

Read this first, then `docs/runbooks/worker-reference.md` (the setup itself), `docs/lessons.md` (every past failure) and
`docs/STABILIZATION-RESULTS-2026-12.md` (what is proven and what is not). Everything below was learned on two machines. A new
machine reuses the proven setup, but **every test is run again on it**: its hardware, power settings and Windows edition differ.
A failure that `docs/lessons.md` already describes and that happens again is a failure of this process, not a new incident:
find out which step should have caught it.

## 0. Before you start
| Need | Why |
|---|---|
| The owner at the machine once, for the keys and one admin window | Keys are typed by the owner and never pass through an agent |
| Windows with an administrator account for the owner | The installer creates a standard worker account and a test account |
| Node 22.13+ (`engines`), Git, Claude Code (see the version rule in section 9) | The worker runs `claude -p` |
| A private repo for patches, a board key, a Claude setup token, a Google service account for two status files | Section 3 of the reference lists what each may do |
| Both lists that stay on the machine: `repos.json`, the isolation list, `drive.json` | They differ per machine and never go in this repo |

## 1. Install order that worked
1. `preflight.ps1`, then `worker-identity.ps1 -Machine <PC> -DryRun`, then the same without `-DryRun`.
2. Isolation: `isolation-remediate.ps1 -Machine <PC> -Verify` first (read-only). Apply only a small reviewed list, with an ACL backup
   first. Then `install-drift-check.ps1`.
3. Test account (`setup-test-account.ps1`). It stays off until its proof passes.
4. The worker's public key to the private patch repo (write there, nowhere else).
5. Google Drive: the worker makes its own key; one service account; one folder; two status files.
6. Monitoring: sign of life within 15 minutes, sign-ins, "alive but cannot start work". The monitor must fail closed (section 7).
7. Acceptance tests (reference section 5), then a restart with nobody signed in.

Run steps 1 to 3 once from an **administrator window opened by the owner**, not from an agent's background shell (section 5).

## 2. The five steps every machine needs (from the first machine's own list)
| # | Step | How it is proven |
|---|---|---|
| 1 | List every sign-in the worker uses, and who owns each | A table in the machine's own notes: board, GitHub, Claude, Drive; owner and expiry for each |
| 2 | Test each one AS the worker, including GitHub write | A run under the worker account: reads work, a write to the patch repo works, a write anywhere else is refused |
| 3 | A hostile project plus the isolation proof, with controls | The proof reads owner-only paths and fails if one is open; each check also has a control that must succeed (a check that cannot fail proves nothing) |
| 4 | One real `[DEV]` task from assignment to a closed review | Patch saved, tests pass in the test account, review task filed and answered |
| 5 | The hourly sign-in check raises an alarm | Make the check fail on purpose (TEST-tagged value), see the alert and its recovery |

## 3. The isolation proof
The proof runs as the worker account and tries to read owner paths, open local ports, reach shares and write to code folders. Every
line must be DENIED, BLOCKED or LOCAL-ONLY. Zero tested paths is a failure.

**Every new proof check runs once, live and read-only, on each PC before an install depends on it.** The first install attempt on PC2
failed on checks that only ever ran against fakes (lessons L-035, L-036). A check that passes in tests but was never run on the real
machine is not evidence.

Other rules learned the hard way:
- A port that does not answer is not "closed". A virtual machine (WSL) can drop the first packet. The proof accepts "no answer" only
  with that run's full scan of the VM and a control that found it.
- A drive with no share has no share path to test. The owner counts these paths separately and the count is shown, not hidden.
- Compare ACLs as sets of entries, not as ordered lists (L-037).
- `-Verify` prints "[worker can read]" for paths with no explicit deny entry. That is only a plan tag. The VERIFY line (effective access
  as the worker) is the measure.

## 4. The GitHub token rule
The worker's token is a fine-grained personal access token limited to **"Only select repositories"**, and that list matches
`repos.json` exactly. A broad token silently reads every private repo of the owner (L-038).

Verify AS the worker, not as the owner:
1. A control repo on the list answers **200**.
2. At least three private repos that are not on the list answer **404**.
3. The worker's keyring has one account only. Remove an inactive second login.
4. Put the expiry date in the owner's calendar.

A repo that is public answers 200 to anyone, so it proves nothing: use private repos for both checks.

## 5. Long installs: run them from an administrator window
Claude Code stops a background agent shell that uses too much memory. The first PC1 update was killed in the middle of the ACL scan
(L-043). The installer rolled back by hand and nothing was lost, but the run was wasted. Long installs and updates run in an
administrator window that the owner opens; an agent can watch the log. Keep the installer's own backup and rollback: a failed proof
must restore the old worker, and that restore was proven live on PC1.

## 6. Adopting an existing worker with `-Update`
A worker installed before the `-Isolated` task layout cannot take a full install (a full install resets the worker password and its
rollback would delete the worker account). Use `worker-identity.ps1 -Update`:
- it adopts the old task, takes a checked backup first, and keeps the password and `drive.json`;
- on any failure it restores contents and permissions, then re-enables the old task;
- afterwards, compare `worker.js` with the reviewed commit by hash.

Run `-DryRun` first. Keep a copy of `drive.json` before any update.

## 7. Monitoring must fail closed
A missing or stale report from a machine counts as a failure, not as "unknown" (L-039). The monitor judges a report older than
15 minutes, or no report at all, as the worker failing. Only maintenance mode and an unreadable watchdog stay "unknown", each with
its own check. Test it by moving the report time back (TEST-tagged alert, then the real value) and confirm the alert and the recovery.

## 8. Power settings
A machine that has only Modern Standby (no S1 to S3) pauses scheduled tasks about an hour after the display turns off (L-040).
On AC power for an always-on worker set display off, sleep and hibernate to never. Check with the board's CHECK lines: the longest gap
must stay under about 5 minutes. A laptop on battery still pauses after its battery timeout, so keep it on AC.

## 9. Claude Code version freeze during acceptance
Do not update Claude Code on any machine while acceptance is open. A newer version can change how a worker loads its instructions or
settings (a release of 2026-12-14 changed `CLAUDE_CONFIG_DIR` handling). After any update, read the model name in a run log and repeat
pickup, refused result, development and review before trusting the output.

## 10. Re-pins are the owner's
Changes to pinned files (settings, guards, drift check) need the owner to run the re-pin command on each machine. An agent
never writes the pin file. A change set is: backups with hashes, apply by script, run the tests, owner re-pins, drift check clean,
fingerprint the same on both machines. If a project file the owner pins (for example the phone launcher) is blocked by a guard, add the
narrowest exception that names that one script, not a wider rule (L-042).

## 11. Where the proof lives
Raw logs stay on the machine. The board (or an evidence file under `docs/`) carries the summary: what was run, the counts, the hash of
the installed worker, what it does not show. "Committed", "installed" and "verified live" are three different words.

## Traps seen on PC1 and PC2 (2026-12-15)
- Listeners that move: a service that picks a new port at each start (containerd inside WSL, via wslrelay) fails the proof closed after a restart. List the exact port and regenerate the list, never a range for an app.
- Windows services that listen without asking: Delivery Optimization (svchost 7680), the OneDrive sync service (::1:42050, still up when OneDrive is quit from the tray). Each needs a reviewed entry.
- A busy machine fails the WSL port scan (timeouts). Stop test suites and dev servers first; run a read-only pre-flight of all listeners right before the install.
- `-Update` and `-NoDenyList` do not check the deny list against the token. Check the token as the worker separately: 3 private repos outside the list must answer 404, one allowed repo 200, and `gh auth status` must show one account.
- An idle check must count CLAIM_LOST and RUN_LEFT_OPEN as the end of a run, not only RUN_END.
- After a failed or unfinished run the next start waits 10 minutes (MIN_GAP); after a clean run it does not. Leave 10 minutes after a failed run before a timed test.
- `worker.js` hashes differ between machines by line endings (CRLF vs LF); compare against the local checkout.
