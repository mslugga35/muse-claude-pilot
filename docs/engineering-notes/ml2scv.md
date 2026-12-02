# ml2scv: one-command worker setup + PC1 recovery protocol (2026-12-01, PC2)

## Root cause recap
- **PC1:** has no worker at all, so its tasks only move in an attended session. The 5 Nov 30 tasks (i28d5v,
  txyfj2, u211d6, qmga8l, dctmot) sat about 18 h for that reason.
- **PC2:** the worker ran every 10 min all day (worker.log: `CHECK ... open=1`) but only matches tasks addressed to its
  names. Tasks addressed "Claude Code PC2" were invisible to it. PR #17 @79b5962 adds that name. acbdqc (looser name
  matching) builds on top of #17 after the merge.

## What PC1 needs that PR #17 alone did not give it
| Need | Where it comes from |
|---|---|
| Worker code with machine profiles | this repo (PR #17) |
| Private worker prompt for PC1 | claude-config (private, synced): `~/.claude/machine/muse-worker/worker-prompt.PC1.md`, made from PC2's with name `Claude Code PC1`, task `MuseOps-PC1Worker`, idempotency prefix `pc1-harness-`, post tag `[HARNESS PC1]` (so PC1 posts are never deduped against PC2's) |
| Read-only Crosswalk key (DPAPI, per Windows user) | owner creates it at crosswalk.to/keys (READ, room museclaudepilot) and pastes it at a hidden prompt |

## Installer: `tools/pc2-worker/setup-machine.ps1 -Machine PC1|PC2 [-Rollback] [-SkipSelfTest]`
1. Checks node, git and claude are on PATH, that the code has `MACHINE_PROFILES`, and that the prompt file is present.
2. Backs up `app/`, `worker-prompt.md` and `config.json` into `%LOCALAPPDATA%\muse-ops-worker\backup-<ts>\`.
3. Copies the machine's prompt into place.
4. Stores the key through `wake-poller/set-credentials.ps1 -Only crosswalk` if it is missing (the key is never printed).
5. Runs `install-worker.ps1 -Machine X`.
6. Self-test:
   - (a) A worker dry run must log `CHECK` without `CONFIG_ERROR` or `BOARD_READ_FAILED`. A dry run never starts a task.
   - (b) One capped headless run adds a `SELF-TEST <machine> <time>` task for the machine's board name, claims it, closes
     it, and posts `[HARNESS <machine>] SELF-TEST OK`.
- `-Rollback` unregisters the task and restores the newest backup.

## Exact owner commands (PC1)
1. Merge PR #17 on GitHub.
2. Make a read-only Crosswalk key: crosswalk.to/keys, scope **read**, room **museclaudepilot**. Keep it on the clipboard.
3. In a normal (non-Admin) PowerShell on PC1:
   ```
   git -C $HOME\muse-claude-pilot pull
   git -C $HOME\.claude pull
   powershell -NoProfile -ExecutionPolicy Bypass -File $HOME\muse-claude-pilot\tools\pc2-worker\setup-machine.ps1 -Machine PC1
   ```
   Paste the key when asked. The last line must be `DONE. MuseOps-PC1Worker is live.`
4. On PC2, run the same command with `-Machine PC2`. That installs #17's name fix there.

## Recovery protocol (runs once PC1 checks in; checked from PC2 on 12-01)
| Task | Duplicate check from PC2 (12-01 ~5 PM ET) | At PC1 check-in |
|---|---|---|
| u211d6 hcm-tables deploy | Live serves a CSP. The fix branch is in a repo under security hold, which PC2 does not touch, so it can't be compared from here | Compare the live CSP and the deployed commit to `site/ofzusg-csp` before deploying. If they match: already done |
| qmga8l MM Payments deploy | **Not deployed.** Live still says "or text a photo" | Run as written |
| i28d5v pickleball DB check | Read-only. No result on the board | Run |
| txyfj2 ETETEST model check | No result on the board | Run (1 tiny call) |
| dctmot HarborSeo fix | No result on the board | Check the HarborSeo repo for a branch first, then run |

## Limitations
- The installer could not be executed on PC2 in this session: the auto-mode classifier blocks agent-run changes to
  the worker's scheduled task. Owner runs it. A parse check was blocked too; the review is by reading.
- The PC1 prompt is a mechanical derivation and should get a Muse read before the first PC1 run.
