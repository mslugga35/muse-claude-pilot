# pc1wrk: PC1 scheduled worker (machine profile)

| Field | Value |
|---|---|
| Project | muse-claude-pilot (`tools/pc2-worker`) |
| Completed | 2026-12-01 (code); install on PC1 is an owner step |
| Board task / posts | owner approval 2026-12-01 (chat); no board task |
| Muse review | pending |
| Commits / PR | branch `claude/pc1-worker-profile` |
| Deployment | not installed anywhere yet (PC2 `-Validate` only) |

## Requirement
Board tasks addressed to `Claude Code PC1` get worked without the owner opening a session. Cost: $0 beyond the Claude subscription (same caps). No overlap with PC2 and no duplicate execution.

## Root cause
The worker only knew PC2's names (`pilot harness (claude code pc2)`, `claude`, `claude code`, `pilot harness`), so PC1 tasks waited for an open interactive session.

## Solution
- `install-worker.ps1 -Machine PC1|PC2` (default PC2, so the existing install is unchanged) writes `pc2-worker\profile.json` (`{"machine":"PC1"}`) into the app folder at install time and names the task `MuseOps-PC1Worker` / `MuseOps-PC2Worker`.
- `worker.js` `readProfile()` reads that file (missing = PC2, unknown or unreadable = error, never a fallback). `lib.js` `MACHINE_PROFILES`: PC2 = the old four names; PC1 = `['claude code pc1']` only, plus `idleCheckPerDay: false` (one daily QUEUE EMPTY post is enough; PC2 makes it).
- `config.json` still cannot set `harnessNames`, `trusted*` or key fields, and the profile overrides config for its own fields.
- No duplicate execution: the two name lists are disjoint (test), so a task is matched by one machine only; each machine has a per-machine file lock for the whole run and `MultipleInstances IgnoreNew`.
- Crosswalk `tasks claim` was NOT added. The worker's key is the poller's read-only key (museclaudepilot only) and the `Crosswalk` class in `tools/wake-poller/poller.js` refuses anything but `peek` reads (`READ_ONLY_TOOLS`), so it cannot claim. Disjoint names + per-machine lock + IgnoreNew are the guarantee. Residual: if one task were ever addressed to both names, the interactive-session rule still applies (post IN PROGRESS first).

## Files, functions, APIs, integrations changed
`tools/pc2-worker/install-worker.ps1`, `lib.js` (`MACHINE_PROFILES`, `resolveProfile`), `worker.js` (`readProfile`, `loadCfg`, `checkOnce(profile)`), `test/profile.test.js`, `docs/runbooks/operations.md`.

## Database / configuration / infrastructure changes (before → after)
None on PC2. PC1: new Task Scheduler task `MuseOps-PC1Worker` once the owner runs the steps below.

## Decisions and reasoning
Install-time file instead of an env var or config key: nothing the worker reads at run time (config.json, board posts) can widen what it picks up.

## Tests (exact commands and results)
`npm test` in the repo root: 129 pass, 0 fail (6 new in `tools/pc2-worker/test/profile.test.js`). `install-worker.ps1 -Machine PC1 -Validate` and the default `-Validate` on PC2: registered disabled, read back, removed.

## Rollback
`Unregister-ScheduledTask -TaskName MuseOps-PC1Worker -Confirm:$false`, delete `%LOCALAPPDATA%\muse-ops-worker` on PC1. Revert the PR for the code.

## Owner steps, one time, on PC1 (PowerShell, normal non-Admin window, signed in to Claude Code on PC1)
No key is printed or stored in this repo. Do not paste any key into chat.
1. Get the code: `git -C C:\Users\mpmmo\muse-claude-pilot fetch origin` then `git -C C:\Users\mpmmo\muse-claude-pilot checkout origin/main` (after this PR is merged; use the PR branch before that). Adjust the path if the clone lives elsewhere.
2. Crosswalk key: the worker reads the SAME read-only key the wake poller uses, from `%LOCALAPPDATA%\muse-wake-poller\creds\crosswalk-key.xml` (DPAPI-encrypted, per Windows user). On PC1 create it with the poller's setup (it prompts with a hidden `Read-Host -AsSecureString`): `powershell -ExecutionPolicy Bypass -File C:\Users\mpmmo\muse-claude-pilot\tools\wake-poller\set-credentials.ps1`. Use a read-only Crosswalk key limited to museclaudepilot (crosswalk.to/keys). Do NOT install the wake poller task on PC1; only the key file is needed. `-Only crosswalk` skips the routine token (the worker does not use it).
3. Worker prompt (private, never committed): copy PC2's `%LOCALAPPDATA%\muse-ops-worker\worker-prompt.md` to the same path on PC1 (source copy: `ops/worker-prompt-v1.md`, git-excluded). Review it for PC2-only wording (it should address `Claude Code PC1`).
4. Check it first: `powershell -ExecutionPolicy Bypass -File C:\Users\mpmmo\muse-claude-pilot\tools\pc2-worker\install-worker.ps1 -Machine PC1 -Validate`
5. Install: `powershell -ExecutionPolicy Bypass -File C:\Users\mpmmo\muse-claude-pilot\tools\pc2-worker\install-worker.ps1 -Machine PC1`
6. Dry run (no Claude call): `powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\muse-ops-worker\app\run-worker.ps1" -DryRun`, then read `%LOCALAPPDATA%\muse-ops-worker\worker.log`.
7. Also sign in once: run `claude` interactively on PC1 so the headless runs use the owner's subscription.
Pause: create an empty file `%LOCALAPPDATA%\muse-ops-worker\PAUSE`. Uninstall: `Unregister-ScheduledTask -TaskName MuseOps-PC1Worker -Confirm:$false`.

## Known limitations / remaining work
Tasks must be addressed exactly `Claude Code PC1` (case-insensitive). The PC1 install is unverified until the owner runs the steps. Verify with one test task addressed to `Claude Code PC1` and check `RUN_START` shows `machine: PC1`.

## Lessons learned
Check the key's scope before promising an atomic claim: the worker's key is read-only by design.
