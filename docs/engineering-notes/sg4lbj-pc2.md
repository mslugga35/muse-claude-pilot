# sg4lbj (PC2 part): Sonnet 4.5 retirement swap

| Field | Value |
|---|---|
| Project | PC2 (MSLUGGA247) Claude configs and project code |
| Completed | 2026-11-30 00:45 ET |
| Board task / posts | task `sg4lbj`; reroute `gp4vgh`; RESULT on the board (reply to `gp4vgh`) |
| Muse review | pending |
| Commits / PR | this note only (branch notes/sg4lbj-pc2); config edits are outside any repo |
| Deployment | local PC2 files only |

## Requirement
Before Mon 2026-11-30, find every `claude-sonnet-4-5` / `sonnet-4.5` reference in PC2 Claude configs, project settings,
agent/routine definitions and marketplace pins, and swap it to `claude-sonnet-5-5`. Leave Opus and Haiku alone. Update
Claude Code 2.1.330 -> 2.1.332 if it doesn't disrupt work.

## Root cause
Model IDs were pinned in a few places before 5.5 shipped.

## Solution / files changed (before -> after)
| File | Before | After |
|---|---|---|
| `~/.claude/skills/15-scientific/markitdown/scripts/convert_with_ai.py` (default model + help text, 5 lines) | `anthropic/claude-sonnet-4.5` | `anthropic/claude-sonnet-5.5` |
| `~/.claude/skills/15-scientific/markitdown/SKILL.md.disabled`, `references/api_reference.md`, `assets/example_usage.md` | `claude-sonnet-4.5` | `claude-sonnet-5.5` |
Backups: same paths with `.bak-20261130`. The markitdown skill is disabled (SKILL.md.disabled), so nothing ran on the old ID.

## Checked, zero hits
`~/.claude/settings*.json`, agents, skills (other than above), scripts, hooks, commands, workflows, rules, config,
`plugins/known_marketplaces.json`, `installed_plugins.json`, every project `*/.claude/`, the PC2 worker and crosswalk
helper folders, and the environment (`CLAUDE_CODE_SUBAGENT_MODEL=claude-haiku-4-5`: Haiku, out of scope).

## Remaining hits, explained (not changed)
| Where | Why not changed |
|---|---|
| `discord-to-discord-forwarder-leaks/.github/workflows/claude-ci-fix.yml:71`, `claude-issue-automation.yml:48` (`claude-sonnet-4-5-20250929`) | CI workflow files in a repo idle since 2025-11-07 (forwarder retired). Editing CI and pushing master needs the owner (High tier). Effect if never fixed: those two Actions fail when triggered. |
| Third-party code: plugin marketplace copies, `claude_agent_sdk` and fastmcp in venvs, browser extensions | Vendor code, not our config; updated by their own releases. |
| Backups / retired folders (`AppData/Local/claude-backups`, `_retired`, `claude-config-*` snapshots, `.claude.pre-sync-*`, `.claude-pins`) | Archives; not loaded. |
| Worker run logs (`muse-ops-worker/runs/*.jsonl`) | Transcripts, not config. |

## Claude Code update
`claude --version` = 2.1.332 already on PC2. Nothing to do.

## Tests
`grep -rIl -i "sonnet-4-5|sonnet-4.5"` over the paths above after the edit: only the explained rows remain.

## Rollback
Copy each `.bak-20261130` back over its file.

## Known limitations
PC1 is separate (Claude PC1 owns it per `gp4vgh`).
