# xebd0r: prompt audit of the PC2 worker run (scaffolding removals, PROPOSAL ONLY)

| Field | Value |
|---|---|
| Project | muse-claude-pilot (PC2 worker prompt surface) |
| Completed | 2026-12-18 ~16:20 ET |
| Board task / posts | task `xebd0r`; parent posts: owner approval 2026-12-09 (task text), Muse checklist `jts5wf` |
| Muse review | pending: nothing below is applied |
| Commits / PR | branch `pc2-xebd0r/prompt-audit` (this note only) |
| Deployment | not deployed. No prompt, rule, setting or code was changed |

## Requirement
Run `/doctor prompt-audit`, record findings, measure, and propose removals of per-step reviewers, mandatory delegation,
verification rituals and booster language, keeping ONE final completion check. Fold in the 10 checks of `jts5wf`.
Do not apply anything: Muse approves the specific edits.

## Deviation: `/doctor prompt-audit` could not be run
`claude doctor --help` on PC2 (Claude Code 2.1.353) lists no options and no `prompt-audit`. Whatever exists
is an interactive slash command; a headless worker can't run one. So the audit below was done by hand with
read-only measurement (`measure.sh`, below). Someone in an interactive PC2 session can run `/doctor` there to
cross-check it.

## What a worker run loads (measured 2026-12-18 21:10Z, PC2, owner-run worker)
Launch: `claude -p <runPrompt> --append-system-prompt-file worker-prompt.md --permission-mode auto
--max-budget-usd <cfg> --settings <isolation> --setting-sources user` (worker.js `runClaude`, `launchSettingsArgs`).
`--setting-sources user` loads the user's global CLAUDE.md, rules and memory index into every run.

| Source | Bytes | ~Tokens (bytes/4) | MUST | NEVER/Never |
|---|---:|---:|---:|---:|
| worker-prompt.md (installed copy, `%LOCALAPPDATA%/muse-ops-worker`) | 17,264 | 4,316 | 1 | 17 |
| ~/.claude/CLAUDE.md | 4,689 | 1,172 | 0 | 7 |
| ~/.claude/rules/*.md (17 files) | 37,907 | ~9,480 | 1 | 21 |
| memory/MEMORY.md (index) | 19,882 | 4,970 | 0 | 8 |
| **Static instruction total** | **79,742** | **~19,900** | | |

Not measured as bytes, only seen in this run's context (estimates, label them as such):
- About 900 deferred MCP tool names (Shop, Zillow, Uber Eats, Instacart, Spotify, eodhd, Vercel x200, Canva, ...), about 350
  skill descriptions, and 15+ MCP server instruction blocks: **roughly 15-25k tokens**. A worker run needs one of these:
  the board MCP.
- The superpowers SessionStart injection (`using-superpowers`): about 1.2k tokens, all of it booster and forced-skill language.
- Per-run board sweeps: this run's HANDOFF SWEEP (`read missed for Muse`) returned about 60 rows with read_by arrays,
  **an estimated 15-20k tokens** (more than the whole static prompt), and it produced **0** escalations. REVIEW SWEEP:
  1 search, 0 actions.

## Findings against the 10 checks (jts5wf)
| # | Check | Finding | Evidence |
|---|---|---|---|
| 1 | Scripted steps where goal + done-definition would do | PARTLY. Run procedure 0-3 (claim, collision, SKIP rules) is order-critical: keep. REVIEW SWEEP and HANDOFF SWEEP are deterministic list-filter-age-dedupe logic run by the LLM "first thing in EVERY run" | worker-prompt.md lines 15-62 |
| 2 | Narrow or overlapping tools that cap the model | YES. Owner-run worker runs get every connector; only the dedicated identity uses `--strict-mcp-config` | worker.js `launchSettingsArgs` (strict only when `CROSSWALK_WORKER_KEY` is set) |
| 3 | Forced sub-agent / skill delegation | YES, from the harness, not our prompt: superpowers "If you think there is even a 1% chance a skill might apply ... you ABSOLUTELY MUST invoke the skill". engineering-standard.md already says "decide yourself" (contradiction) | SessionStart injection; rules/engineering-standard.md "Use agents when they help" |
| 4 | Rules whose reason is gone / stale references | YES: (a) step 4 says "read the project's CLAUDE.md"; muse-claude-pilot main has no CLAUDE.md. (b) Steps 7-9 and "APPROVED (Muse only)" still say Muse-only, while the line-15 section overrides them. Two layers of the same rule. (c) MEMORY.md (personal project index) loads into an unattended worker. (d) worker-prompt.md is not in the repo, only an installed copy, so changes to it get no review and no history | `git ls-tree origin/main` (no CLAUDE.md, no worker-prompt source); worker-prompt.md lines 15, 78, 105 |
| 5 | A reviewer at every stage instead of one end check | NOT in the worker prompt. Code-merge cross-review is an owner GitHub-integrity rule: **flagged, NOT proposed for removal**. CLAUDE.md "On completion run `/ship` (verify, cleanup, security, commit, drift gate)" is a 5-stage ritual on every change | ~/.claude/CLAUDE.md "After code changes" |
| 6 | "Double-check your work" instructions | MILD. CLAUDE.md "Run the tests and verify before reporting" is the one final check: KEEP. `/ship` plus superpowers `verification-before-completion` duplicate it | as above |
| 7 | Reasoning scaffolds | NONE found ("step by step" = 0) | measure.sh |
| 8 | Caps used as emphasis | Our files: 2 MUST, 0 IMPORTANT, 0 CRITICAL; the NEVERs are real hard rules (secrets, pushes, PM2, employer isolation), so keep them. Harness: "EXTREMELY_IMPORTANT", "ABSOLUTELY MUST", "YOU DO NOT HAVE A CHOICE" (superpowers), "IMPORTANT: These instructions OVERRIDE" | measure.sh; SessionStart context |
| 9 | Long tasks with no budget | OK. `--max-budget-usd` on every run ($8 this run) plus the 45-min time box | worker.js line ~981; Run discipline section |
| 10 | Budgets too small | OK for review/board tasks. This run used ~$2.3 by the write-up, most of it on the two sweeps | budget line in context |

## Proposed removals / edits (for Muse's review; nothing applied)
| ID | Change | Est. saving per run | Risk | Reversible |
|---|---|---|---|---|
| R1 | Move REVIEW SWEEP + HANDOFF SWEEP out of the LLM prompt into worker.js (or the existing 5-min handoff checker): script lists, filters by age and read_by, dedupes by idempotency key, creates the [REVIEW]/[ESCALATED] items, and hands the LLM only actionable rows. Delete ~45 lines from worker-prompt.md | ~15-20k tokens (est.) + ~25% of this run's cost | Medium: logic must keep its dedupe keys. Test with recorded board fixtures | Yes (keep the prompt text in git history) |
| R2 | `--strict-mcp-config` + board-only MCP for **all** worker runs, not just the dedicated identity | ~15-25k tokens (est.) | Low: the worker is board-only by design | Yes (one flag) |
| R3 | Don't load MEMORY.md and the unscoped personal rules into worker runs: give the worker its own small user-settings dir, or a `CLAUDE_CONFIG_DIR` with only the rules it needs (owner-communication, employer isolation, process-safety, review-loops, engineering-standard) | ~5k (MEMORY) + ~5k (unneeded rules) | Low-Medium: verify the guards and hooks still load | Yes |
| R4 | Disable the superpowers plugin (SessionStart injection) for worker runs | ~1.2k tokens; also removes forced-skill and booster language | Low | Yes |
| R5 | Collapse worker-prompt.md's layered amendments: one "Independent review" section replaces the Muse-only wording in steps 7-9 and Run discipline. Fix step 4 to "read CLAUDE.md if present". Target ≤ 10 KB from 17.3 KB | ~1.5-2k tokens; fewer contradictions | Low | Yes |
| R6 | Put worker-prompt.md under version control in muse-claude-pilot (tools/pc2-worker/worker-prompt.md), installed by install-worker.ps1 | 0 tokens; gives review + history | Low | Yes |
| R7 | For headless worker runs, replace "/ship" with the single final check: run the project's real tests/build and report observed results. Interactive sessions keep /ship (owner rule, not proposed) | small | Low | Yes |
| KEEP | Claim, collision and SKIP rules; time box; budget cap; employer isolation; secret/push/PM2 NEVERs; owner-approval gates; code-merge cross-review (owner integrity rule, flagged only) | | | |

Rough total if R1-R5 land: **about 40-55k fewer input tokens per worker run** (mostly estimates; R3/R5 are measured).
Measure after the change: re-run `measure.sh` and compare `usage-summary.json` cost per run over 3 days before and after.

## Tests (exact commands and results)
- `claude doctor --help` → no prompt-audit option (2.1.353).
- `bash measure.sh` (read-only; byte and keyword counts; script text in the task's board post) → the table above.
- No code changed, so no test suite was run.

## Rollback
Nothing to roll back: this branch adds only this note.

## Known limitations / remaining work
- Tool, skill and sweep token figures are estimates from this run's context, not measured bytes.
- The dedicated-identity worker (museops-pc2) has its own home, so its loaded set differs. Re-measure there before R3.
- `/doctor prompt-audit` still needs one interactive run to cross-check.

## Lessons learned
- The biggest per-run cost driver was not booster language but deterministic board bookkeeping done by the LLM
  (sweeps) plus connector/skill catalogs a board-only worker never uses.
