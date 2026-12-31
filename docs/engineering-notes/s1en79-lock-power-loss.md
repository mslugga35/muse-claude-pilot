# s1en79: worker lock after a power loss (Dec 30, 2026)

- **Seen:** PC1 lost power at about 4:11 PM ET. Afterwards `poller.lock/owner.json` held only zero bytes. The worker could not tell that the
  owner was dead and would have waited for the age limit, until about 5:35 PM. PC1's session moved the lock aside by hand at about 4:25 PM.
- **Cause:** the file was renamed into place before its content was on the disk.
- **Fix:** lock and state files are flushed before the rename (`writeFlushed`). A lock without a readable owner that is older than the last
  start of Windows, by 2 minutes, counts as dead (`lockDead`). `noOpenRun` must still agree, so a run that may be alive keeps the lock.
- **Kept on purpose:** if `state.json` is unreadable too, the worker waits for the age limit as before.
- **Test:** `tools/pc2-worker/test/lock-after-power-loss.test.js`. No real power loss was tried.
- **Undo:** revert the commit, reinstall the previous version.
