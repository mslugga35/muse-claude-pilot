# P0-1218 — Lane L10: Dispatch reconciliation (Dec 13–18, 2026)

Compiled: Fri Dec 18, 2026, by Muse subagent (Lane L10). Read-only: nothing sent, posted, or changed outside this file.
Sources: Gmail enumeration from Lane L2 (`/tmp/l2_gmail.json`, 153 messages, re-parsed for this lane); GitHub `mslugga35/muse-claude-pilot` full PR ledger (87 PRs, read live for this lane); Crosswalk board evidence JSONs saved in `hidden_files/` (cw-tasks snapshots Dec 17 22:28 + Dec 18 05:28, 239 unique task records); Drive CLAUDE-OPS folder inventory (per L2 §4); local files in `hidden_files/`; `~/memory/2026-12-13.md` – `2026-12-18.md`; `~/memory/topics/infra-operations.md`; Lane L1 TIMELINE.md.

## Classification definitions

- **EXECUTED** — a work product or verified outcome exists in at least one evidence channel (merged/opened PR, deliverable file, formal RESULT or working reply thread, Muse-verified live state). Where the only evidence is an agent's own report, that is stated.
- **ABANDONED** — evidence the dispatch was received, queued, started, or partially acted on (status chases answered around it, partial/agent-reported work, failed acceptance), but the required output never landed.
- **SUPERSEDED** — a later dispatch, owner decision, or successor effort replaced it; executing it now would duplicate or contradict the successor.
- **NEVER RECEIVED** — no trace in any channel: no reply, no RESULT, no PR/branch, no board footprint, no artifact. (For Dec 13 broadcast-style directives this means "no per-item evidence exists," not proof a human ignored it.)

Denominator: **97 unique dispatch IDs** (L2's count, re-derived independently for this lane): 25 on Dec 13, **72 in the Dec 14–18 window** L2 audited. The Dec 14–18 set is reconciled in full in §2; the Dec 13 baseline set in §3. Two Dec 18 items (P0-DIAG-1218-PC1/PC2) are the live L4 test and are scored separately as PENDING.

---

## 1. Priority items (owner-named)

| Dispatch | Class | Evidence |
|---|---|---|
| **PC2-CAPABILITY-1217** (Dec 17, 8:58 PM ET) + **PC2-CAPABILITY-1217-AMEND** (9:21 PM ET) | **NEVER RECEIVED** | No RESULT, no reply, no board footprint, no artifact in any channel. Confirmed still unanswered at Dec 17 9:26 PM check and every Dec 18 check-in (`memory/2026-12-17.md` lines 1252–1272; `memory/2026-12-18.md`). The failure it was meant to fix (o8ktfh claimed in general mode, blocked) is documented; the fix dispatch itself left no trace. |
| **CLAIM-GUARD-STAGE-1217** (Dec 17, 8:58 PM ET) | **NEVER RECEIVED** | No RESULT; the install-instructions file it was to produce (`CLAIM-GUARD-INSTALL-FOR-MATT.md`) does not exist. Background is verified: the renewed-claim defect is real (Dec 14), a tested fix exists on PC1, the guard file is pinned by design (TIMELINE §B/§C-H6). The staging dispatch was never acted on. |
| **PC2-DISK-SURVEY-1217** (Dec 17, 5:33 AM ET) | **SUPERSEDED** | Re-issued the same morning as a board routing (j81j0o) and then escalated by **PC2-DISK-PRIORITY-1217** (Dec 17, 2:33 PM ET, owner decision #9, HIGH). Board task j81j0o ("PC2 C: drive is 96% full… plan a safe cleanup") is still **open** in the Dec 18 05:28 board snapshot. No survey artifact exists anywhere. |
| **PC2-DISK-PRIORITY-1217** (the successor) | **NEVER RECEIVED** | No survey, no RESULT, no reply. The underlying need is unchanged and verified: PC2 C: at 96% (12 GB free of 237 GB) per board task j81j0o. |
| **WORKER-ROUTING-FIX-1216** (Dec 16) | **NEVER RECEIVED** | TIMELINE §B [V]: "dispatched via Gmail Dec 16 — not implemented, not verified in any later record." No PR implements its F1 (heartbeat v2), F2 (oldest-unblocked selection incl. set-aside), or F3 (verifier correction). Adjacent partial work exists — PR #88 (merged Dec 16, "read the next task page whenever the board returns next_cursor") fixes pagination, one ingredient of F2 — but it is not the F1–F3 package and predates the dispatch's packaging. |
| **FREEZE-LIFTED-1217** — the Claude Code **2.1.351 upgrade** order (Dec 17, 9:00 AM ET) | **NEVER RECEIVED** | No RESULT for the upgrade or its verification gate; no record establishes the running version on either PC (TIMELINE §C-H6: current version **[U]**; last verified baseline 2.1.340, Dec 8). No GitHub or board trace of an upgrade audit. |
| **HB-PR6-FIX-1217** (Dec 17, 6:51 AM ET) | **ABANDONED** | Owner approved ("send the 3-line fix to Kyle's PR #6"); dispatch sent; the board *question* task (a4fiqz) was closed Dec 17 after the approval (`memory/2026-12-17.md` line 251). But there is no evidence in any channel Muse can read that the fix landed on Kyle's PR #6 or that branch tests ran — the repo is Kyle's, outside `muse-claude-pilot`, and no RESULT ever arrived. Step 3 (payment commits) remains gated on tests-green evidence that does not exist. |
| **MONITOR-FIX-1217** (Dec 17, 5:33 AM ET) | **NEVER RECEIVED** | Its board twin, task **xdvtm5** ("INFRA MONITOR CONFIG FIX ($0, routine): remove retired m21-project-manager + d01-discord-forwarder…"), is still **open** in the Dec 18 05:28 board snapshot. No RESULT, no reply. |
| **SYS16-DRILLS-1216** (Dec 16) | **NEVER RECEIVED** | Approval record exists (`SYS16-APPROVAL-2026-12-16.md`: drills approved as covered-pending-proof; coordinator notified by this dispatch to schedule them). TIMELINE §B [V]: "drills never ran in any record through Dec 18." No scheduling trace, no drill evidence, no RESULT. PR #90 (result outbox) merged Dec 17 stays gated behind these drills per the approval. |

---

## 2. Full reconciliation — Dec 14–18 (72 dispatch IDs)

### Dec 14 (21)

| Dispatch | Class | Evidence |
|---|---|---|
| MASTER-PLAN-PC1-1213 | EXECUTED | Working reply thread (reply Dec 14 00:24Z); produced the Dec 14 PC1 fix wave, PRs #59–#79 merged (GitHub-verified). |
| MASTER-PLAN-PC1-ADDENDUM-1213 | EXECUTED | 12 in-thread replies Dec 14 — the most active working thread in the window; same PR wave. |
| PC1-07-RESOLVE-1213 | EXECUTED | PC1-07 completion record in LESSONS-LEARNED (test-account proof passed twice; branch `pc1/jsrhvp @ 41147ed` GitHub-confirmed). |
| HB-JS-TESTS-1214 | ABANDONED | Dispatched Dec 14 04:30 ET; PC1 filed reports that day without mentioning it; status formally requested 07:31 ET; still "no RESULT" in every Dec 14 check-in through ~7 h and never after (`memory/2026-12-14.md` lines 84–595). Received and queued, never run. |
| HB-JS-TESTS-1214-STATUS | SUPERSEDED | The status chase for the item above; absorbed into its history. |
| PC1-RESTART-PREP-1214 | EXECUTED | Restart tests ran Dec 14 (restarts 1–2, S4U finding, PR #70/#71 merged). |
| TITLESCORE-PR-1214 | ABANDONED | Underlying worker changes exist and were read on GitHub by Muse (branches `pc1/hvicr3`, `pc1/tjzcqd`; board review tasks gghzlg/hf24nv created). The deliverable — a PR number — was never produced; MEMORY.md still lists "TitleScore PR number (deploy NOT approved)" as owed. |
| SUPABASE-SECRET-1214 | EXECUTED | Old Supabase signing secret turned off on both projects Dec 14, 11:50 AM ET with the owner's yes (infra topic file). **Agent-reported; Muse's independent verification is still owed** (see §5). |
| PC1-10-GOOGLE-STEP-1214 | EXECUTED | Dec 14 11 AM report: "PC1-10 RESOLVED/verified" — worker service account writing STATUS files; 09:18 CONNECT-TEST fresh worker write; heartbeat after boot, before sign-in. |
| PC1-0506-DECISION-1214 | EXECUTED | Decision delivered and acted: PC1-05/06 fixed tool list accepted (dispatched Dec 14 07:40); PC1-06 second part passed (headless session, bypassPermissions, edit+test+push). |
| HB-GRADER-FIX-1214 | ABANDONED | PC1 reported Dec 14 the fix was ready (one file replaced, 14 new tests pass, review said ship) — agent-reported. The correction evidence for the 834 wrong records was owed from that day and never arrived in any record. Scope later replaced by the owner's Dec 17 decision (4,651-record correction approved, sequenced LAST; board tasks pkc3hl/uxe0h5/x6yk8t). |
| AGENT-FEED-DISCUSS-1214 | NEVER RECEIVED | Discussion dispatch; verdict owed Dec 14, never arrived; no trace after. |
| PLAYBOOK-ADOPT-1214-REROUTE | NEVER RECEIVED | Board twin r4j1ez ("[PLAYBOOK-ADOPT-1214] Adopt two playbook rules…") still **open** in the Dec 18 board snapshot; no adoption evidence. |
| PC1-21-ACCEPTANCE-1214 | ABANDONED | Acceptance was attempted and failed: Dec 14 9 AM report — "PC1-19/21 remain FAILED — board-only evidence, Drive cycles required after PC1-10." Never re-proven. |
| OWNER-DIRECTIVE-1214 | EXECUTED | Reply received Dec 14 16:29Z; directive in force in later records. |
| RECONCILE-1214 | EXECUTED | 2 replies Dec 14; the Dec 14 ~1 PM reconciliation closed PC1 at 23/23 (verdicts recorded, `memory/2026-12-14.md`). |
| RECONCILE-VERDICTS-1214 | EXECUTED | Verdicts delivered in the same Dec 14 reconciliation record. No separate reply; evidence is the reconciliation itself. |
| ENG-STANDARD-1214 | SUPERSEDED | Replaced by ENG-STANDARD-AMEND-1214 the same day. |
| ENG-STANDARD-AMEND-1214 | SUPERSEDED | Replaced by ENG-STANDARD-AMEND2-1214 the same day. |
| ENG-STANDARD-AMEND2-1214 | EXECUTED | Final version in force: `~/workspace/engineering-knowledge/ENGINEERING-STANDARD-ORCHESTRATION-MINIMAL-CHANGE-2026-12-14.md` (cited as the standing standard in MEMORY.md); rollout-verification board task zo9lgb exists. |
| ENG-STANDARD-STEALS-1214 | NEVER RECEIVED | No trace in any channel. |

### Dec 15 (5)

| Dispatch | Class | Evidence |
|---|---|---|
| HB-STRIPE-REVIEW-1215 | EXECUTED | In-thread reply arrived Dec 17 02:22Z (~40 h late); review completed — pricing ruled Kyle's decision Dec 17 (infra topic). |
| PETEYPETE-LAUNCH-1215 | EXECUTED | Store LIVE Dec 15 ~7:16 PM ET; checkout verified by Muse ($44.95/$82.95) (`memory/2026-12-16.md` line 111). |
| PETEYPETE-QA-1215 | ABANDONED | Launch-night QA happened Muse-side; the dispatched PC-side QA never produced a RESULT, and the PP-1002 admin/Stripe verification was still owed Dec 17 — now blocked on the dead saved admin login (owner item). |
| WEFAM-TEST-1215 | EXECUTED | Dec 16 7 AM report: "WeFam test COMPLETE + preview fixes retested + composed flyer QR verified." |
| WEFAM-CLOSEOUT-1215 | ABANDONED | Site went live Dec 16 (via WEFAM-FINISH-1216), but the close-out items this dispatch owned — test-record cleanup confirmation, firewall rule details, production Sheet link — were still owed Dec 17 per the coordinator close-out record. No RESULT. |

### Dec 16 (19)

| Dispatch | Class | Evidence |
|---|---|---|
| WEFAM-FINISH-1216 | EXECUTED | WeFam Recruiting LIVE Dec 16 at realjemileweeks.com/tf, Muse-verified (form + test record; commit c1892f4). |
| MASTERY-AMEND-1216 | SUPERSEDED | Mastery design line replaced by MASTERY-PLATFORM-APPROVED-1216 (same evening) and owner decision #23 (Dec 17). |
| MASTERY-COMBINED-1216 | SUPERSEDED | Same — absorbed into the approved platform plan. |
| MASTERY-FORMATS-1216 | SUPERSEDED | Same. |
| MASTERY-LEARNING-PROFILE-1216 | SUPERSEDED | Same. |
| MASTERY-REVIEW-1216 | SUPERSEDED | Same. |
| MASTERY-PWA-1216 | SUPERSEDED | Same — the PWA question was settled by the platform approval (Drive + prototype path). |
| MASTERY-LEARNING-EXPERIENCE-1216 | SUPERSEDED | Same. |
| MASTERY-AUDIO-PWA-1216 | SUPERSEDED | Same. |
| MASTERY-NLM-VERIFIED-1216 | EXECUTED | Part of the NLM thread that produced two formal RESULTs (below); verification outcome on record. |
| MASTERY-NLM-COORD-1216 | EXECUTED | Same thread; coordination produced the DLCHECK/DOWNLOAD result pair. |
| MASTERY-NLM-DLCHECK-1216 | EXECUTED | Formal `[RESULT]` Dec 16 21:20Z: "no NotebookLM audio file on PC1" (~3.3 h turnaround). One of only 3 formal RESULTs in the window. |
| MASTERY-L02-REVIEW-1216 | EXECUTED | Outcome verified: Lesson 2 (PDF + 6-min MP3) verified in the Drive Lessons folder for Dec 18 delivery. No RESULT was sent; the artifact is the evidence. |
| PR89-CI-1216 | SUPERSEDED | PR #89 itself merged Dec 16 21:13Z (GitHub-verified). The CI-archaeology ask was explicitly cancelled by owner decision #18 (Dec 17): "verify merge + close, no CI archaeology." |
| WEFAM-STAFF-LOGINS-1216 | NEVER RECEIVED | Staff logins (Jemile Weeks + Julie Jenkins, individual) still owed in the Dec 17 close-out record; no trace of creation. |
| SYS16-DRILLS-1216 | NEVER RECEIVED | See §1. |
| MASTERY-PLATFORM-APPROVED-1216 | EXECUTED | Approval executed: quiz prototype built and completed Dec 17 (22 questions, 3 exercises, clean baseline Muse-verified in the live app). |
| BOARD-CLEANUP-AUDIT-1216 | ABANDONED | The PC-side audit RESULT never arrived (escalated Dec 17, still outstanding). The underlying cleanup was executed by Muse's own lane instead (board cleanup through Phase 3; frozen-set verification completed Dec 17) — the dispatch as addressed was not executed by its addressee. |
| WORKER-ROUTING-FIX-1216 | NEVER RECEIVED | See §1. |

### Dec 17 (22)

| Dispatch | Class | Evidence |
|---|---|---|
| MONITOR-FIX-1217 | NEVER RECEIVED | See §1 (board twin xdvtm5 still open). |
| PC2-DISK-SURVEY-1217 | SUPERSEDED | See §1 (by PC2-DISK-PRIORITY-1217). |
| HB-PRICING-KYLE-1217 | NEVER RECEIVED | The dispatch ordered one consolidated pricing ask routed to Kyle. No trace in any readable channel that the ask reached Kyle, and no answer exists — pricing remains Kyle's open call on Dec 18, gating all live Stripe work. |
| HB-PR6-FIX-1217 | ABANDONED | See §1. |
| SYSTEM-FIX-1217 | SUPERSEDED | The Dec 17 umbrella fix order; replaced the same day by P0-EXECUTION-1217 → EXECUTE-NOW-1217, and the whole line is now governed by P0-1218. No implementation trace of its own. |
| TOKEN-RESEARCH-1217 | EXECUTED | Deliverable exists: `TOKEN-REDUCTION-RESEARCH-2026-12-17.md` (Dec 17, research-only, owner weighting recorded). |
| TOKEN-STRATEGY-1217 | EXECUTED | Deliverable exists: `TOKEN-STRATEGY-ECOSYSTEM-2026-12-17.md` (Round 2, Dec 17). |
| EFFICIENCY-FRAME-1217 | EXECUTED | Deliverable exists: `EFFICIENCY-AND-KNOWLEDGE-2026-12-17.md` (Dec 17). |
| PC3-ASSESS-1217 | EXECUTED | Deliverable exists: `PC3-FEASIBILITY-2026-12-17.md` (Dec 17, record/web-sourced labels). |
| PC3-ALT-1217 | EXECUTED | Deliverable exists: `PC3-ALTERNATIVES-2026-12-17.md` (Dec 17). |
| COUNCIL-TOKEN-1217 | EXECUTED | Formal `[RESULT]` Dec 17 12:28Z — 6 minutes after dispatch; member reports on file (`COUNCIL-TOKEN-RESEARCH-CLAUDE/CHATGPT/MUSE-2026-12-17.md`, consolidated draft). |
| SONNET46-PIN-CHECK-1217 | ABANDONED | Split outcome: the Muse-side pin sweep was verified clean Dec 17; the PC-side sweep RESULT was still owed at Dec 18 (MEMORY.md) and never arrived. |
| FREEZE-LIFTED-1217 | NEVER RECEIVED | See §1 (2.1.351 upgrade). |
| COUNCIL-PHASE1-1217 | EXECUTED | Phase 1 is the approved token package's baseline week (Dec 17–23), which is running by design; evidence: `baseline/baseline-log.md` in hidden_files. |
| ROUTING-PROOF-PRIORITY-1217 | ABANDONED | Proof was attempted (reissues created; d4jpr3→o8ktfh landed) and failed: routing proof 0/3 all day Dec 17 (`memory/2026-12-17.md`). |
| ATHLETE-COACH-OTA-1217 | EXECUTED | Relay of the owner's OTA reversal; board post yizoe4 recorded in QUEUE.md as sent (supersedes gdio9b). |
| ROUTING-VIA-COORDINATOR-1217 | SUPERSEDED | Replaced the same afternoon by EXECUTE-NOW-1217's safeguard addendum approach. |
| AUDIT-RECONCILE-1217 | EXECUTED | Executed Muse-side: Gemini Reviews A/B/C completed Dec 17 (`gemini-reviews/` folder) and the 56-closure item-by-item reconciliation completed Dec 17 evening. |
| PC2-DISK-PRIORITY-1217 | NEVER RECEIVED | See §1. |
| CHATGPT-RELAY-PROOF-1217 | ABANDONED | A ChatGPT council report exists, but it arrived by the owner pasting it into chat (filed Dec 17 as such). The automated round-trip this dispatch was to prove was never demonstrated; still listed unproven Dec 18. |
| P0-EXECUTION-1217 | SUPERSEDED | Replaced the same day by EXECUTE-NOW-1217 (18:03Z, + safeguard follow-up 18:09Z). |
| EXECUTE-NOW-1217 | ABANDONED | Received and acted on — one reissue (o8ktfh) was created and claimed — but the claim landed in a general-mode session without shell/GitHub and blocked; routing stayed 0/3. The line is now governed by P0-1218. |

### Dec 18 (5)

| Dispatch | Class | Evidence |
|---|---|---|
| PC2-CAPABILITY-1217 | NEVER RECEIVED | See §1. (Sent Dec 17 8:58 PM ET = Dec 18 01:58Z.) |
| CLAIM-GUARD-STAGE-1217 | NEVER RECEIVED | See §1. |
| PC2-CAPABILITY-1217-AMEND | NEVER RECEIVED | Same silence as its parent; no trace. |
| P0-DIAG-1218-PC1 | PENDING (L4) | Sent Dec 18 5:43 AM ET with a 30-min ACK deadline; the 6:15 AM ET runonce check renders the verdict. Not scored in the four classes. |
| P0-DIAG-1218-PC2 | PENDING (L4) | Same. |

---

## 3. Dec 13 baseline set (25 dispatch IDs) — compact reconciliation

Dec 13 was the one day the loop visibly worked (PC1 fix wave, Drive channel proven). Even so, per-item evidence is thin for most of the day's broadcast traffic.

| Class | IDs | Evidence notes |
|---|---|---|
| EXECUTED (7) | DECISIONS-1213 · COORD-AUTONOMY-1213 · DRIVE-CONNECT-PC1-1213 · DRIVE-CONNECT-PC2-1213 · DRIVE-WORKER-AUTH-PC1-1213 · DRIVE-WORKER-AUTH-PC2-1213 · OWNER-AUTH-1213 | DECISIONS-1213: reply + Drive file `DECISIONS-1213.PC1.ack.md` (PC1 leg only — no PC2 ACK has ever existed). COORD-AUTONOMY: 2 working replies. DRIVE-CONNECT-PC1: Drive file `DRIVE-VERIFY-PC1-1213.PC1.result.md`. DRIVE-CONNECT-PC2 + both WORKER-AUTH dispatches: outcome proven Dec 15 when Muse read PC2's worker-written CONNECT-TEST-PC2 + heartbeat in Drive. OWNER-AUTH-1213: the standing authorization itself, in force and cited by later records. |
| SUPERSEDED (4) | DRIVE-WORKER-AUTH-1213 · DRIVE-WORKER-AUTH-PC1-ADDENDUM-1213 · DRIVE-WORKER-AUTH-PC2-ADDENDUM-1213 · P0-AMEND-1213 | The combined auth dispatch and its addenda were absorbed into the per-PC auth dispatches; P0-AMEND amended the P0-IMPACT pair, a line overtaken by the Dec 13 evening execution model and the Dec 14 MASTER-PLAN thread. |
| NEVER RECEIVED (14) | VERSION-VERIFY-PC1-1213 · VERSION-VERIFY-PC2-1213 · AUTONOMY-1213 · CONTINUOUS-LEARNING-1213 · PERMFIX-PC2-1213 · PERMVERIFY-PC1-1213 · P0-IMPACT-PC1-1213 · P0-IMPACT-PC2-1213 · PROMPTWATCH-1213 · APPROVED-1213 · INTERACTIVE-PC1-1213 · INTERACTIVE-PC2-1213 · DIAGNOSE-PC2-1213 · BUSINESS-PARALLEL-1213 | No per-item trace in any channel. Several were broadcast directives rather than tasks. Two deserve note: PERMFIX-PC2-1213's outcome is explicitly unproven in the register (TIMELINE §C-H6 — the Settings Guard question was never closed), and the VERSION-VERIFY pair left the fleet's running version unestablished from day one — the same gap FREEZE-LIFTED-1217 ran into on Dec 17. |
| ABANDONED (0) | — | — |

---

## 4. Counts

**Dec 14–18 window (72 IDs, the L2 denominator):**

| Class | Count |
|---|---|
| EXECUTED | 29 |
| ABANDONED | 12 |
| SUPERSEDED | 16 |
| NEVER RECEIVED | 13 |
| PENDING (L4 diagnostic, unscored) | 2 |
| **Total** | **72** |

**Dec 13 baseline (25 IDs):** EXECUTED 7 · ABANDONED 0 · SUPERSEDED 4 · NEVER RECEIVED 14.

**All 97 IDs:** EXECUTED 36 · ABANDONED 12 · SUPERSEDED 20 · NEVER RECEIVED 27 · PENDING 2.

Pattern worth stating plainly: the EXECUTED share collapses over time. Dec 13–14 dispatches executed at roughly half or better (the interactive coordinator era, replies + PR wave). Dec 16–18 execution is concentrated in items Muse's own lane or council sessions could complete locally (research deliverables, the Mastery prototype, WeFam) — **no PC-worker dispatch sent after Dec 15 produced a verified work product through the dispatch channel**, and every fix aimed at the execution loop itself (ROUTING-FIX, SYSTEM-FIX, EXECUTE-NOW, CAPABILITY, FREEZE-LIFTED) is in the ABANDONED / NEVER RECEIVED / SUPERSEDED columns, none in EXECUTED.

---

## 5. Verification debts on EXECUTED items (not queue items, but owed)

- **SUPABASE-SECRET-1214** — secret-off is agent-reported; Muse's independent verification was owed Dec 14 and is still owed.
- **HB-GRADER-FIX-1214 (fix leg)** — "fix ready, 14 tests pass, review said ship" is PC1-reported only; the live-site verification never happened. (The correction leg is queue item Q8 below.)

---

## 6. The surviving work queue

Dispatches that are **still genuinely actionable** — not executed, not superseded — once the execution path is repaired. Ordered by operational value, not dispatch date.

| # | Item (source dispatch) | What remains to do |
|---|---|---|
| Q1 | **PC2-CAPABILITY-1217 + AMEND** | Capability gating across all workers (claim only what the session can execute) + classification of the 53 blocked tasks. The gating half is now inside P0-1218's repair scope; the 53-task classification is still owed as a deliverable. |
| Q2 | **FREEZE-LIFTED-1217** | Claude Code 2.1.351 upgrade, PC1 first, with the pre-upgrade audit + verification gate; PC2 only after PC1 verifies. Until this lands, the fleet's running version is unestablished — every other diagnosis sits on that unknown. |
| Q3 | **WORKER-ROUTING-FIX-1216** | F1 heartbeat v2 (last-claim/queue fields), F2 oldest-unblocked selection incl. set-aside, F3 verifier correction. Now the named repair work inside P0-1218; listed here so it is not lost when the incident closes. |
| Q4 | **PC2-DISK-PRIORITY-1217** (successor to PC2-DISK-SURVEY-1217) | Read-only disk survey of PC2's C: drive (96% full) with cleanup list, estimated recovery, risk per item. Deletions stay owner-gated (decision #9). |
| Q5 | **CLAIM-GUARD-STAGE-1217** | Stage the tested claim-guard fix on PC1 (do not touch the live guard) + write the ~2-min owner install instructions. Unblocks the owner install step that has been waiting since Dec 14. |
| Q6 | **SYS16-DRILLS-1216** | Run the two recovery drills (kill-mid-task; PC1→PC2 takeover after lease expiry) and file the evidence. Gates the PR #90-class worker changes per the Dec 16 approval. |
| Q7 | **MONITOR-FIX-1217** (board xdvtm5) | Remove retired m21-project-manager + d01-discord-forwarder from the infra monitor's expected list. $0, routine, still open on the board. |
| Q8 | **HB-GRADER-FIX-1214** (evidence leg) | Produce the correction evidence for the original 834 wrong records. Note: the larger 4,651-record correction is a separate owner-sequenced item (LAST priority; board pkc3hl/uxe0h5) and is not part of this queue entry. |
| Q9 | **HB-PR6-FIX-1217** | Verify on Kyle's repo that the approved 3-line fix landed on PR #6 and branch tests are green. Payment commits stay gated until this evidence exists. |
| Q10 | **HB-PRICING-KYLE-1217** | Confirm the consolidated pricing ask actually reached Kyle and chase the answer — it gates all live HiddenBag Stripe work. |
| Q11 | **HB-JS-TESTS-1214** | Run the HiddenBag JavaScript tests and report pass/fail counts + launch impact per failure. Evidence never produced since Dec 14. |
| Q12 | **WEFAM-CLOSEOUT-1215** + **WEFAM-STAFF-LOGINS-1216** | Close-out bundle: confirm the "Muse LiveTest" record is deleted, produce the firewall rule name/settings + production Sheet link, and create the individual staff logins (Jemile Weeks, Julie Jenkins). |
| Q13 | **TITLESCORE-PR-1214** | Produce the PR number for the already-written hvicr3/tjzcqd changes (opening approved; production deploy NOT approved). |
| Q14 | **SONNET46-PIN-CHECK-1217** (PC leg only) | Run the Sonnet 4.6 pin sweep on PC1/PC2 and report. Muse-side leg already verified clean. Time-sensitive: the model was delisted Dec 17. |
| Q15 | **CHATGPT-RELAY-PROOF-1217** | Demonstrate one automated ChatGPT round-trip (dispatch → response) or formally close the council seat's automation claim. A pasted report does not count. |
| Q16 | **PLAYBOOK-ADOPT-1214-REROUTE** (board r4j1ez) | Adopt the two playbook rules (model-change retest + acceptance-first template). Small, still open on the board since Dec 14. |
| Q17 | **PETEYPETE-QA-1215** (verification leg) | PP-1002 admin/Stripe verification. Blocked on the owner providing a working PeteyPete admin sign-in (saved login is dead) — actionable the moment that owner item clears. |
| Q18 | **PC1-21-ACCEPTANCE-1214** | The unattended-cycle acceptance proof (Drive-witnessed cycles). Subsumed in practice by P0-1218's definition of done #6 (multiple consecutive assignments, automatically returned, independently verified) — listed so the acceptance debt is discharged by the incident's proof, not forgotten. |

**Deliberately excluded from the queue:** BOARD-CLEANUP-AUDIT-1216 (work completed by substitution in Muse's lane; the frozen set was dispositioned by the owner's Dec 17 decisions — nothing operational remains), AGENT-FEED-DISCUSS-1214 and the Dec 13 broadcast directives (aged out; their context no longer exists), EXECUTE-NOW-1217 / ROUTING-PROOF-PRIORITY-1217 (their proof obligation now lives in P0-1218 L4/L8), and the MASTERY design series (settled by the platform approval + shipped prototype).
