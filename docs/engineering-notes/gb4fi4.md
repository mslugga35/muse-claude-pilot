# gb4fi4: a worker that dies while claiming no longer blocks the PC

**What happened (Dec 27, ET).** 9:29:27 PM: PC2's worker logged RUN_START for gb4fi4 and was gone one second later, before the claim was
recorded. Nothing was logged. Its lock stayed until 10:54 PM (85 minutes), while three tasks waited. 1 of 130 runs since Dec 26 ended this way.
PC1 had tried the same task at 7:29 PM: the sandbox answered ERROR after 12.6 minutes, the reason was saved nowhere, and PC1 then reported
QUEUE EMPTY "Waiting: none" three times, although the task was only waiting 6 hours for its retry.

**Cause.** Why the process died is NOT known. Ruled out by reproduction: 8 kinds of board trouble (closed, silent, half answers) all end in a
logged error. Task Scheduler says "code 0", but it says that for every run: conhost hides the real code (tested with `exit 5`).
Why it cost 85 minutes is known: a run without a process number counted as "may still live", also when nothing had been started yet.

**Changes.**
- `worker.js`: the run is marked `claiming` before the board call and unmarked right after the claim, before anything is started. `runGone`
  accepts that mark, so the next check (about 2 minutes) takes over. The dead owner is still checked first, by `acquireLock`. The try still counts, so
  a task that kills the worker is not run again at once. New log line CLAIMED; RUN_LOST says `while: claiming`.
- `worker.js`: a check that ends while it still waits for something logs CRASH. `run-worker.ps1`: node's real exit code is logged (NODE_EXIT)
  when it is not 0. Next time the cause is in the log.
- `lib.js`, `worker.js`: tasks that only wait for a retry are named with their time in the CHECK line and in the QUEUE EMPTY message.
- `exec-broker.js`: EXEC_RETRY_LATER carries the reason (plain words, 120 characters).

**Tests.** `dead-while-claiming.test.js`: a real worker process is killed in the claim, and one after the work was started (that lock must
stay). All 5 tests fail on 5556e8f.

**Left.** The cause of the death. A worker killed later, during a sandbox run, still waits for the full limit, on purpose: the sandbox may live on.
