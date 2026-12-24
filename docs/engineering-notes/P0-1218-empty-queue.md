# P0-1218: a worker with an empty queue tells Muse

Measured Dec 23 5 PM to Dec 24 5 PM ET, from worker.log: PC1 worked 33.5 minutes, PC2 34.6. Both were healthy. The rest of the day the queue held
nothing they may run, and only their own logs said so (posts t9jpb6, ujpprp).

- **Change:** `emptyQueueStep` in worker.js runs right after the refill step. After 10 minutes with nothing to run it posts one `[ROUTE PCn] QUEUE EMPTY`
  message to Muse with the reasons, through the existing `postRoute`. Once per stretch, again every 3 hours, never twice within 30 minutes; a failed
  post is tried again after 15 minutes. Limits: `EMPTY_QUEUE` in lib.js.
- **It never decides anything:** it reads the finished decision and only writes `state.emptyQueue`.
- **A stretch ends** with any other decision, a finished run, a pause or a filed plan. A busy sandbox is work, not an empty queue.
- **Tests:** `test/empty-queue.test.js` (real board writer, fake wire) and the two `checkOnce` tests in `exec-broker.test.js`.
- **Rollback:** revert the commit; older code ignores `state.emptyQueue`.
- **What it does not solve:** the message needs somebody to file work. Muse is woken by it; Matt is not.
