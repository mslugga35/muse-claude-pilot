# Stabilization results and limits (December 2026)

Scope: two Windows machines (PC1, PC2) each running the background worker, with a 23-item checklist, verified by a second agent.
Rule used here: a line is "proven" only if a log, a board server timestamp or a hash backs it. Evidence ids are board post ids,
pull request numbers or evidence files. Raw logs stay on the machines.

## Proven
| Area | What was shown | Evidence |
|---|---|---|
| Isolation, PC1 | Proof as the worker: 552 of 552 owner paths denied; local apps answer no data; shares are local-only (549 tried, 3 counted by the owner as having no share), writes 3 of 3 denied; worker sees the board only; guard blocks | PR #80, #81, #82; PC1-08 evidence file |
| Isolation, PC2 | Proof as the worker: 302 of 302 paths denied, 0 open, 0 missing checks; effective-access check 19 as required, 0 not; test-account proof 476 paths and 170 ports, 0 problems | PC2 evidence files (12-15) |
| Rollback | A failed proof on PC1 restored the old worker by itself, contents and permissions checked. A first update killed mid-run was restored by hand from the checked backup | PC1-08 evidence, run 1 and rerun 1 |
| Update of a legacy worker | `-Update` adopts the old task, keeps `drive.json`, ends with `worker.js` equal to the reviewed commit | PR #80, PC1-08 rerun 2 |
| Both workers on the same code | PC1 and PC2 run 6e1df0f. The `worker.js` hash differs by line endings only (PC1 checks out CRLF, PC2 LF): compare against the checkout's own file, or normalise first | PC1 run 10, PC2 update 16:24Z |
| Token scope | As the worker: control repo 200, 3 denied private repos 404 on PC1; the same on PC2 with one keyring account | PC1-08 evidence; PC2 token check |
| Failed tests keep a task open | A `[DEV]` task with failing tests stayed open and blocked, patch saved | task he92zr (live, PC1) |
| Three unattended cycles, PC2 | Three consecutive tasks done by the worker with nobody touching it, chained by "after" | ledger ACC-8: e69ts6, hp6aqy, apnemr |
| Crash resume | A run killed after step 5 was marked lost and resumed with step 6 only, no repeats. Proven only when the worker's own process dies | ACC-6 h7pjvs |
| Restart with nobody signed in | PC2: back up and a job done with no sign-in by the owner (event log checked). PC1: restart with no automatic sign-in | restart C (a0b7uy, j1iykn); reference section 5 |
| Pickup within 5 minutes | Worker states a reason for every wait (pacing or waiting on others); the first pickup was inside the limit | PC2 evidence item 4 |
| One taker per task | A shared review task was taken once and run once | qeagvr |
| Phone start with the owner's mode | A project started from the phone listens in the owner's permission mode; a connector read from that session raised no prompt | PC1-04 evidence file |
| Monitor fail-closed | Missing or stale PC2 report counts as failing: 6 of 6 unit tests, plus a live test of a test copy with a TEST-tagged alert and recovery | B18 evidence file |
| Worker-off alarm (simulated) | A TEST-tagged old value raised the alert and then the recovery, 15 to 25 minutes by simulation | item 18 alarm test evidence |
| Power fix | After the AC settings changed, 93 minutes with 62 CHECK lines and no gap over 181 seconds | PC2 post ppemaj |

## Not proven (do not claim)
| Item | State |
|---|---|
| Recovery of a result after a dropped connection | **Untested.** |
| Automatic re-sending of an undelivered message (escalation after 10 and 60 minutes) | **Deferred, never built** (SYS-16). A coordinator-side idea, not part of the worker. |
| The worker-off alarm on a real outage | The alarm was shown by **simulation**, not by waiting out a real stop. The next real stop should alert 15 to 25 minutes after the last report; that has not happened yet. |
| The alarm when the owner is not signed in on PC1 | The check and the alarm run **only while the owner is signed in on PC1**. After a restart with nobody signed in, nothing checks until sign-in, and the worker's own gate closes after about 3 hours (a deliberate cost, see L-025). |
| "Nobody signed in" after the PC2 restart | Windows signed the owner in by itself during one restart, so that run does not prove it. A later restart on PC2 (restart C) did, and PC1's morning restart had no automatic sign-in. |
| The token check holds over time | Proven at one moment. The token expires 2027-01-03 and must be renewed and rechecked. |
| A new proof check on a machine it has not run on | Each check must run once, live and read-only, on every machine before an install depends on it. |
| `[DEV]` live run since PC1's last update | One live failing-tests task was shown. A full passing-then-review run since the update was not repeated. |
| Remote access to PC2 after a restart | Not available until the owner signs in (Tailscale starts after sign-in). The worker does not need it. |
| Two workers claiming under one agent name | Contention was shown once (qigpy3: both started in the same second, one claim, the other CLAIM_LOST, nothing done twice). The winner then did no work (double claim, L-041). Fixed by #83 (5e295c8) and #85 (6e1df0f, assigned tasks, L-044). On the fixed code the winner works: g1vhrl, w69xng (shared queue, done with the claim token), twfpys, oxgzy0, ialpbx (assigned). A second same-second race on the fixed code was not shown: PC1 took its own assigned work first at both starts (by design), and the weekly cap stopped further tries. |
| Worker stays up without a power plan | A machine with Modern Standby needs AC settings. On battery the worker still pauses. |
| The worker runs a new Claude Code release | A freeze is in force. The release of 2026-12-14 changes how the config folder is loaded and was **not** tested with the workers. |

## Known limits (by design)
- Killing only the `claude` child of a run gives EXITED_ERROR and a 6 hour retry, not a resume.
- If the board is down no new work starts. Ownership is decided by the board's claim.
- Weekly budget: the worker pauses new jobs at 71 percent and stops at 85. Each percent from interactive sessions costs about 2 hours.
- Test accounts use S4U logon; owner tasks never do.

## Open at the time of writing
Checklist items 04 and 23 were the last two open on PC1; the Drive mirror of the lessons register and the Drive onboarding skeleton
are maintained by the independent overseer, not by this repo. The repo copy of the lessons is `docs/lessons.md`.
