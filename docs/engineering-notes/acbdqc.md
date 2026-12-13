# acbdqc: the worker no longer needs a letter-perfect assignee name

| Field | Value |
|---|---|
| Project | muse-claude-pilot, `tools/pc2-worker` |
| Completed | 2026-12-04 (development complete; review pending) |
| Board task / posts | task `acbdqc`; first contact `m62m9a`; IN PROGRESS `nph1t0` |
| Muse review | pending |
| Commits / PR | branch `feat/worker-forgiving-names` |
| Deployment | not deployed. Takes effect only after merge and a worker reinstall on each PC |

## Requirement
Owner, 2026-12-01: one shared list of accepted names per machine, a forgiving match, a hard rule that a task naming the
other machine is never claimed, and a visible note when a name is not on the list.

## Root cause
`lib.js` compared the assignee with a short list of exact strings. Any other spelling ("CC PC2", "Claude Code (PC2)") was
dropped with no log line, so the task sat unseen.

## Solution
- **Shared config:** `tools/pc2-worker/harness-names.json`. The worker reads it, and Muse reads the same file on GitHub
  before addressing a task. Address tasks to the `preferred` name. There is no second copy that could drift.
- **Matching rule (`names.js`):** case, punctuation and extra words are ignored, and "PC 2", "PC-2" and "PC2" are the same
  tag. First, if the name mentions any other machine (PC1 when this is PC2, MSLUGGA35, "PC1/PC2", "PC1/2"), it is never
  claimed. Otherwise a name on the list is claimed, and so is any name with this machine's tag. A name without a tag is
  claimed only if it is on the list.
- **Safety net:** a name that has this machine's tag but no known worker word ("PC2 dev box") is claimed, and the run
  first posts a one-line `[HARNESS] NAME NOTE <task>` for Muse. The worker's own board key is read-only, so the run it
  starts writes the note. The assignee text is never put in the prompt or on the command line.
- **Logging:** every non-exact claim is in `worker.log` on `RUN_START` as `named: { match, for }`.

## Files, functions, APIs, integrations changed
- New: `harness-names.json`, `names.js` (`machineTags`, `matchName`, `isOurs`), `test/names.test.js`.
- `lib.js`: `harnessTasks`, `refusedTasks`, `decideRun`, `runPrompt`, `boardSkip`; new `elsewhereTasks`. `worker.js`: logging, prompt flag.
- `install-worker.ps1`: copies the two new files.

## Database / configuration / infrastructure changes (before → after)
None. The trust filter (who may add tasks) is unchanged and still applies to every match.

## Decisions and reasoning
- **"CC Engineer" is not a PC2 name.** The task lists it as a variant, but on this board it is the cloud engineer. Claiming
  it would start the same job twice. "CC Engineer (PC2)" is claimed. Asked in `m62m9a`, no answer yet.
- **Names of other agents on the same PC are not claimed** ("Claude Code PC2 session … (interactive)", "Codex (PC2)").
  This is an exception to the safety net: claiming them would collide with a live session. They are logged as `elsewhere`
  on each idle check, so they do not disappear.
- "Claude Code (PC1/PC2)" is claimed by neither PC, per the hard rule. One such task is open today (`k3thhv`).

## Tests (exact commands and results)
- `npm test` on PC2: 256 pass, 0 fail. `node --test tools/pc2-worker/test/names.test.js`: 66 pass, 0 fail.
- Mutations: other-machine rule removed, 20 fail; other-agent rule removed, 5 fail; own-tag requirement removed, 8 fail.
- Codex review round 1: 4 MEDIUM findings, all fixed with a regression test. C1: "P.C.1" slipped past the other-machine rule.
  C2: a plain number after the tag ("PC2 2026") dropped the task. C3: a malformed assignee could stop the whole check (old
  bug). C4: a name note containing "DONE" could be read as a task status.
- Codex round 2 (diff only): C3 and C4 confirmed fixed; 2 MEDIUM findings on the new parser. "PC2-1" was claimed by PC2, and
  "PC2 and 1st shift" was dropped. Both fixed with tests. Not changed: "PC2nd shift" counts as naming PC2, because
  requiring an end boundary there would let "PC1PC2" past the other-machine rule.
- Codex round 3 (last, the review cap): round 2 fixes confirmed; 1 MEDIUM left OPEN, see Known limitations.
- The installer's file layout, copied to a temp folder, loads. `install-worker.ps1` parses with 0 errors. The installer was
  not run.

## Rollback
Revert the commit and reinstall the worker. No state or data format changed.

## Known limitations / remaining work
- **Open finding (Codex round 3, MEDIUM):** "PC2/1PC2" is claimed by PC2 although it also mentions PC1. PC1 does not claim
  it, so nothing runs twice. Not fixed: the 3-round cap was reached and no real task name looks like this. All three rounds
  found gaps in reading free text, so the dependable fix is to address tasks to the `preferred` name.
- `feat/worker-smart-scheduling` (PR #32) edits the same files; whichever merges second needs a small rebase.
- After merge: a DEPLOY task to reinstall the worker on PC2, and on PC1 when its worker is installed. Until then Muse keeps
  using the exact name.

## Lessons learned
A filter that drops items must log what it dropped.
