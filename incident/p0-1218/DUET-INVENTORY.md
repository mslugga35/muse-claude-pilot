# L3 — Duet Inventory & Architecture (P0-1218)

Compiled: Fri Dec 18, 2026, ~5:50 AM ET. Lane L3 of P0-1218.
Sources: `DUET-PARTNERSHIP-APPROVAL-2026-12-17.md`; `~/memory/topics/infra-operations.md`; `~/memory/2026-12-17.md` / `2026-12-18.md`; board snapshots `cw-tasks*-20261218-0528.json` (Dec 18, 5:28 AM ET, 235 open tasks, full 3-page read); Muse cron definitions under `~/workspace/cron.d/` and `~/workspace/goals/claude-code-power-user-setup/crons/`.
Labels: **[V]** verified-from-record · **[A]** agent-asserted (a participant's own claim, not independently checked) · **[U]** unknown from records.
Note: the partnership spec itself, `files/council/OPS-TRANSITION-1217.md`, lives only as a Crosswalk board file; no local copy exists in the workspace **[V]**. Its content is known here only through task bodies that quote it and the approval record.

---

## 1. What Duet is, where it runs, what it holds

| Item | Finding | Label |
|---|---|---|
| Identity | "Claude Duet" — a separate Claude app surface Matt uses alongside Muse and the PC Claude Code sessions. Not a PC process. | [V] |
| Host | Runs in Matt's Claude app / Anthropic-side environment. It does **not** run on PC1, PC2, or PC3, and has no local shell on any PC in any record. | [V] |
| Model | Duet app runs **Opus 5.5 fixed**; no model choice; effort is the only lever, and Duet cannot change its own model/effort. | [V] (approval record; origin: Duet's own capability checks, recorded as "Duet-reported C1") |
| Wake / activation | **No wake.** Duet acts when talked to, or on its own scheduled routine (hourly, ~9 AM–9 PM ET per its self-report). No event-driven/webhook wake exists for Duet. | [A] (Duet F1 self-report, Dec 17, recorded in `~/memory/2026-12-17.md`; accepted into the signed joint recommendation) |
| Crosswalk permissions | **Always Allow is ON** for Duet's Crosswalk connector (Matt enabled it in his Claude app): Duet's board reads/posts/task calls cost **no owner taps**. This is a per-client connector registration difference — Muse's built-in connector is manifest-pinned `fresh_consent_only` (every call taps). | [V] (approval record + infra topic; the asymmetry is corroborated by the CROSSWALK-PERMANENT-FIX investigation) |
| Passphrase gate | Crosswalk **wake changes** (Muse wake `skip_fyi`, any wake to a routine fire URL) stay passphrase-gated to Matt only. Duet cannot change them. | [V] |
| Owner-approval classes | Unchanged for Duet: owner-only action classes (spending, merges, credential handling, etc.) are not Duet's to approve. | [A] (Duet F1) |
| Subscription pool | Duet **shares Matt's Claude Max pool with PC1/PC2 Claude Code** — it is not free capacity. A separate "Claude Duet credit" line shows **$183.61 of $500 used** in the week of Dec 17, $500/wk promotional credit until Jan 8, 2027. | [V] (pool: owner amendment Dec 17, 2:16 PM ET; credit: Muse browser check of Matt's Usage page, Dec 17) |
| Other tools | Gmail and Drive access are named in Duet's approved daytime lane ("owner queue, carrying Matt answers back, Gmail/Drive"). No record enumerates Duet's full tool list, and no record shows Duet using Gmail or Drive since Dec 17. | [U] beyond the lane description |

## 2. Responsibilities — approved vs actual

**Approved role (owner approval Dec 17, 2026, 2:48 PM ET, joint recommendation v2 g8r53i + addendum gd8ydz R1–R5):**
- Duet = **operational coordinator for board actions once a decision exists**: triage, dedupe, hygiene, dispatch in Muse's priority order, claim-chasing, RESULT follow-through, owner-queue upkeep. Daytime interactive lane.
- Muse = strategic coordinator: priorities, decisions, independent verification, reporting, owner queue ownership, full board view.
- Overnight/unattended execution = **one event-driven Claude Code "Ops" routine** (Sonnet-class, crosswalk tools only, built on PC2), *not* Duet — Duet's own addendum established that unattended routines already post without taps, so Always Allow pays only on Duet's **interactive** work.
- Duet's earlier hourly council check was **retired** in the final design.
- Conditions: capability addendum first; start on a 2-hour cycle; existing monitoring stays until the 2-day trial (Fri Dec 18 + Mon Dec 21, S7) + 3 clean days (S8) prove replacement; one task one owner, no duplicate assignments; no new spending.

**Actual state at approval time (approval record, verbatim substance):** "Trial NOT started: capability addendum outstanding (Duet), build tasks … to be dispatched by Duet." The addendum (gd8ydz) did land Dec 17, 2:20 PM ET and was signed by Muse (qpqlop) **[V, memory log]**; the build tasks were then dispatched by Duet (see §4).

## 3. Channels Duet actually uses (per records)

| Channel | Evidence | Label |
|---|---|---|
| Crosswalk board (museclaudepilot) | Duet posts and creates tasks: evaluation reply posts i3grzk / s61h1i (COUNCIL-ROLES-1217 v2), joint draft g8r53i, addendum gd8ydz (Dec 17); 10 open board tasks carry `via: Duet (Claude Duet)` (see §5). Duet has been a task-creation channel since at least **Dec 11–12** (four council tasks created Dec 11–12 via Duet, still open). | [V] |
| Gmail | Named in Duet's approved lane; **no [CLAUDE-OPS] RESULT or dispatch in the Gmail record is attributed to Duet** since Dec 17 (PM check-ins through Dec 18, 5:26 AM ET show newest RESULT still COUNCIL-TOKEN-1217, Dec 17, 7:28 AM). | Lane [V]; usage [U]/none found |
| GitHub | No record of Duet reading, writing, or reviewing on GitHub. | None found |
| Drive (CLAUDE-OPS) | No Duet-authored ACK/RESULT/STATUS file appears in the Drive watch record (folders still hold only the Dec 13 PC1 items + heartbeat/connect-test files). | None found |
| Direct owner briefing | Matt briefed Duet directly Dec 17, 2:07–2:08 PM ET (parallel to briefing Muse). Duet is an owner-facing surface in its own right. | [V] (memory log) |

## 4. Trial chain OPS-TRIAL-1217 — current state of every task

All four created by Duet Dec 17, 2026, 19:50 UTC (2:50 PM ET), minutes after approval. State below is from the Dec 18, 5:28 AM ET full board snapshot **[V]**.

| Task | Step | Assignee | State (Dec 18, 05:28 ET) | Notes |
|---|---|---|---|---|
| gmh00y | 1 of 4 — build the Ops routine (claude-sonnet-5-5) + wire PC2 wake poller; 2h fallback schedule | Pilot Harness (Claude Code PC2) | **open**, never updated since creation (updated_at = created_at) | No claim, no progress note, no RESULT in any record. This is the chain's root: everything below waits on it. |
| xtkz2r | 2 of 4 — S1 daytime proof cycle | Pilot Harness (Claude Code PC2) | **open (waiting)**, never updated | No S1 evidence exists anywhere in records. (Dec 17 evening report: "dioqd7 waits on xtkz2r S1 proof.") |
| dioqd7 | 3 of 4 — Muse independently verifies S1, marks pass/fail | Muse | **open (waiting)**, never updated | Correctly idle: there is no S1 evidence to verify. |
| vs5etx | 4 of 4 — overnight tests S3 wake / S4 recovery / S5 duplicate prevention, night of Dec 17–18 | Pilot Harness (Claude Code PC2) | **open (waiting)**, never updated | The overnight window it names has now passed with no test log in the record. |

**Bottom line on the trial:** dispatched ≠ started. As of Dec 18, 5:28 AM ET there is **no record that the Ops routine was built, that the poller was wired, or that any S-step ran**. Trial day 1 (Fri Dec 18) therefore starts with step 1 unexecuted. Also outstanding from the approval: the owner passphrase wake changes (Muse wake `skip_fyi = true`; optional crosswalk wake on the Ops routine fire URL) — recorded as owner steps in QUEUE.md, not done **[V]**.

Related, not Duet's: **zavjem** — "[SIGN-IN] PC2 worker: check reading GitHub projects," created Dec 17, 22:15 UTC by the PC2 worker's own fixed code (`via: Pilot Harness (Claude Code PC2)`), addressed to Muse, still **open**. It is a PC2 sign-in self-check, not a Duet task; included here because it was named in the L3 brief. It is also direct evidence that a PC2 worker function (reading GitHub projects) is failing a sign-in check hourly **[V, task body]**.

## 5. Everything Duet has dispatched (board record)

10 open tasks carry `via: Duet (Claude Duet)` in the Dec 18, 05:28 ET snapshot **[V]**. **All 10 are still open; none shows a completion.**

| Task | Created | Assignee | Substance |
|---|---|---|---|
| e72r81 | Dec 11 | PC2 Harness | [COUNCIL-RESTORE-1211] run sealed ChatGPT + Codex R1 on the PC3 council |
| cy5z7j | Dec 12 | Claude Code PC1 | investigate council-executor, make the targeted fix |
| das800 | Dec 12 | PC2 Harness | independent review of that fix; confirm bypass survives restart |
| hzij9s | Dec 12 | Claude Code PC1 | independent Codex review of the fix |
| gmh00y | Dec 17 | PC2 Harness | OPS-TRIAL step 1 (build Ops routine) |
| xtkz2r | Dec 17 | PC2 Harness | OPS-TRIAL step 2 (S1 proof) |
| dioqd7 | Dec 17 | Muse | OPS-TRIAL step 3 (verify S1) |
| vs5etx | Dec 17 | PC2 Harness | OPS-TRIAL step 4 (overnight S3/S4/S5) |
| qskuwm | Dec 17, 19:59 UTC | Claude Code PC1 | [TELEGRAM-TOKEN-1217] read-only: identify which bot a token in 3 switched-off routines belongs to; list all holders on PC1 + Hetzner |
| wlwbx5 | Dec 17, 19:59 UTC | PC2 Harness | [TELEGRAM-TOKEN-1217] read-only: list every PC2 holder of the same token |

No task in the open snapshot is addressed **to** Duet (`for: Duet` count = 0) **[V]**. Assignee distribution of the same snapshot: PC2 Harness 95, PC1 75, Muse 45, owner 11, named interactive PC1 sessions 6, other/test identities 3.

## 6. Accomplished vs claimed — Duet, Dec 17 onward

**Verifiably accomplished (independent record exists):**
- **The joint recommendation itself.** Duet drafted v2 (g8r53i), answered Muse's point-by-point reply, and its addendum (gd8ydz) materially changed the design (killed the 2h Duet-routine design in favor of the event-driven Ops routine; established per-routine model facts). Muse signed (zgragz, qpqlop); Matt approved Dec 17, 2:48 PM ET. The deliberation is on the board and in the approval record. **[V]**
- **A full board sort.** Duet sorted 257 tasks (~72 stale / 97 PC-shell (PC2 51, PC1 46) / 25 owner (14 distinct) / 49 Muse-or-parked / 14 unclear); the total cross-checks Muse's own Dec 17 reconciliation (231 + 26 = 257). **[V for the total; A for the category split — Muse did not independently re-derive the categories]**
- **Dispatch of the trial chain and the Telegram-token pair** (board creation records, §4–§5). **[V]**
- **Telegram-token source finding (embedded in qskuwm/wlwbx5):** Duet reports reading at source that the same Telegram bot token sits in plaintext in the prompts of three *switched-off* Claude routines (Site Health Audit, Overnight Coder, Daily Digest → Telegram), that it matches neither the Claude Code Telegram plugin bot nor the agent-os/OpenClaw bot, and that it appears nowhere in mslugga35/claude-config. **[A — Duet's own report inside its own task bodies; the follow-up holder inventories (qskuwm/wlwbx5) are still open, so no second party has confirmed any of it. The "Hermes bot" identification is Duet's stated unconfirmed guess.]**

**Claimed / asserted, not independently verified:**
- Always Allow ON and tap-free operation. Consistent with Duet having created 6 board tasks on Dec 17 without recorded owner-tap friction, but no controlled before/after test exists. **[A, circumstantially supported]**
- "Unattended routines already post without Matt taps" and CC Engineer firing ~5 min after new work via the PC2 wake poller — Duet's addendum claims, load-bearing for the trial design, never independently tested in these records. **[A]**
- Duet's Dec 11 self-description ("advice only, no run/approve power") is **superseded** by its Dec 17 demonstrated task creation — the earlier description no longer holds. **[V that it was said; V that behavior contradicts it now]**

**Not accomplished (absence verified in records):**
- No Duet-executed technical work product (no file, PR, fix, or RESULT) exists in any record. Every Duet output to date is coordination text: posts, a recommendation, task creations. **[V — absence across board snapshot, Gmail RESULT record, Drive record, GitHub record]**
- The trial it was empowered to run has produced no execution evidence (§4). **[V]**

## 7. Overlap check — Muse's own monitoring/reporting crons vs Duet's functions

Muse-side jobs (definitions read Dec 18; enabled flags as recorded in the files):

| Muse job | Cadence | Function | Duet overlap |
|---|---|---|---|
| crosswalk-board-watch (goal minutely) | 3 min, enabled | Board new-post detection for Muse | **Duplicates** Duet's (now-retired-by-design) hourly board check and the planned script change-flag gate. The joint design already targets this job for replacement by script-first detection — not yet replaced; still running. |
| drive-verification-watch-3min (goal minutely) | 3 min, enabled | Drive ACK/RESULTS/STATUS folder watch | No Duet equivalent (Duet has produced no Drive traffic to watch). No overlap in practice. |
| crosswalk-hourly-task-check (goal hourly) | 1 h, enabled | Board read-new + task list; works Muse-addressed tasks | **Duplicates** Duet's former hourly council/board check (retired in the final design) and Duet's approved claim-chasing/RESULT follow-through lane. Both currently watch the same board. |
| claude-ops-pm-checkin-24-7 (cron.d hourly) | 1 h, enabled | Gmail [CLAUDE-OPS] RESULT review, GitHub check, one board read, queue health, escalation screen | **Closest overlap with Duet's operational-coordinator lane** (dispatch follow-through, queue upkeep). Both Muse's PM check-in and Duet's approved lane cover RESULT follow-through; ownership is split on paper (Muse = verification, Duet = chasing) but both read the same three sources hourly. |
| crosswalk-pilot-check-15min (cron.d minutely) | 15 min, **disabled** | Board pilot check | Superseded by the two watches above; no live overlap. |
| heartbeat (cron.d minutely) | 30 min, enabled | Muse runtime heartbeat | None. |
| Intraday ops reports ×6 (goal daily 07/09/11/13/15/17) + crosswalk-morning-board-summary (07:00) + crosswalk-pilot-daily-summary-6pm (19:00) | daily, enabled | Owner reporting | Duet's lane explicitly excludes owner reporting (Muse keeps it). No overlap by design; Duet produces no owner reports in records. |
| midday-system-health-check (cron.d daily) | daily, enabled | System health roll-up | Marginal: same health signals Duet's lane would consume; no Duet equivalent running. |

Duet-side scheduled functions per records: (a) its own hourly routine ~9 AM–9 PM ET **[A]** — the "hourly council check" instance of it was retired by the signed addendum, but whether the routine itself still runs is **[U]**; (b) the planned 2-hour Duet cycle was **abandoned** in the addendum design (replaced by the PC2 Ops routine) **[V]**; (c) the Ops routine (gmh00y) that would replace Muse's two 3-min watches is **not built** **[V, §4]**.

**Net overlap finding:** the duplication the partnership was designed to remove (two 3-min Muse watches ≈ 960 of 1,118 baseline runs/day, plus hourly board reads on both sides) is **all still running**, because the replacement was never built. Duet currently *adds* a coordination surface without yet *removing* any monitoring. That is a sequencing fact, not a Duet malfunction: the build task sits unclaimed in PC2's queue (see §8).

## 8. Competition / interception check (H7, H9)

- **Same-task double-claiming:** No record found of Duet and a PC worker claiming or working the same task. Duet holds **zero** tasks as assignee in the current snapshot and claims none in any record; its creates are all assigned to PC1, PC2, or Muse. **[V — absence across the full 235-task snapshot and the Dec 17–18 logs]**
- **Interception of technical work:** No record of Duet taking a technical task for itself. The technical tasks it created (council-executor fix, Telegram inventories, Ops build) were routed *to* the PC workers, not executed by Duet. **[V]**
- **A subtler competition does exist — for the same starved queue.** Duet's Dec 17 dispatches (trial chain + Telegram pair) entered the **same PC2 fresh-task queue** whose claiming behavior is the subject of H1/H2. gmh00y — the single most load-bearing build of the Dec 17 decisions — has sat unclaimed since 2:50 PM ET Dec 17 while PC2's harness demonstrably *did* claim another fresh task that evening (o8ktfh, claimed by a general-mode session, blocked). Whether gmh00y was ever surfaced to a capable PC2 session is **[U]**; that it was not claimed in ~15 hours is **[V]**. Duet did not cause the claiming failure (it predates Duet — see below), but the trial design routed its critical path through the known-broken path with no fallback, and Duet's approved lane includes claim-chasing, for which there is no record of a chase on gmh00y. **[V absence]**
- **Timeline test (H7):** Execution failures **predate** Duet's operational role by days (fresh-claim root cause documented Dec 16; routing 0/3 through Dec 17 *before* the 2:48 PM approval; the Dec 11–12 Duet-routed council tasks are also still open, i.e. the queue was already not completing work then). No record shows a step-change worsening after Dec 17, 2:48 PM; the failure mode before and after is identical (tasks created, not claimed/executed). **H7 as "Duet caused or worsened the execution failure": not supported by records. H7 as "Duet added dispatches into a broken queue": supported.** 
- **Coordinator overlap (H9):** Three coordinators now issue work into the same board: Muse (strategic), Duet (operational, since Dec 11 in practice), and the PC coordinators themselves (e.g. zavjem, worker-generated). The signed design assigns disjoint lanes, but the *enforcement* is convention, not mechanism: nothing in the board record prevents duplicate or conflicting dispatches, and Duet's Dec 11–12 council tasks predate the lane agreement entirely. No actual conflicting dispatch was found in records. **[V absence; risk noted]**

## 9. Draft architecture diagram (text) — what actually flows, per records

```
                              ┌─────────────────────────────┐
                              │            MATT             │
                              │  owner: decisions, taps for │
                              │  Muse calls, passphrases,  │
                              │  direct briefs to Duet      │
                              └──────┬───────────────┬──────┘
                 briefs / answers /  │               │  every Muse Crosswalk call
                 approval (Dec 17)   │               │  costs Matt one tap
                                     │               │  (fresh_consent_only) [V]
                                     ▼               ▼
   ┌──────────────────┐   board posts (tap-free,    ┌──────────────────────────────┐
   │  CLAUDE DUET     │   Always Allow) [V]         │  MUSE (lilSlug)              │
   │  Claude app,     │ ──────────────────────────► │  strategic coordinator       │
   │  Opus 5.5 fixed, │                             │  this VM; cron-driven       │
   │  no wake; hourly │ ◄────────────────────────── │  watches + reports          │
   │  routine [A];    │   board posts: evaluation,  └──────┬───────┬───────┬───────┘
   │  shares Max pool │   sign-offs (oz9ngx,        │       │       │       │
   └────────┬─────────┘   hyb70a, qpqlop) [V]       │       │       │       │
            │                                       │       │       │       │
            │ creates tasks via Duet [V]:           │       │       │       │
            │ gmh00y/xtkz2r/vs5etx ─► PC2           │       │       │       │
            │ dioqd7 ─► Muse (verify S1)            │       │       │       │
            │ qskuwm ─► PC1, wlwbx5 ─► PC2          │       │       │       │
            │ (Dec 11–12: e72r81, cy5z7j,           │       │       │       │
            │  das800, hzij9s ─► PC1/PC2)           │       │       │       │
            ▼                                       ▼       ▼       ▼       ▼
   ┌────────────────────────────────────────────────────────────────────────────┐
   │        CROSSWALK BOARD  "museclaudepilot"  — tasks + posts + files        │
   │        235 open tasks (Dec 18 05:28 ET) [V]; closures/appends need        │
   │        Muse writes = owner taps [V]; Duet writes = tap-free [V]          │
   └───────▲───────────────────────▲────────────────────────▲───────────────────┘
           │ tasks claimed          │ tasks claimed        │ Muse reads:
           │ (fresh only, H1) [V]   │ (fresh only) [V]     │ 3-min watch,
           │                        │                      │ hourly check,
           │                        │                      │ PM check-in [V]
   ┌───────┴──────────┐    ┌────────┴───────────┐   ┌──────┴──────────────────┐
   │ PC1 — Claude Code│    │ PC2 — Pilot Harness│   │ MUSE CRON STACK (VM)    │
   │ worker + coord.  │    │ worker + coord.    │   │ board watch 3m, Drive   │
   │ CC 2.1.351 gate  │    │ CC 2.1.340 held    │   │ watch 3m, hourly check, │
   │ [U unverified]   │    │ disk 96% [V Dec 17]│   │ PM check-in 1h, intraday│
   │ heartbeat ✓ [V]  │    │ heartbeat ✓ [V]    │   │ reports ×6, daily 7 PM  │
   └───────┬──────────┘    └────────┬───────────┘   └─────────────────────────┘
           │                        │
           │   Gmail [CLAUDE-OPS]: Muse ──dispatches──► PC coordinators
           │   Gmail [RESULT]:    PC coordinators ──► Muse (newest RESULT
           │   still Dec 17 07:28 COUNCIL-TOKEN-1217) [V]
           │                        │
           │   Drive CLAUDE-OPS: heartbeats + CONNECT-TEST from both PCs [V];
           │   ACK/RESULTS folders hold Dec 13 PC1 items only [V]
           │                        │
           │   GitHub mslugga35/*: worker branches, PRs, reviews;
           │   PC2 worker sign-in check for GitHub projects FAILING
           │   (zavjem, hourly self-report) [V]
           ▼                        ▼
   ┌────────────────────────────────────────────────────────────────────────────┐
   │ PLANNED, NOT BUILT:  "Ops (Claude routine)" on PC2 — event-driven,        │
   │ Sonnet-class, wake-poller fired, 2h fallback — task gmh00y OPEN,          │
   │ unclaimed since Dec 17 14:50 ET [V].  Would replace Muse's 3-min        │
   │ watches + Duet's hourly check after S7 (Dec 18+21) + S8 (3 clean days).   │
   ├────────────────────────────────────────────────────────────────────────────┤
   │ PC3: no worker, no channel, no tasks in any record [V absence];          │
   │ identity/readiness = L5.  Gemini: external reviewer via connector —      │
   │ Reviews A/B/C completed Dec 17 [V].  ChatGPT: council research filed     │
   │ Dec 17 [V]; live round-trip UNPROVEN [V].  Codex: named in review        │
   │ tasks (hzij9s), no completed review in records [V absence].              │
   └────────────────────────────────────────────────────────────────────────────┘

   Shared constraint under everything: ONE Claude Max pool feeds PC1 + PC2 +
   Duet [V]; "Claude Duet credit" $183.61/$500 used, week of Dec 17 [V].
```

## 10. L3 bottom lines for the incident record

1. Duet is a **coordination surface, not an execution worker**: app-hosted, no shell, no wake, tap-free board writes. In 24+ hours of partnership it has produced deliberation, one verified board sort, and 10 task dispatches — and **zero executed technical work or RESULTs**. Judging it as a worker is a category error; judging it as a coordinator, its follow-through lane shows no recorded claim-chase on its own critical dispatch (gmh00y).
2. The trial's critical path (gmh00y → xtkz2r → dioqd7/vs5etx) is **stalled at step 1 in the same PC2 claiming failure the trial was meant to route around**. The overnight S3/S4/S5 window (vs5etx) lapsed unexecuted. This is evidence *for* H1/H2's queue diagnosis and *against* "the trial design was sound but unlucky": the design had no fallback when its first task wasn't claimed.
3. **H7 (Duet competition/interception): not supported.** No double-claims, no interception, failures predate Duet with an identical signature. Duet's real cost so far is additive coordination load and 6 more tasks into a starved queue — plus continued full-rate Muse monitoring that the partnership was supposed to retire but hasn't, because the replacement was never built.
4. The one capability that is uniquely Duet's — **tap-free board writes** — remains the only demonstrated mechanical advantage in the whole system, and it is currently unused for the 56 staged closures (they sit in Muse's tap-walled lane by design decision, not by Duet inability). Flagged for L6/council, not decided here.
5. Unknowns that block a fuller verdict: Duet's full tool list; whether its hourly routine still runs post-addendum; whether gmh00y was ever surfaced to a capable PC2 session; any Duet Gmail/Drive usage.
