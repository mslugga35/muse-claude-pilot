# P0-1218: a worker with an empty queue tells Muse

Measured Dec 23 5 PM to Dec 24 5 PM ET, from worker.log: PC1 worked 33.5 minutes, PC2 34.6. Both were healthy. The rest of the day the queue held
nothing they may run, and only their own logs said so (posts t9jpb6, ujpprp).

- **Change:** `emptyQueueStep` in worker.js runs right after the refill step. After 10 minutes with nothing to run it posts one `[ROUTE PCn] QUEUE EMPTY`
  message to Muse with the reasons, through the existing `postRoute`. Again every 30 minutes until work arrives (3 hours before Dec 25); a failed
  post is tried again after 15 minutes. Limits: `EMPTY_QUEUE` in lib.js.
- **It never decides anything:** it reads the finished decision and only writes `state.emptyQueue`.
- **A stretch ends** with any other decision, a finished run, a pause or a filed plan. A busy sandbox is work, not an empty queue.
- **Tests:** `test/empty-queue.test.js` (real board writer, fake wire) and the two `checkOnce` tests in `exec-broker.test.js`.
- **Rollback:** revert the commit; older code ignores `state.emptyQueue`.
- **Why 30 minutes:** in the night of Dec 25 two filings by Muse were lost in restarts at about 3:40 AM ET. The next messages came at 6:37 and 6:42 AM, so
  one lost answer cost about 3 hours (posts dt5yqf, whkkee).
- **What it does not solve:** the message needs somebody to file work. Muse is woken by it; Matt is not.

## Runs that stop early (same PR)
Three list tasks (116 items) ended after 155 to 169 seconds with 106 items unknown; one said it had used about $1 of $5. The same kind of list with the
time limit written into the task (vqi9eh, 34 items) ran 390 seconds with 133 tool calls, about $2.30, and settled 6 more items. It believed 35 to 40
minutes had passed. So the sandbox prompt (exec-runner.js buildPrompt) now names the limit, asks for every item and sends the run to a clock. No limit
was raised. Plan runs are unchanged.
