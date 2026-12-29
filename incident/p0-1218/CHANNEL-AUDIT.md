# P0-1218 — Lane L2: Channel audit (Gmail [CLAUDE-OPS], GitHub, Drive)

Audited: Fri Dec 18, 2026, ~5:43–5:55 AM ET. Window: Dec 14–18, 2026 (Dec 13 included as baseline context where noted).
Method: full enumeration of the personal Gmail account (mpm.morales@gmail.com) via `hatch_gws_cli gmail users messages list/get` — every message matching `CLAUDE-OPS` Dec 13–19: **153 messages** (142 SENT, 10 INBOX, 6 other-labeled). Subjects, timestamps, labels, and From headers extracted for all 153 and matched programmatically by task ID. GitHub read via the connector CLI. Drive folders listed with a parents query (names + created/modified times). Read-only: nothing sent, posted, or changed.

---

## 1. The headline answer (H4)

**RESULTs are not being generated for most dispatches. They are not being generated and then lost in delivery.**

Evidence:

- The Gmail delivery path demonstrably works when a RESULT is actually sent. All 3 formal `[RESULT]` messages in the window arrived and are findable by subject search. One round trip took **6 minutes**: COUNCIL-TOKEN-1217 dispatched Dec 17, 12:22Z → `[RESULT] COUNCIL-TOKEN-1217` received Dec 17, 12:28Z.
- The Drive RESULTS folder — the second agreed delivery channel — contains **exactly one file, dated Dec 13**. Zero result files were deposited Dec 14–18 (see §4).
- The GitHub fallback digest (issue #19, "automated status comments land here when email or the board is unavailable") has **1 comment and has not been updated since Dec 2**. Nothing fell back there either.
- So for the large majority of dispatches there is no result artifact in ANY of the three channels. The failure is upstream of delivery: the dispatch→RESULT loop is not being run by the receiving side for most tasks. (Some work product does exist in other channels — GitHub merges, board posts — without the RESULT step ever being executed; see §3. That is "the reporting step is skipped," not "the report was lost.")

H4 verdict: **DISPROVED as the primary cause** (delivery loss). A narrower processing hazard on the receiving side is real and documented in §2.3, but it cannot explain the volume: even counting every mislabeled message, only 3 formal RESULTs exist against ~72 dispatches.

---

## 2. Gmail [CLAUDE-OPS] audit

### 2.1 Volume and match rate

- **~97 unique dispatch task IDs** Dec 13–18 (both subject formats: `[CLAUDE-OPS][ID]` and `[CLAUDE-OPS] ID`); **~72 of them fall in Dec 14–18**.
- Outbound volume by day (SENT, UTC days): Dec 13: 31 · Dec 14: 37 · Dec 15: 19 · Dec 16: 16 · Dec 17: 34 · Dec 18: 5 (as of 5:45 AM ET).
- **Formal `[RESULT]` messages in the whole window: 3** (plus 1 pre-window, Dec 13: `[RESULT] mryofx`).
  - Dec 16, 21:20Z — `[RESULT] MASTERY-NLM-DLCHECK-1216` (dispatched Dec 16, 18:03Z; ~3.3 h turnaround)
  - Dec 16, 21:49Z — `[RESULT] MASTERY-NLM-DOWNLOAD-1216` (a follow-on ID the session created itself; the work was done and the file verified in Drive)
  - Dec 17, 12:28Z — `[RESULT] COUNCIL-TOKEN-1217` (dispatched Dec 17, 12:22Z; **6-minute turnaround**)
  - **Formal-RESULT match rate: 3 of ~72 Dec 14–18 dispatch IDs ≈ 4%.**
- **Standalone ACK emails: zero.** No message in the window is an ACK. The only subjects containing "ACK" are Muse's own dispatches (VERSION-VERIFY-1213, DECISIONS-1213). The ACK stage of the protocol effectively does not exist in the Gmail channel.
- **In-thread replies (`Re:`): 6 dispatch IDs** ever received one: COORD-AUTONOMY-1213 (×2, Dec 13), MASTER-PLAN-PC1-1213 (Dec 14), MASTER-PLAN-PC1-ADDENDUM-1213 (×12 replies, all Dec 14 — an active working thread), OWNER-DIRECTIVE-1214 (Dec 14), RECONCILE-1214 (×2, Dec 14), HB-STRIPE-REVIEW-1215 (Dec 17, 02:22Z — ~40 h after its Dec 15 dispatch). Any-response rate ≈ 12%, and almost all of it is Dec 13–14.
- **Everything else — roughly 60+ dispatch IDs — received no response of any kind**, including dispatches now 15–40+ hours old.

### 2.2 Dec 17–18 dispatches: the current failure in miniature

Dec 17 saw 34 outbound messages (~24 unique dispatch IDs). Responses: **1 formal RESULT** (COUNCIL-TOKEN-1217, above) and **1 in-thread reply** (to a Dec 15 dispatch). Every Dec 17 execution dispatch below had **nothing after 12+ hours** at audit time:

| Dispatch (Dec 17, UTC) | Age at audit | Response |
|---|---|---|
| BOARD-CLEANUP-AUDIT-1216 (02:39Z) | ~27 h | none (an escalation demanding the RESULT was itself sent 10:33Z; also unanswered) |
| WORKER-ROUTING-FIX-1216 (03:13Z) | ~27 h | none |
| MONITOR-FIX-1217 (10:33Z) | ~19 h | none |
| PC2-DISK-SURVEY-1217 (10:33Z) | ~19 h | none |
| HB-PRICING-KYLE-1217 (10:36Z) | ~19 h | none |
| HB-PR6-FIX-1217 (11:51Z) | ~18 h | none |
| SYSTEM-FIX-1217 (12:07Z) | ~18 h | none |
| TOKEN-RESEARCH-1217 / TOKEN-STRATEGY-1217 / EFFICIENCY-FRAME-1217 | ~18 h | none |
| PC3-ASSESS-1217 / PC3-ALT-1217 | ~18 h | none |
| SONNET46-PIN-CHECK-1217 (13:31Z) | ~16 h | none |
| FREEZE-LIFTED-1217 — the CC 2.1.351 upgrade order (14:00Z) | ~16 h | none |
| COUNCIL-PHASE1-1217 (14:12Z) | ~16 h | none |
| ROUTING-PROOF-PRIORITY-1217 (14:13Z) | ~16 h | none |
| ROUTING-VIA-COORDINATOR-1217 (14:33Z) | ~15 h | none |
| AUDIT-RECONCILE-1217 (14:33Z, + Gemini-flags follow-up 16:13Z) | ~15 h | none |
| PC2-DISK-PRIORITY-1217 (14:33Z) | ~15 h | none |
| CHATGPT-RELAY-PROOF-1217 (14:33Z) | ~15 h | none |
| P0-EXECUTION-1217 (16:12Z) | ~14 h | none |
| EXECUTE-NOW-1217 (18:03Z + safeguard follow-up 18:09Z) | ~12 h | none |
| WEFAM-STAFF-LOGINS-1216, SYS16-DRILLS-1216, MASTERY-PLATFORM-APPROVED-1216 (02:25Z) | ~27 h | none |

Dec 18 dispatches: PC2-CAPABILITY-1217 + CLAIM-GUARD-STAGE-1217 (01:58Z, ~8.8 h old at audit) and PC2-CAPABILITY-1217-AMEND (02:21Z) — nothing yet. P0-DIAG-1218-PC1/PC2 went out at 10:42Z today, minutes before this audit; too early to score, and they are the L4 test.

Also unanswered from Dec 16: the entire MASTERY-* dispatch series except NLM-DLCHECK (WEFAM-FINISH-1216, MASTERY-COMBINED/FORMATS/REVIEW/PWA etc. — discussion items, lower severity), PR89-CI-1216 (~37 h), and from Dec 14–15: HB-JS-TESTS-1214 (a status chase was sent the same day; still nothing), HB-GRADER-FIX-1214, TITLESCORE-PR-1214, SUPABASE-SECRET-1214, PC1-10-GOOGLE-STEP-1214, PETEYPETE-QA-1215, WEFAM-CLOSEOUT-1215.

### 2.3 Channel hazards found (real, but secondary)

1. **Formal RESULTs arrive mislabeled for triage.** All 3 arrived From `mpmmorales@crosswalk.to` (the coordinator sessions send RESULTs through their Crosswalk mail identity) with labels `UNREAD, CATEGORY_UPDATES` and **no INBOX label**. Any inbox-filtered triage view misses them; subject search finds them. This is a genuine processing trap on Muse's side and should be fixed in how RESULTs are swept (search by subject across all mail, never INBOX-only). It does NOT explain the missing ~69.
2. **One mailbox, one identity, both directions.** Dispatches and coordinator replies both live in mpm.morales@gmail.com, and in-thread replies show From "Matthew Morales <mpm.morales@gmail.com>" — the PC coordinators send through the owner's Gmail identity (cf. merged PR #60, "worker: try its own sign-ins every hour, and its own Google identity"). Consequence: Gmail metadata alone cannot prove WHO sent a given reply — Muse and the coordinators are indistinguishable by From. Authorship of the Dec 14 MASTER-PLAN thread is therefore **indeterminate from Gmail alone**; it is consistent with an active PC1 coordinator exchange, but Gmail cannot prove it.
3. **Crosswalk notification mail shows where the work actually went.** The only true INBOX items in the window are `notices@crosswalk.to` board notifications: interactive PC1 sessions (d086eeb8, 4c49d342, 47f256c8) posted to the board Dec 16–17 while Gmail dispatches addressed to those same lanes went unanswered. The interactive/board lane was alive; the Gmail dispatch→RESULT loop was not the path being run.

---

## 3. GitHub — mslugga35/muse-claude-pilot

- **Open issues: 1** — #19 CLAUDE-OPS DIGEST (created Dec 2, 1 comment, **last updated Dec 2**). The designated fallback channel is dead.
- **Open PRs: 9** — #58, #49, #48, #39, #31, #30, #29, #21, #11 (all opened Dec 13 or earlier; #58 and #49 are the known HIGH-tier holds).
- **Merges Dec 14–18 (the strongest execution evidence in any channel):**
  - **Dec 14: ~20 PRs merged** (#60–#79) — worker, installer, drift-check, isolation work.
  - **Dec 15: 8 PRs merged** (#80–#87), incl. #85 "Hotfix (P0): assigned tasks run again."
  - **Dec 16: 2 PRs merged** (#88 board pagination, #89 installer hardening, 21:13Z).
  - **Dec 17: 1 PR merged** (#90 "Worker: result outbox, a failed post never loses a result," 10:30Z = 5:30 AM ET).
  - **Dec 18: none yet** (as of ~5:50 AM ET).
- Read: real technical execution happened at high volume Dec 14–15 and **collapsed ~90% across Dec 16–17** — the same window in which Gmail responses stop. The work that did land went through interactive sessions → GitHub/board, not through the Gmail RESULT protocol. Note the irony for the incident record: PR #90 built a result-outbox so "a failed post never loses a result" — merged Dec 17 morning; no Gmail RESULT has arrived since COUNCIL-TOKEN-1217 (Dec 17, 12:28Z).

---

## 4. Drive CLAUDE-OPS inventory (live listing, Dec 18 ~5:47 AM ET)

**ACK folder** (1-4zVL-RqnEubEhbOaORlNog-gm_1zCsh) — 1 file, total:
- `DECISIONS-1213.PC1.ack.md` — created/modified **Dec 13**, 13:40Z. (PC1 only; no PC2 ACK has ever been deposited.)

**RESULTS folder** (19qJkIPhVIL7kXaCzgdP8L8llAo9sNFz0) — 1 file, total:
- `DRIVE-VERIFY-PC1-1213.PC1.result.md` — created/modified **Dec 13**, 13:40Z.
- **Zero RESULT files deposited Dec 14, 15, 16, 17, or 18** — despite dozens of dispatches instructing Drive evidence, and despite the Dec 13 Drive-verify exercise proving PC1 could write here.

**STATUS folder** (1lsGS2ShSt1y3fQWKIpt5pY6fSq-ESPCG) — 4 files:
- `HEARTBEAT-PC1.txt` — modified **Dec 18, 10:40Z** (5:40 AM ET, minutes before audit)
- `HEARTBEAT-PC2.txt` — modified **Dec 18, 10:42Z**
- `CONNECT-TEST-PC1.txt` — modified Dec 18, 10:34Z
- `CONNECT-TEST-PC2.txt` — modified Dec 18, 10:24Z

Both heartbeats are live right now while the RESULTS folder has been empty for 5 days. That is direct, current evidence for **H3**: the heartbeat proves a process is writing a file on a cadence; it coexists with a completely silent results channel, so heartbeat freshness must not be read as execution readiness.

---

## 5. Answer to the lane's key question

**Are RESULTs generated but lost (H4), or never generated?**

**Never generated — for the overwhelming majority of dispatches — in any agreed channel.** The delivery paths that exist (Gmail subject-tagged RESULT, Drive RESULTS folder, GitHub digest fallback) each demonstrably work or demonstrably sit empty:

- Gmail delivery works: 3/3 sent RESULTs arrived; fastest round trip 6 minutes (supports: delivery is functional; disproves: systematic delivery loss).
- Drive RESULTS: empty since Dec 13 (disproves: "results were deposited but not seen").
- GitHub digest: untouched since Dec 2 (disproves: "results fell back to GitHub").
- Where execution DID happen (Dec 14–15 GitHub merge burst; Dec 16–17 board posts by interactive sessions), the RESULT step was simply not performed — output landed in whatever channel the session was already in.

Contributing channel defects worth fixing regardless (they degrade the loop but are not the root cause): (a) RESULTs arrive under CATEGORY_UPDATES with no INBOX label from a Crosswalk sender address — easy to miss in triage; (b) no ACK convention exists in practice (0 ACKs ever), so "delivered/received" is unobservable in this channel; (c) shared-identity sending makes reply authorship unprovable from Gmail metadata.

**Implication for the other lanes:** the break is at the claim/execute/report end (workers and interactive sessions not running the dispatch→RESULT loop), not in Gmail transport. L4's diagnostic should therefore instrument the receiving side first — if DIAG-PC1/PC2-1218-A also produces no RESULT while heartbeats stay fresh, the loop itself (not any single task) is what is not running.

---

## Appendix — method notes

- Enumeration query: `CLAUDE-OPS after:2026/12/13 before:2026/12/19`, all 153 message IDs fetched with metadata (Subject/Date/From/labels/internalDate). Matching by task-ID token in subject, both bracket and space formats; `Re:` threads counted as replies, `[RESULT]` subjects as formal RESULTs.
- Counts of "unique dispatch IDs" exclude Muse's own status-chase/escalation follow-ups where they reuse the original ID (first-send timestamp used), and exclude the `[RESULT] mryofx` board-ID style from the dispatch denominator.
- Raw extracts retained in the audit session scratch (`/tmp/l2_gmail.json`, `/tmp/l2_list.txt`) — ephemeral; the tables above are the durable record.
