# s1en79: board snapshot for sleeping chats (Dec 30, 2026)

- **Why:** a chat that has finished its turn does not see its next board task until its own timer runs, up to 30 minutes later. The stop and
  idle hooks (task n8y3qd) can wake it, but must hold no board key and make no network call. So they read one local file.
- **What:** after each board read the worker writes `<PC>-board/board-snapshot.json`, beside its config folder:
  `{ at, pause, tasks: [{ id, for, status, blocked, waiting, claimed_at?, lease_until? }] }`.
- **In the file:** open tasks addressed to one named chat, filed from the owner's account. Ids and states only: no title, text, note or link.
- **pause:** `none` only when the PAUSE file is absent and the usage gate has just said go. Otherwise the reason, for example `LIMIT_PAUSE`,
  `OVERAGE_GUARD` or `BILLING_STALE`. The hook treats everything except `none` as "the chat may stop".
- **No news:** a failed board read, a dry run or a check that finds another run going leaves the old file, which the hook ignores after 10
  minutes. Of 610 PC2 runs since Dec 29, 9 took longer than 8 minutes; the longest was 15.5. During those a chat may simply stop.
- **Off until the owner says yes:** without the `<PC>-board` folder nothing is written. That folder needs write rights for the worker account
  and read rights for the owner's chats: one rights change, the owner's decision. No installer in this change makes it.
- **Known limit:** a worker without work for an hour has a `BILLING_STALE` reading, so the hooks stay quiet then.
- **No `ready` field:** the worker cannot know it. A chat's own held tasks are therefore never handed back to it.
- **Test:** `tools/pc2-worker/test/board-snapshot.test.js`. Not tested: the real worker account, real folder rights, the hooks themselves.
- **Undo:** remove the folder (stops it at once), or revert the commit and reinstall the previous version.
- **Never `<PC>-status`:** that folder holds the sign-in gate's status (worker-identity.ps1). A worker that can write there could approve itself.
