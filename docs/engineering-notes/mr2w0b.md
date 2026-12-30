# mr2w0b: a later board page without an "open" list was thrown away

**Seen:** Dec 30, 2026, 7:59 to 8:08 AM ET. PC2's worker logged `ALL_WAITING_ON_OTHERS` although `ei1h9s` was open for it. The board had
222 open tasks, so the worker had to read more than one page.

**Cause:** the board leaves a list out when it is empty. Checked live: the page at cursor 200 held only `waiting`. `readMoreTasks` required
`open` on every page, so it dropped such a page and stopped paging: the pages after it were lost too.

**Fix:** a page counts when it has at least one of `for_you`, `open` and `waiting`, and each one present is a list. Anything else (an error, a
wrong type) still ends the read and leaves the board marked as partial. Waiting tasks are still not taken.

**Same mistake elsewhere:** the two other callers of `taskPage` in `wake-poller/poller.js` already allow a missing list.

**Tests:** one new test (fails on the old line) and three more malformed answers in the existing one.

**Install:** not part of the merge. Matt installs on each PC. Until then, name an open step in a board post as `[TASK <id>]`.
