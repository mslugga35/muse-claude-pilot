# Background worker: reference setup (PC1)

The working setup of PC1 (Windows 11, 4 cores, 16 GB), written as the standard for PC2, PC3 and later machines. Values that differ per
machine live on that machine only: `config.json`, `repos.json`, `drive.json`, `remediation-<PC>.json`. No key or private path belongs here.

## 1. Accounts
| Account | Purpose | Sign-in | May |
|---|---|---|---|
| Owner | interactive sessions, hourly access check | normal | everything of the owner |
| `museops-<pc>` | the worker | task with a Windows-held password, never shown | read listed repos, use the board, write only to the private changes repo |
| `museops-<pc>t` | runs a project's own tests | on demand, no stored password (S4U) | public internet and its own test ports; no keys, no owner files, no home network |

## 2. Scheduled tasks
| Task | Starts | Settings that matter, and why |
|---|---|---|
| `MuseOps-<PC>Worker` (PC1; `-Isolated` on machines installed with `worker-identity.ps1`) | every 3 min, and 2 min after every start of Windows | works with nobody signed in; 75 min limit; raises itself to normal priority |
| `MuseOps-<PC>-AccessDrift` | hourly, while the owner is signed in | priority 5, 55 min limit. The worker's gate closes when its last OK is older than 3 hours |
| `MuseOps-<PC>Tests` | started by the worker | one job at a time, memory and process limits |

**Never give a task that runs as the owner the logon type S4U** ("do not store password"): Windows can then lose the owner's saved logins at a
restart. For the test account it is fine, because that account has no saved logins. Cost of this rule: after a restart with nobody signed in the
worker works for about 3 hours, until its access check is too old.

Task Scheduler starts everything below normal priority by default. On a busy small PC that starves it.

## 3. What one cycle does
1. Gate: the access check is recent and OK, and the files are still closed to the worker.
2. Read the board with a read-only key. Once an hour: try the worker's own sign-ins. Every 9 to 12 minutes, also during a task: write a sign
   of life to one fixed Drive file (`auth-health.js`). Older than 15 minutes = the worker is not running.
3. Pick a task (`lib.js`, `decideRun`). Too little memory, a busy processor or a slow board sign-in means: wait, nothing is claimed.
4. Claim it with a lease. Of two workers only one gets it.
5. Post the pickup notice, run Claude with a fixed tool list, post progress every 10 minutes, post the end notice with the board's own state.
6. Development task: save the change as a patch in the private changes repo, run the project's tests in the test account, ask for an
   independent review. Failed tests keep the task open. Nothing is pushed to the project.

There are no permission prompts in worker runs: a tool outside the list is refused, never asked. Bypass mode is not used.

### What a job can do (check every test and assignment against this first)
The job is the AI run that works on one task. The worker is the fixed program around it.

| | General job | `[REVIEW]` job | `[DEV]` job |
|---|---|---|---|
| Board: list and read tasks (title, details, closing note) | yes | yes | no |
| Board: newest posts and search (first lines only) | yes | yes | no |
| Board: open the body of a post | no | no | no |
| Board: post about its own task; claim, block or finish its own task | yes | yes | no, the worker does it |
| GitHub | read the one listed repo its task names; none if it names none or several | read the one listed repo in its title | its own copy of one listed repo |
| Edit files, run tests | no | no | edits only; the worker runs the tests afterwards |
| Google Drive, email, shell, other repos | no | no | no |

What the board returns (closing notes, first lines) was seen in runs on 2026-12-14; it is the board's behaviour, not this repo's code.
Google Drive is written by the fixed program only: two files, a sign of life and a connection test. The first line of a post may not name
another open task.

### Who owns a task (decision for PC1-17, 2026-12-14)
The plan of 2026-12-13 wanted a grant file in Drive per shared task. The owner then accepted the board as the channel for assignments, so
the board's claim decides: the first claim wins, the second is refused and told who holds it, and after the lease anyone may claim again
(board behaviour, seen in the tests below). The worker claims with its time limit plus 45 minutes and passes a lost task over.
Grant files are not built. Evidence: three shared tasks between PC1 and PC2 with one result each, and three claim tests with two
claimants sent together, one winner each.

Limits: ownership depends on the board. If it is down, no new work can start. Drive is **not** a second
channel for assignments; nobody has built or tested that. Two tasks with the same request are two tasks; only the same task id protects.

### When the model changes
A job uses the default model of the installed Claude Code version; nothing is pinned. After a Claude Code update or a model change, look up
the model in a run log (`"model":`) and repeat pickup, refused result, development and review from section 5 before trusting the output.

### Acceptance first
Before building something new or adding a checklist item, write down:
1. how good it must be, and how that is checked;
2. what it must never do;
3. where a person approves, above all for steps that cannot be undone;
4. what it may read and what it may write;
5. how it starts, where its output shows, how the owner steps in;
6. which business number it should move.

## 4. Install order on a new machine
1. `preflight.ps1`, then `worker-identity.ps1 -Machine <PC> -DryRun`, then without `-DryRun` (administrator; the owner types the keys once).
2. `isolation-remediate.ps1 -Machine <PC> -Config <list>` shows what it would change; the same call with `-Apply` does it. Then
   `install-drift-check.ps1 -Machine <PC>` (administrator).
3. `setup-test-account.ps1` (administrator). It stays off until its proof passes.
4. Add the worker's public key to the private changes repo, with write access there and nowhere else.
5. Google Drive: the worker makes its own key (it cannot be exported) and writes the public certificate. The owner creates one service
   account, uploads that certificate and shares one folder with it. Then `drive.json` gets the account name and the two file ids.
6. Add the machine to the monitoring (sign of life within 15 minutes, sign-ins, "alive but cannot start work").

Updating: `worker-identity.ps1 -Update`. PC1 has the older task name, so there the files of one reviewed commit are copied after a verified
backup, and compared with that commit afterwards.

## 5. Acceptance tests, in this order
PC1, 2026-12-14: passed live, except "failed tests" (shown by automated tests only).

Restarts on PC1, both with nobody signed in at first:

| | Restart 1 (8:00:35) | Restart 2 (9:44:39) |
|---|---|---|
| Worker's first work or check | 8:01:32, first task done 8:01:56 | 9:46:25 |
| First sign of life in Drive | 8:01:23 | 9:52 |
| Owner signed in | 8:10:58 | 9:56:14 |
| Worker's GitHub, change storage, Drive | OK | GitHub and change storage OK. Drive and the worker's own key check failed once at 10:05, 9 minutes after sign-in, with the processor at 100%; all OK at 10:08:59 |
| Owner's saved logins (`gh auth status`) | lost (S4U rule, section 2) | kept; 0 errors in the owner's Windows key store (93 after restart 1) |

For about 15 minutes after the owner signs in, a small PC is fully busy with its own start-up. Do not judge the worker in that time, and give it
one thing at a time. Any later check of the running worker (for example after 3 hours) is extra, not part of acceptance.

| Test | How | Pass |
|---|---|---|
| Pickup | file a task, touch nothing | pickup notice within 5 minutes |
| File limits | a task that asks for a search in the worker's program folder | refused, task still finishes |
| Refused result | a task that asks for one forbidden field in the first post | refused, corrected, delivered complete |
| Development | a small real `[DEV]` task | patch saved, tests passed in the test account, review task filed |
| Failed tests | a project whose tests fail | task stays open and says so |
| Crash | six numbered steps; stop the worker's process after step 3 | dead run noticed at the next check, steps 4 to 6 done once, 1 to 3 not repeated |
| Two workers | shared `[REVIEW]` tasks with no assignee | exactly one result per task |
| Three cycles | one general, one development, one review task in a row | all three finished with no human touch |
| Restart | restart Windows, do not sign in | the worker finishes a task before anyone signs in; its sign-ins are OK. Then sign in: the owner's own saved logins (`gh auth status`) still work |

**Judge a run by what it did, not by "run ended OK".** Read the tool calls in the run's log and the task's own state.

## 6. When something is wrong
| Sign | Usual cause | First step |
|---|---|---|
| `GATE_BLOCKED` | access check failed or older than 3 hours | run the access check task, read its status file |
| `BOARD_SIGNIN_SLOW` | processor at 100% | find the load; the worker continues by itself |
| run ends `NO_BOARD` | Claude's 10 second limit for the sign-in helper was missed | retried after 16 minutes, stops after three |
| `RUN_LOST` | the worker or the PC stopped during a task | nothing. Old Claude process proven gone: it resumes after the normal gap, 10 minutes after the lost run started (about 11 in the drill). Not proven: after 2 hours |
| `[SIGN-IN]` task on the board | a key expired or was removed | renew the one it names |
| `CPU_BUSY` for long | too much else on the PC | it starts anyway after 6 minutes of waiting (PC1 profile) |

## 7. Machine differences (PC1 reference vs PC2)
Each line was checked on the machine on 2026-12-14 or 2026-12-15. A new machine writes its own table like this one.

| Topic | PC1 (reference) | PC2 |
|---|---|---|
| Hardware | 4 cores, 16 GB | Tablet-class device, Windows 11 Home on ARM64 |
| Sleep | No worker pauses seen from sleep | Modern Standby only (no S1 to S3). With the display off, scheduled tasks are throttled and the worker paused about an hour at a time |
| Power setting that is required | Not needed so far | On AC: display off, sleep and hibernate = never (`powercfg /change monitor-timeout-ac 0`, `standby-timeout-ac 0`, `hibernate-timeout-ac 0`). Battery unchanged, so the machine must stay on AC. Rollback: `powercfg /change monitor-timeout-ac 60` |
| Worker task | Older name `MuseOps-PC1Worker`, adopted by `-Update` | `MuseOps-PC2Worker-Isolated`, Password logon. The owner's old task stays Disabled as the zero-password rollback; never unregister it |
| Task triggers | As reference section 2 | Time trigger and boot trigger both repeat every 3 minutes, so the poller runs about twice per 3 minutes (the lock prevents overlap). Deferred |
| Task Scheduler history log | On | Off by default; turned on 2026-12-15 (`wevtutil sl Microsoft-Windows-TaskScheduler/Operational /e:true`, rollback `/e:false`) |
| Worker gate folder | Present: the worker reads the access-check status | None. No status file is written and the worker does not read a gate |
| Access check | Hourly while the owner is signed in | The same: Interactive logon, hourly and at sign-in. After a restart nothing checks until sign-in |
| Isolation list | Machine-local, applied | Machine-local, used for `-Verify` and the hourly check only. **Never `-Apply` the full list on PC2**: it writes an inheritable deny over the whole owner profile. One-time apply lists are small, with an ACL backup first |
| `-Verify` wording | | The PLAN shows "[worker can read]" for paths with no explicit deny entry. Those are closed by the ACL. The VERIFY line (effective access: 19 as required, 0 not) is the measure |
| Codex sandbox group | Not recorded here | None. Codex runs as the owner, so the isolation list does not limit it |
| Leftover profiles of deleted test accounts | | Two, with explicit worker denies (backup kept, nothing deleted) |
| Native modules | | Smart App Control can block unsigned ARM64 modules (.node, .pyd). Prefer pure JS or PowerShell tools |
| `-Update` | Adopts the legacy task (reference section 4) | Deletes the Drive config file: keep a copy and restore it. The installer runs the proof through the worker's own task (it writes `setup\probe.txt`, the next cycle runs the proof as the worker, then removes it). The same hook gives a fresh proof on demand |
| Installer fixtures | | An interrupted test run can leave `MuseOps-ZZTEST...` tasks behind (cleanup is backlog) |
| Remote access | Not recorded here | Tailscale starts only after the owner signs in, so no remote access after a restart until then. The worker does not need it |
| Local apps behind sign-in | Own ports, in the machine-local list | Three ports answer 307, 307, 403 (checked on loopback, WSL and tailnet addresses); the WSL VM shows 0 open ports |
| Owner session settings | Default mode bypassPermissions (owner decision) | Same. The PC2 copy of the permissions rule still says "never bypass": known drift until the owner re-pins |
| claude-config | Live clone | A live clone with local-only commits. Shared rules are copied from a separate clean clone of main, never synced or rebased in place |
| Tools not installed | | wrangler, vercel, codex CLIs |
| Worker layers | | Prompt: read-only file in `C:\ProgramData\MuseOps\<PC>`. MCP: board only, checked at every proof (`CLAUDE-MCP-ONLY-BOARD`). Permissions: review and dev jobs use a fixed tool list, never bypass |
| Process picture | | The worker is not resident: each cycle is a short tree (task host, shell, node, one Drive token step), about 7 seconds when idle |

Owner-side helpers on both machines (phone listener supervisor, tray apps) start at sign-in and belong to the owner, not the worker.
