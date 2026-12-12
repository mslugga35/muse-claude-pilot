# REVIEW.md: maintenance runner v2 (feat/maint-runner-v2)

**Risk tier: HIGH** (privileged automation, approvals). Matt approves the specific commit. Nothing here creates an account,
a task, an ACL or a key on any machine: that happens only when the owner runs `setup-runner.ps1` as admin.

v1 (PR #49 @ 39e898f) used its 3 review rounds; PC1's verdict hz2hbf asked for a redesign of the approval and retry layer.
DESIGN-v2.md section 9 maps every finding to the file and the test that close it.

## What to review, in this order
1. `approvals.js` + `trust.js`: the only approval decision. Every approval a signature by a pinned key? Author verified,
   excluded from reviews, distinct principals? Owner signature mandatory? Floors in code?
2. `verify-statement.ps1`: PC1's file; the only change is the two v2 fields `run_as` and `secrets` (diff against 469b53a).
3. `host.js`: the state machine. Is every failure typed? Is a finished step ever re-run? Can recovery be blocked by anything
   outside `secure\`? Is the step file the job can read always re-checked against the pristine bytes?
4. `executor.js` + `steptask.ps1`: is the step result Task Scheduler's record, not the job's? Exact-SID principal check?
5. `setup-runner.ps1`: owner key required, admin-only trust store, employer DENY ACEs, no remoting, no Claude configuration.

## Known limits (stated, not hidden)
- The production executor (`steptask.ps1`) is syntax- and unit-checked only; no test registers a real task. The first real
  run is the owner's setup verify step.
- A SYSTEM job (`run_as: "system"`) shares the host's account by nature; it is owner-signed privileged code. Evidence is still
  Task Scheduler's record plus a fresh verify launch.
- Reviewer key custody is procedural: a reviewer key must live only where its reviewer runs (DESIGN-v2.md section 3).
