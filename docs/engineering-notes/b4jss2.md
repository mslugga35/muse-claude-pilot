# b4jss2 — one copy-and-paste owner runbook per PC (2026-12-01)

**Task:** b4jss2 (museclaudepilot), owner direction Dec 1 relayed by Muse. Risk tier: Low (docs + a one-line script fix
behind an owner-run installer).

## What was asked
One runbook per machine (PC1, PC2) holding every owner command and click, in order, each paste-ready with what it
does and what success looks like. The PR #17 installer commands must be parse-checked on PC2 first.

## Root cause found while proving the installer
`tools/pc2-worker/setup-machine.ps1` @762f1e8 did not parse. Line 82 had `"... SELF-TEST OK $stamp: can add ..."`
inside a double-quoted string; PowerShell reads `$stamp:` as a scope-qualified variable (`$scope:name`) and rejects
the file. The owner's one command would have failed before step 1. The ml2scv RESULT (v2ifgr) said the installer was
never executed or parse-checked; this is what that gap hid.

## Fix
- `${stamp}:` on line 82 (one character pair).
- Regression test `tools/pc2-worker/test/ps1-parse.test.js`: parses every `tools/**/*.ps1` with pwsh (CI
  ubuntu-latest) or Windows PowerShell; skips only if neither exists.

## Tests
- `npm test` in the PR #17 worktree: 130/130 pass (129 before + the new parse test).
- The new test FAILS on the old line 82 (stash proof): `setup-machine.ps1:82: Variable reference is not valid ...`.
- PowerShell 5.1 parser (`[Parser]::ParseFile`) on PC2: setup-machine.ps1 0 errors after the fix; install-worker.ps1
  0 errors.

## Not done / limitations
- The installer was parse-checked, not executed, on PC2 (agent changes to the scheduled worker are owner steps).
- Caveman 5.1.0 `--help` lists no uninstall verb; the runbook's undo is restoring the settings.json backup
  (`settings.json.pre-caveman-20261201`) and `npm uninstall -g @caveman-ai/cli`.
- Runbooks live only as board files (files/runbooks/RUNBOOK-PC1.md, RUNBOOK-PC2.md), not in this public repo.

## Rollback
Revert the fix commit on `claude/pc1-worker-profile`.

## Lesson
Any PowerShell file an owner is asked to paste-run gets a parser check in CI. Added as the regression test above.
