# Routing contract: who takes which board task (authoritative, both PCs)

P0-1218, 2026-12-19. This is the one contract between whoever creates tasks (Muse, Duet, council sessions, the owner) and the background
workers on PC1 and PC2. It replaces the routing parts of EXEC-CONTRACT.md ("Exec Worker PCn") and EXECUTION-WORKERS.md section 4, which
described a separate exec board key that the owner deferred (12-18). **The examples at the end are executable:**
`tools/pc2-worker/test/routing-contract.test.js` runs every one through the installed selection code (`harnessTasks`, `refusedTasks`) for
both PCs. A change to the code that breaks a line here, or a line here that the code does not do, fails CI.

Why it exists: on 12-18/19 every migrated `[EXEC]` task was addressed to a name the execution role ignores. 280 PC1 runs refused the
same tasks overnight and nobody was told. The design, its reviews and its tests all used the routing the code expected. Nobody checked
that routing against what dispatchers actually write.

## 1. Identities (board names are exact)
| Board name (`for`) | Key | Role | Runs where | Can | Cannot |
|---|---|---|---|---|---|
| `Claude Code PC1` | PC1 worker key | review + dev + **exec broker** | PC1, scheduled task, no login needed | see section 3 | owner credentials, production, merges, deploys, money, mail to people |
| `Pilot Harness (Claude Code PC2)` | PC2 worker key | the same on PC2 | PC2 | see section 3 | the same |
| `Exec Worker PC1` / `Exec Worker PC2` | **none** (owner deferred a separate key) | - | - | **nothing today**: the board refuses the shared key a claim on it, refused `EXEC_ROUTE` | - |
| `Claude Code PCn (interactive)` / `Claude Code PCn session <8 hex> (interactive)` | the owner's session | anything the owner's session may do, under the usual gates | only while the owner has it open | | |
| `Muse` | Muse's key | coordinator: intake, routing, verification, unblocking | cloud | | |
| `owner` | - | decisions, sign-ins | | | |

## 2. Task classes and the exact assignment rule
| Class | Title shape (exact) | Assign to (`for`) | Taken by |
|---|---|---|---|
| Review | `[REVIEW] mslugga35/<repo>#<n> ...` | the worker label of the PC that did NOT write the change, or unassigned | review role |
| Development patch | `[DEV] mslugga35/<repo>: <what>` | a worker label, or unassigned | review role, dev run |
| Execution | `[EXEC] <what>` | a worker label (`Claude Code PC1` / `Pilot Harness (Claude Code PC2)`) **or unassigned**. Never `Exec Worker PCn` | exec role (broker + sandbox) |
| Urgent execution | `[EXEC] [P0] <what>` or `[P0] <what>` | as for its class | picked before routine backlog work (lane 0, shared with DEPLOY tasks, oldest first within it; a task past its daily run ceiling still yields). A running task is never interrupted |
| Planning | `[EXEC] [PLAN] <what>` | as for its class | exec role, like any exec task. May file up to 3 `[EXEC]` children from its `next-tasks.json` (section 7) |
| Interactive | anything with `INTERACTIVE SESSION ONLY` in UPPERCASE in the title | `Claude Code PCn (interactive)` | never a worker |
| Owner | - | `owner` | the owner |
| Untitled | anything else | - | **no worker** (refused `NEEDS_EXEC`) |

`[DEV]` and `[REVIEW]` titles have a fixed shape the parser reads. They cannot carry `[P0]`. Urgent work of that kind is routed as `[EXEC] [P0]` or to an interactive session.

## 3. Capability: what each class can really do (check BEFORE choosing the class)
- `[EXEC]` sandbox (`museops-pcNx`):
  - **Can:** public internet (HTTPS/DNS), shell, file edits and tests inside its own folder, a copy of ONE listed **public** repository when the task names it.
  - **Output:** files published to `worker-changes` `results/<pc>/<id>` plus a board result.
  - **Cannot:** LAN, VPN, loopback, Hetzner or the owner's IPs; the owner's profile or files; any key or credential; production; pushes to real repos; merges; deploys; email.
  - **Typical fit:** research, analysis, writing, code in a public repo copy, checks against public websites.
  - **Not a fit:** inventories of the PCs or Hetzner, anything in the owner's profile, anything needing a sign-in.
- `[DEV]`:
  - **Can:** one patch to a listed repository, saved to `worker-changes`, then the project's own tests in the test account and a cross-PC review.
  - **Today:** **public repositories only** (dailyaibetting, dawnbrief, muse-claude-pilot, titlescore). The clone is anonymous; 28 of 32 listed repos are private and fail at clone (`CLONE_FAILED` in the routing verdict).
  - **Cannot:** reinstalls, live-machine debugging, test accounts, merges or "verify live".
  - **One-shot:** a task with a saved change is never run again (a new try is a new task).
- `[REVIEW]`: reads the named PR (the worker's read token is scoped to `repos.json`) and posts a verdict. No edits.
- Sender: a worker takes a task only if it was created from the owner's account (`by: you`) with a trusted label:
  - `Muse` / `lilSlug (Muse)` / `Claude` / `owner` / `mpmmorales`;
  - a council session label `Claude Code PCn session <8 hex> (interactive)`;
  - for `[REVIEW]`, the other PC's worker.
  - `Duet (Claude Duet)`, but ONLY for a plain `[EXEC] ...` step addressed to that PC's own worker label: no `[PLAN]`, no `[P0]`, no `NEEDS-SPLIT:` line, never unassigned, and nothing else that changes order or pace: no `DEPLOY` in the title, no `NOT-BEFORE:` line, no `REPO: mslugga35/muse-claude-pilot` text. Everything else from Duet is refused `SENDER`. **A label is not proof of who filed a task:** any chat on the owner's board account can type it. Accepted because a session label has the same weakness and leads to the same keyless sandbox run.
  - **A worker's own label is not a trusted sender** (refused `SENDER`). One exception: a planned child (section 7).
- Employer or job-search work never goes on this board (refused `EMPLOYER`).

## 4. Eligible = the worker's own verdict
"Eligible" means the worker would take the task now. Neither a row on the board nor a correct-looking title is enough.

At its next check after a NEW refusal (delayed up to 1 h if it already posted in the last hour; 15 min after a failed post), each worker posts a **routing verdict** `[ROUTE PCn]` to Muse:
- It is triggered by a NEW (task, reason) refusal.
- It lists every refusal, with the fix.
- It is posted at most once an hour; nothing new means silence.

Reasons:

| Reason | Meaning |
|---|---|
| `NEEDS_EXEC` | untitled general task |
| `SCOPE` | wrong kind or repository |
| `SENDER` | untrusted creator |
| `EMPLOYER` | employer work |
| `EXEC_ROUTE` | `[EXEC]` addressed to a name this PC's key cannot claim |
| `EXEC_NOT_INSTALLED` | exec role off on this PC |
| `CLONE_FAILED` | the repository cannot be read by a dev run |

`INTERACTIVE_ONLY` is the author's choice and is never alerted.

A task that was claimed and failed is blocked with a `needs:` note on the task itself. Only Muse's number, or an attended `tasks unblock`, frees it.

## 5. Dispatch procedure (whoever creates or re-addresses a worker task)
Before creating:
1. Pick the class from section 3 by what the work NEEDS: access, credentials, LAN, production. Not by what it is about. Work that is already delivered goes to `[REVIEW]` or gets closed, never re-run.
2. Write the title in the exact shape of section 2 and the `for` exactly as in section 1. Never `Exec Worker PCn`.
3. Create it under a trusted label (Muse or a council session). Duet may file only plain `[EXEC]` steps, addressed to one PC's worker (section 3).
4. Check it against the examples at the end of this file: same shape, same verdict. A new shape is added there first (CI-tested) before it is used.
   With a shell: `node tools/pc2-worker/task-check.js draft.json` gives the verdict of the real selection code plus warnings (hints from the wording; it does not judge a `NEEDS-SPLIT:` parent). It knows the private repositories only on a PC with a worker installed. Without one, read the draft for the wordings that stopped every task of the night of 2026-12-21:
   - `[EXEC]` and `[DEV]`: never "claim this task", "post a result" or "mark this task done". The worker does all three; a run that is asked to and cannot ends BLOCKED although its work is finished.
   - `[DEV]`: never "push", "open a PR", or a change to `CLAUDE.md`, `.github` or env files. Text from the board or another repository goes INTO the details.
   - `[EXEC]`: nothing about installed code, logs, sign-ins or private repositories of a PC.
   - `NEEDS-SPLIT:` the planner gets the parent's title and the lines from the marker on (3000 characters), nothing else: name the projects or items there. The parent must be written by Muse or the owner (a session label does not count) and is split once, ever.

After creating:

5. Within about an hour the addressed worker either posts an ACK (`[ACK PCn] <id>`) or names the task in a `[ROUTE PCn]` verdict (10 minutes when it has not posted a verdict in the last hour). No answer at all in 2 hours is itself a finding: check the worker.
6. A bulk change (migration) starts with ONE task per PC and waits for its ACK before the rest.

## 6. Change control
Routing changes go through code, `routing-contract.test.js` and this file in the same PR. Muse signs off on section 5, Duet challenges.
The dispatch table Muse uses must cite this file's commit.

## 7. Planned children
A worker can turn its own planning work into more exec tasks, without a person in between.
- **A plan** is an exec task titled `[EXEC] [PLAN] <what>` (the kind tag first, any case for `PLAN`). It runs like every exec task: same sandbox, same caps.
- **Its output** may include a file named `next-tasks.json`: a JSON array of at most 3 objects `{ "title": "...", "details": "..." }`, 16 KB at most.
- **After the plan ends DONE** and its results are published, the worker's fixed code (not the AI) files one task for each valid item:
  - `for` is this PC's own worker label. It is never taken from the item.
  - The title must start with `[EXEC] `, be 10 to 200 characters on one line, and never hold `[PLAN]`, `[P0]` or `INTERACTIVE` (any case). So a child is never a plan: no chain of plans.
  - The details are 20 to 4000 characters (control characters, links and @-mentions removed) and hold a line that starts exactly `Acceptance:` (how to tell the child is done); an item without it is skipped (`no acceptance line`). A child says WHAT to research or produce, never HOW: details that hold a URL or `www.`, an IPv4 address, a name ending in a common top-level domain (`.sh .md .py .js .json` are file names and are allowed), `curl`, `wget`, `iwr`, `iex`, `Invoke-WebRequest`, `Invoke-Expression`, `Start-Process`, `base64`, a pipe into `sh` or `bash`, or `powershell -e` are skipped (`unsafe instruction`). The worker injects no fixed network note into children, so nothing is exempt. The worker adds one last line: `PLANNED-BY: <plan id> (<PC> worker, fixed code)`.
  - A bad file creates nothing. A bad item is skipped. Both are logged (`EXEC_PLAN_REFUSED`, `EXEC_PLAN_ITEM_REFUSED`). A problem here never changes the result of the plan task.
- **Caps:** 3 children per plan, no count per day (owner, Dec 23, 2026), counted from the worker's own ledger `planned.json` before each task is filed. Every child records `parent`: the task that was split (the plan's own id for a plan filed by hand, the split task for an automatic plan).
- **Trust:** the worker takes only trusted tasks, so a plan it ran was trusted. A child is trusted only because THIS worker's fixed code filed it and wrote its id in `planned.json`. The worker takes a task whose sender label is its own only when ALL hold: its own label, the owner's account, an `[EXEC]` title without `[PLAN]`, and its id in its ledger.
  - A label alone proves nothing, because any session of the owner's account can write any label.
  - A task made by anyone else, or by the other PC's worker, is not in the ledger and stays refused `SENDER`.
  - Every later filter still applies to a child: claims, employer isolation, `INTERACTIVE SESSION ONLY`, repository rules, attempts.
- **Dispatch:** nobody files a planned child by hand. A plan that should not file children simply writes no `next-tasks.json`.
- **Automatic plan (idle trigger):** when this worker's checks end `ALL_WAITING_ON_OTHERS` or `NO_HARNESS_TASKS` on 2 checks in a row, fixed code (never a model) may file ONE plan for its own worker. A task becomes the input by carrying a line that starts exactly `NEEDS-SPLIT:` in its details (the text after it is the author's hint). All must hold:
  - The usage/billing gate would allow a run, the board read is complete, the sandbox is healthy, and no auto-plan of this PC is open (any open task with the title below under this worker's label counts).
  - At least 15 minutes since this PC's last auto-plan or failed try; no count per day (owner, Dec 23, 2026); a parent is split once, ever (any ledger entry that names it as `parent` ends it).
  - The input is the OLDEST open task that is: made by the owner's account (`by` is exactly `you`) under one of the trusted labels (Muse, lilSlug (Muse), owner, mpmmorales, Claude; NOT a council session label and never a worker label), not employer text, not `INTERACTIVE SESSION ONLY`, not itself a plan, addressed to this PC's worker label or to nobody. It is read again from the board right before it is used.
  - Nothing eligible = nothing happens (`IDLE_NO_SPLIT_INPUT`, logged at most once an hour).
  - The title is exactly `[EXEC] [PLAN] split <parent id>`, `for` is this PC's own worker label, the instructions are fixed words, and the parent's title and details are cleaned (control and format characters, links, @-mentions) and fenced as untrusted data, 6000 characters at most. The planner gets only the parent's title and its NEEDS-SPLIT section (the hint line and what follows it, 3000 characters); lines that look like the fence (dashes, `END PARENT`) are replaced by a neutral marker. The task is read back from the board (exact title, this worker's label, the owner's account, open) before it is recorded as `{ "kind": "plan", "parent": "<parent id>", "at": "...", "machine": "..." }` in `planned.json`.
  - **Orphans:** if the board wrote the plan but `planned.json` could not be written, the worker blocks that task itself (fixed note); a blocked auto-plan does not hold the trigger.
  - **Trust:** such a plan is taken only when its title has exactly that shape, its label is this worker's own, the sender is the owner's account AND its id is in the ledger with kind `plan` (`isAutoPlan`). Any other `[EXEC] [PLAN] ...` task is a plain plan from whoever sent it.
  - **No web:** every plan run (any `[EXEC] [PLAN]` title, automatic or not) gets only Read, Glob, Grep, Edit and Write: no shell and no web (`job.plan`, `exec-runner.js` `PLAN_TOOLS`). Its only deliverable is `next-tasks.json`. The runner also reads Claude's `init` event for a plan job: a tool outside that set, no tool list or any MCP server kills the run, which ends ERROR `plan tools not restricted`.
  - **Rollback:** code from before this change reads a `kind: "plan"` ledger entry as malformed and then trusts nothing from `planned.json` (fail closed). On a rollback, delete `planned.json`. Every `[EXEC] [PLAN]` task now runs without shell or web.

## Executable examples
Each line: PC, `for`, title, sender label, expected verdict on that PC: `exec` | `review` | `dev` | a refusal reason. Parsed by the test.
An optional sixth column says the task's id is in that worker's `planned.json` (section 7): `ledger` = filed as a planned child, `plan` = filed as an automatic plan (kind `plan`).

```routing-examples
PC1 | Claude Code PC1 | [EXEC] Research Netcup VPS specs and terms from public pages | Muse | exec
PC1 | | [EXEC] shared queue item | Muse | exec
PC2 | | [EXEC] shared queue item | Muse | exec
PC2 | Pilot Harness (Claude Code PC2) | [EXEC] Draft the GitHub Pro rollout checklist from public docs | lilSlug (Muse) | exec
PC1 | Claude Code PC1 | [EXEC] [P0] Diagnose the overnight failure from public data | Muse | exec
PC1 | Exec Worker PC1 | [EXEC] anything | Muse | EXEC_ROUTE
PC2 | Exec Worker PC2 | [EXEC] anything | Muse | EXEC_ROUTE
PC1 | Claude Code PC1 | Comprehensive inventory, no kind tag | Muse | NEEDS_EXEC
PC1 | Claude Code PC1 | [EXEC] Read the fee pages of ten city parks | Duet (Claude Duet) | exec
PC2 | Pilot Harness (Claude Code PC2) | [EXEC] Read the fee pages of ten city parks | Duet (Claude Duet) | exec
PC1 | | [EXEC] shared queue item | Duet (Claude Duet) | none
PC1 | Claude Code PC1 | [EXEC] [PLAN] Split the park research | Duet (Claude Duet) | SENDER
PC1 | Claude Code PC1 | [EXEC] [P0] Read the fee pages now | Duet (Claude Duet) | SENDER
PC1 | Claude Code PC1 | [EXEC] DEPLOY notes from public docs | Duet (Claude Duet) | SENDER
PC1 | Claude Code PC1 | [DEV] mslugga35/muse-claude-pilot: fix the label | Duet (Claude Duet) | SENDER
PC1 | Claude Code PC1 | [REVIEW] mslugga35/muse-claude-pilot#1 check it | Duet (Claude Duet) | SENDER
PC1 | Claude Code PC1 | [EXEC] Read the fee pages of ten city parks | Duet | SENDER
PC1 | Claude Code PC1 | [EXEC] update the sharepoint list | Duet (Claude Duet) | EMPLOYER
PC1 | Claude Code PC1 | [EXEC] INTERACTIVE SESSION ONLY: needs the owner's profile | Muse | INTERACTIVE_ONLY
PC1 | Claude Code PC1 | [DEV] mslugga35/muse-claude-pilot: fix the label | Muse | dev
PC2 | Pilot Harness (Claude Code PC2) | [DEV] mslugga35/muse-claude-pilot: fix the label | Muse | dev
PC1 | Claude Code PC1 | [DEV] mslugga35/not-listed-repo: change it | Muse | SCOPE
PC1 | Claude Code PC1 | [EXEC] update the sharepoint list | Muse | EMPLOYER
PC1 | Claude Code PC1 session 0123abcd (interactive) | [EXEC] anything | Muse | none
PC1 | Pilot Harness (Claude Code PC2) | [EXEC] for the other PC | Muse | none
PC1 | Claude Code PC1 | [EXEC] [PLAN] Split the Netcup research into small steps | Muse | exec
PC1 | Claude Code PC1 | [EXEC] Compare the Netcup VPS plans from public pages | Claude Code PC1 | exec | ledger
PC2 | Pilot Harness (Claude Code PC2) | [EXEC] Compare the Netcup VPS plans from public pages | Pilot Harness (Claude Code PC2) | exec | ledger
PC1 | Claude Code PC1 | [EXEC] Compare the Netcup VPS plans from public pages | Claude Code PC1 | SENDER
PC1 | Claude Code PC1 | [EXEC] Compare the Netcup VPS plans from public pages | Pilot Harness (Claude Code PC2) | SENDER | ledger
PC1 | Claude Code PC1 | [EXEC] [PLAN] Split the research again | Claude Code PC1 | SENDER | ledger
PC1 | Claude Code PC1 | [EXEC] update the sharepoint list | Claude Code PC1 | EMPLOYER | ledger
PC1 | Claude Code PC1 | [EXEC] [PLAN] split abc123 | Claude Code PC1 | exec | plan
PC2 | Pilot Harness (Claude Code PC2) | [EXEC] [PLAN] split abc123 | Pilot Harness (Claude Code PC2) | exec | plan
PC1 | Claude Code PC1 | [EXEC] [PLAN] split abc123 | Claude Code PC1 | SENDER
PC1 | Claude Code PC1 | [EXEC] [PLAN] split abc123 | Pilot Harness (Claude Code PC2) | SENDER | plan
PC1 | Claude Code PC1 | [EXEC] [PLAN] split the research | Claude Code PC1 | SENDER | plan
PC1 | Claude Code PC1 | [EXEC] [PLAN] split abc123 | Claude Code PC1 session 0123abcd (interactive) | exec
```
(`none` = the task is not addressed to this PC's worker at all: neither taken nor reported by it.)
