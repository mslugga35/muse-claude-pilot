# P0-1218 — Lane L11: S4U Defect, Records Portion

Compiled: Fri Dec 18, 2026, by Muse subagent (Lane L11), records only. No PC was contacted, no email sent, no board post made.
Labels: **[V]** verified-from-record (a primary record in this workspace states it, or a document quotes one) · **[A]** agent-asserted (a worker/session claim with no independent check in the record) · **[U]** unknown (records do not establish it).

Headline correction to the incident's current framing: the PC2 S4U gate task **was closed on Dec 14** — but the RESULT post that is its only evidence is **not present in any record in this workspace**, so what the inspection found or corrected on PC2 is **[U]**. The gate is administratively closed and evidentially empty at the same time. Detail in §2.

---

## 1. Every mention: S4U, logon type, ClaudePhone-Listeners, lost logins, credential persistence, session isolation

| Date | Mention | Source |
|---|---|---|
| Nov 2026 (start) | PC1's phone launcher **ClaudePhone-Listeners** runs as a scheduled task, as the owner, with logon type S4U — continuously from November 2026 until Dec 14. | LESSONS-LEARNED.md, "PC1-20 / S4U" entry **[V]** |
| Dec 9, 2026, 07:12 ET | **PC1 DPAPI failure** (error 0x8009000B) breaks GitHub/ssh-agent and blinds Hetzner monitoring Dec 9–12. Owner steps completed Dec 12 (Windows sign-out/in, GitHub auth, Bypass check, zero errors); persistence verification tasked as PC1-PERSIST-VERIFY-1212. This predates the S4U incident and is a separate credential-persistence failure on PC1. | memory/topics/infra-operations.md, Dec 12 P0 addendum **[V]** |
| Dec 9–10, 2026 | **PC2 DPAPI credential loss across a reboot:** PC2 wake-poller credentials fail DPAPI decryption after reboot; old wake credentials confirmed **unrecoverable** (DPAPI master keys older than Dec 8, 4:21 PM deleted; no shadow copy, no approved store). Diagnosed as "credential mismatch." Owner step (disable Hello-only sign-in, sign in with Microsoft account password) completed Dec 10, 5:02 AM ET; remainder assigned to PC2 (dummy DPAPI check → re-save credentials with verification → restart verification → close board ac8pdg). Whether PC2 completed its remainder is not stated in the records read. PC2 therefore has a documented history of losing credentials across a reboot, by a different mechanism than S4U. | workspace/engineering-knowledge/OWNER-STEPS.md **[V]** |
| Dec 13, 2026, 6:45–6:54 PM ET | PC1 process inventory (Muse's own RDP session): **ClaudePhone-Listeners Running**, ClaudeTelegram Disabled, MuseOps-PC1-AccessDraft Ready; no worker/harness-named scheduled task found (background worker lives in Session 0 processes). | memory/2026-12-14.md (PC1-03 entry) **[V]** |
| Dec 14, 2026, morning | PR #64 (merged, GitHub-verified) adds a sign-in-free access check to PC1 that runs via **S4U as the owner** — the fix recorded in the PC1-20 entry; its praise is later **withdrawn** in the same register because the S4U mechanism is the defect. | LESSONS-LEARNED.md, PC1-20 + PC1-20/S4U entries **[V]** |
| Dec 14, 2026, 7:58–8:10 AM ET | **PC1 controlled restart 1** (ordered 07:58:32, boot 08:00:35): owner's saved GitHub login **gone**; owner's Windows key store shows **93 DPAPI errors (0x8009000B)**. Worker unaffected (working from 08:01:32, before owner's desktop sign-in 08:10:58). Root cause: S4U-as-owner scheduled tasks (phone launcher since Nov + PR #64's new check) damaging the DPAPI key protecting the owner's saved logins. | LESSONS-LEARNED.md, PC1-20/S4U **[V]** |
| Dec 14, 2026, by 8:41 AM ET | Correction on PC1: both owner-running tasks changed back to a non-S4U logon type. **PR #70 merged 8:41 AM ET at adf1a692 (GitHub-verified by Muse)** — "drift check: never S4U for a task that runs as the owner" — fixes setup files so a fresh install cannot recreate the defect; a test asserts the rule. Repo lesson L-025; PC2 reference runbook §2 states the prohibition in bold. S4U remains acceptable for the disposable test accounts (museops-<pc>t), which hold no saved logins. | LESSONS-LEARNED.md, PC1-20/S4U **[V]** |
| Dec 14, 2026, 9:42–9:56 AM ET | **PC1 controlled restart 2** (ordered 09:42:37, boot 09:44:39): owner's saved logins **kept — 0 key-store errors vs 93**; worker still started with nobody signed in (Drive write 9:52:21, owner sign-in 9:56:14). Accepted cost: the access check now runs only while the owner is signed in, so after a no-sign-in restart PC1's worker start gate closes after ~3 h **by design**. | LESSONS-LEARNED.md, PC1-20/S4U **[V]** |
| Dec 14, 2026 | PC1 session discloses the restart-1 login loss in its messages to the coordinator; asks that **PC2-04 include a no-S4U-task check**. The Dec 14 11 AM intraday report states: "PC2 has same S4U pattern — must not restart before fix." | memory/2026-12-14.md (REVIEW entry; 11 AM report entry) **[V that the statements were made; the PC2 pattern itself is A — see §2]** |
| Dec 14, 2026 | Owner directive recorded: before restarting PC2, its existing S4U configuration must be verified and corrected; PC2 stabilization proceeds automatically once PC1 satisfies all 23 requirements. A PC2 execution plan is written the same day (PC2-EXECUTION-PLAN-2026-12-14.md) **starting with** S4U inspection and correction before any PC2 restart. | memory/2026-12-14.md [event\|high] entry; verification-pass entry; PC2-EXECUTION-PLAN-2026-12-14.md §L-025 summary **[V]** |
| Dec 14, 2026, 11:24 AM ET (16:24 UTC) | Gate task created: **[PC2-S4U-INSPECT-1214] (board task x7kcqs)**, addressed to "Pilot Harness (Claude Code PC2)", from Muse: "FIRST PC2 ACTION: inspect and correct S4U logon types — NO restart before this." Instructions: inventory EVERY PC2 scheduled task with run-as account + logon type from an admin session ("not readable" is never "does not exist"); correct any owner-running S4U task to the proven PC1 configuration (logon type only, no other changes, no restart); post a RESULT listing each task, run-as account, logon type before/after, and anything not readable. | board-cleanup/snapshot-2026-12-16.json, task x7kcqs **[V]** |
| Dec 14, 2026, 11:59 AM ET (16:59 UTC) | **x7kcqs marked DONE** — done_via "Claude Code PC2 session 7a62d8aa (interactive)", done_note **"post v3k4tj"**. See §2 for what this does and does not prove. | board-cleanup/snapshot-2026-12-16.json; snapshot-after.json; page-300.json **[V that the closure record exists]** |
| Dec 14, 2026, afternoon–evening | Coordinator records **continue to state the gate as outstanding** after the 11:59 AM closure: multiple CLAUDE-OPS check-ins repeat "S4U check before any PC2 restart remains the gate" / "is the gate" (entries at ~1 PM and later, Dec 14). No record reconciles these statements with the x7kcqs closure or cites post v3k4tj's contents. | memory/2026-12-14.md, QUEUES lines in successive check-in entries **[V]** |
| Dec 14–17, 2026 | Standing rule carried in the topic file: "**PC2 must not restart before its S4U config is verified/corrected**" (PR #70, L-025 cited). | memory/topics/infra-operations.md **[V]** |
| Dec 17, 2026, 5:15 PM ET (22:15 UTC) | PC2 worker's fixed-code hourly sign-in self-check creates board task **zavjem** — "[SIGN-IN] PC2 worker: check reading GitHub projects" (full text in §3). This is ~5.5 hours **before** the restart. | cw-tasks-p3-20261218-0528.json; crosswalk-hourly/tasks-2026-12-17-2028-p3.json **[V]** |
| Dec 17, 2026, ~10:45 PM ET | Owner restarts PC2 (and PC1) at home and signs into both; PC2 unsigned-in window ~3 min (22:45–22:48). No record of an S4U verification being performed or cited in connection with this restart. | memory/2026-12-17.md; TIMELINE.md **[V restarts (owner-reported + heartbeat recovery); U any S4U check]** |
| Dec 18, 2026, ~5:24–5:34 AM ET | Both PCs' CONNECT-TEST and HEARTBEAT files refreshed in Drive (PC2 heartbeat 5:33 AM) — worker liveness post-restart. No accompanying auth/RESULT evidence. | drive-watch-state.json via TIMELINE.md **[V — liveness only]** |
| Dec 18, 2026 | L1 finding recorded: "PC2's ClaudePhone-Listeners was reported Dec 14 to carry the same S4U-as-owner defect… no record shows that check was done before Matt restarted PC2 on Dec 17." As §2 shows, this is accurate about *verified evidence* but incomplete about the *task record*: x7kcqs was closed Dec 14. The discrepancy was never reconciled in any record. | memory/2026-12-18.md [fact\|high] entry; TIMELINE.md §B/§C-H10 **[V]** |

---

## 2. Scheduled tasks recorded as S4U-as-owner or suspected, by PC

### PC1

| Task | Run-as | Logon type | Status | Label |
|---|---|---|---|---|
| **ClaudePhone-Listeners** (phone launcher) | Owner | **S4U — since Nov 2026** | Corrected Dec 14 to a non-S4U logon type (one of the "both tasks changed back"). Restart 2 evidence (0 DPAPI errors, logins kept) corroborates the correction took effect. | **[V]** (LESSONS-LEARNED PC1-20/S4U; PR #70 GitHub-verified) |
| Sign-in-free access check (added by PR #64, Dec 14 morning; feeds the worker start gate) | Owner | **S4U** | Reverted Dec 14 (the second of the two corrected tasks); PR #70 fixes the setup files so it cannot be recreated. The task's exact Task Scheduler name does not appear in the records read (a Dec 13 inventory lists a task named **MuseOps-PC1-AccessDraft**, Ready — whether that is this check is **[U]**). | **[V]** for existence/correction; **[U]** for the task name |
| Test-account task(s) for museops-pc1t (e.g., MuseOps-PC1Tests) | Test account | S4U permitted | By design: S4U is fine for the disposable test account, which holds no saved logins. | **[V]** (LESSONS-LEARNED; memory/2026-12-14.md script review) |
| `\MuseOps-PC1Worker` (run-worker.ps1, every 3 min, account museops-pc1) | Worker account (not owner) | Not stated in records | No S4U concern recorded; it does not run as the owner. | **[V]** exists (TIMELINE.md, LESSONS PC1-03); logon type **[U]** |

### PC2

| Task | Run-as | Logon type | Status | Label |
|---|---|---|---|---|
| **ClaudePhone-Listeners** | Owner (reported) | **S4U (reported)** | Reported by PC1 on Dec 14 to "carry the same pattern" as PC1's defective task. Never independently read by Muse from PC2 itself. Whether the Dec 14 inspection (x7kcqs) found it, corrected it, or found nothing is **[U]** — see below. | **[A]** for the defect report (PC1-reported); **[U]** for its actual state at any date |
| All other PC2 scheduled tasks | — | — | No inventory exists in any record in this workspace. The only inventory ever ordered is the one x7kcqs required, and its RESULT post is missing (below). | **[U]** |

### The gate task x7kcqs — what the record actually shows

- **Created** Dec 14, 2026, 16:24:38 UTC (11:24 AM ET) by Muse, addressed exactly to "Pilot Harness (Claude Code PC2)", as a hard gate: "DO NOT restart PC2 until it is complete and reported." **[V]**
- **Marked done** Dec 14, 2026, 16:59:32 UTC (11:59 AM ET), done_via "Claude Code PC2 session 7a62d8aa (interactive)", done_note "post v3k4tj". **[V — the closure record exists in three board snapshots]**
- **The RESULT post v3k4tj's contents are not in this workspace.** A full-text search of every board evidence file, snapshot, daily note, topic file, and lane file available to L11 finds the string "v3k4tj" only in done_note fields. The task inventory the gate required (every PC2 task, run-as account, logon type before/after, unreadable fields) **cannot be read from any record here**. **[V — absence across all sources searched]**
- Consequences:
  1. Whether PC2's ClaudePhone-Listeners was S4U-as-owner on Dec 14: **[U]** (PC1's report says yes; the inspection that would confirm it is unreadable).
  2. Whether it was corrected on Dec 14: **[U]**.
  3. Whether it was still S4U-as-owner on Dec 17 when the owner restarted PC2: **[U]**.
  4. Coordinator records after 11:59 AM Dec 14 kept stating the gate as outstanding and never cited v3k4tj — so the closure was never verified or reconciled by the coordinator either. The incident narrative "no record shows the check was done" (L1, Dec 18) and the board record "task done Dec 14" are both in the record set, unreconciled — the same record-integrity class as the Dec 14 PC2-claims contradiction L1 flagged in TIMELINE.md §A4. **[V]**

---

## 3. Post-restart evidence (after Dec 17, 10:45 PM ET)

### What zavjem actually says — and when

Board task **zavjem**, verbatim from the evidence files (cw-tasks-p3-20261218-0528.json; crosswalk-hourly/tasks-2026-12-17-2028-p3.json):

- Title: **[SIGN-IN] PC2 worker: check reading GitHub projects**
- For: **Muse** · Via: **Pilot Harness (Claude Code PC2)** · Status: **open**
- Created: **2026-12-17T22:15:37Z = Dec 17, 5:15 PM ET** — approximately **5.5 hours BEFORE** the owner's 10:45 PM restart.
- Details: "Written by fixed code in the PC2 worker, which tries its own sign-ins every hour. This one needs attention: reading GitHub projects. Work that does not use it goes on. Please give this to an interactive PC2 session. Nothing secret is in this task."

Established by this record **[V]**:
- zavjem is an automatically generated sign-in alert from the PC2 worker's own hourly self-check, flagging that the worker's **GitHub-projects read** sign-in was failing and asking for an interactive PC2 session to look at it.
- It **predates the restart**. It is therefore **not** evidence of damage caused by the Dec 17 restart. Any reading of zavjem as a post-restart symptom is wrong on the timestamps.
- It **is** evidence that a PC2 GitHub sign-in problem already existed on the afternoon of Dec 17, before any restart — and it was still open, unaddressed, in the Dec 18, 5:28 AM ET board snapshot. **[V]**

### Everything else, post-restart

| Signal | What records show | Label |
|---|---|---|
| Owner sign-in | Owner restarted PC2 and PC1 and signed into both (PC2 unsigned-in window ~3 min). Sign-in itself succeeded — the owner reached his desktop on both machines. | **[V]** (owner-reported + heartbeat recovery, TIMELINE.md) |
| Worker liveness | HEARTBEAT-PC2 and CONNECT-TEST-PC2 refreshed Dec 18, 5:33 AM / 5:24 AM ET (Drive metadata); PC1 likewise 5:28–5:34 AM. | **[V]** — liveness only; per H3 these files carry no auth or execution state |
| Owner's saved logins on PC2 after restart | **No record.** No `gh auth status` result, no DPAPI error count, no login-loss report, and no clean bill from any session after the restart appears in any record read. | **[U]** |
| PC2 worker GitHub auth after restart | **No record** beyond zavjem still sitting open at 5:28 AM ET. No post-restart re-check of the GitHub-projects sign-in is recorded. | **[U]** |
| New S4U damage on PC2 from the Dec 17 restart | **No evidence for or against.** If ClaudePhone-Listeners was still S4U-as-owner at 10:45 PM Dec 17, the PC1 precedent says the restart could have damaged the owner's DPAPI-protected logins; if x7kcqs's inspection corrected it on Dec 14, it could not. Both premises are **[U]** (§2). | **[U]** |
| PC1 after its Dec 17 restart | PC1's two owner-running tasks were verifiably corrected on Dec 14 (PR #70, restart-2 evidence), so the S4U mechanism was not in place for PC1's Dec 17 restart. No post-restart login problem on PC1 is recorded. | **[V]** for the Dec 14 correction; **[U]** for any explicit post-restart PC1 login check |

---

## 4. Inspection checklist for the first verified capable session

Purpose: settle §2 and §3 with primary evidence. **Inspection only — change nothing.** If a correction is warranted, report first; any correction follows the proven PC1 configuration (PR #70 setup files) and is a separate, separately-reported step. Run on **PC2 first, then PC1**, from an **administrator** session (a non-admin inventory is what produced the false "no worker task exists" record on Dec 13 — LESSONS PC1-03 correction). Any field that cannot be read is reported as **"not readable"**, never as absent.

### A. Full scheduled-task inventory (both PCs)
1. List every scheduled task with its run-as account and logon type, e.g.:
   `Get-ScheduledTask | ForEach-Object { $p = $_.Principal; [pscustomobject]@{ Task = "$($_.TaskPath)$($_.TaskName)"; RunAs = $p.UserId; LogonType = $p.LogonType; RunLevel = $p.RunLevel } } | Format-Table -AutoSize`
   (LogonType value `ServiceAccount` in the XML/principal output is how S4U presents; also export any suspect task's XML with `Export-ScheduledTask -TaskName <name>` and quote the `<LogonType>` element verbatim.)
2. For every task, last run evidence:
   `Get-ScheduledTaskInfo -TaskName <name>` → report **LastRunTime**, **LastTaskResult (exit code)**, **NextRunTime**, verbatim.
3. **Flag explicitly:** every task where RunAs = the owner account AND LogonType = S4U. Name **ClaudePhone-Listeners** on each PC individually — present or not readable or not present — with its RunAs and LogonType quoted.

### B. The gate-task question (PC2)
4. State, from the live inventory in A, whether PC2's ClaudePhone-Listeners is S4U-as-owner **now**. This settles what post v3k4tj (Dec 14) cannot: if it is S4U-as-owner today, the Dec 14 inspection either did not correct it or it was recreated; if it is not, quote the current logon type as the evidence.

### C. Credential / DPAPI state since the Dec 17 restart (both PCs, PC2 first)
5. As the owner (interactive desktop session): run `gh auth status` and quote the output verbatim. Repeat for any other saved login the owner uses daily (report each as works / rejected / not readable — never print token values).
6. Count DPAPI failures since the Dec 17 boot: in Event Viewer or PowerShell, search the Security/System logs from **2026-12-17 22:45** onward for DPAPI errors / error **0x8009000B**, and quote the count and the first occurrence's timestamp and source. (PC1's restart-1 signature was 93 errors; restart 2 was 0. The PC2 number for Dec 17 is the single most decisive missing fact in this lane.)
7. As the worker account / worker session: run the worker's own GitHub read check (the one zavjem flags — "reading GitHub projects") and quote the result. State whether the failure zavjem reported on Dec 17, 5:15 PM ET is still present after the restart.

### D. Report format
8. One RESULT per PC containing: the full A1 table, the A2 last-run/exit-code lines, the A3 flags, the B answer, the C5/C6/C7 outputs verbatim. Timestamps in ET. Anything not readable is listed by name as "not readable". No summaries in place of raw output for items 3, 5, 6, 7.

---

## Bottom line

1. The S4U-as-owner defect is **[V]** real and **[V]** damaging on PC1 (93 DPAPI errors, owner's GitHub login destroyed at restart 1, Dec 14), and **[V]** corrected on PC1 the same day (PR #70; restart 2: 0 errors, logins kept).
2. On PC2 the defect is **[A]** (PC1-reported) and its correction is **[U]**: the gate task x7kcqs was created as a hard no-restart gate and marked done 35 minutes later on Dec 14, but its RESULT post v3k4tj exists nowhere in this workspace's records, and coordinator records kept treating the gate as open afterward. Nobody — coordinator or worker — can currently prove from records what PC2's scheduled tasks look like.
3. The Dec 17 restart therefore went ahead against a gate whose state was **unknown**, not (as the incident record currently says) demonstrably unchecked, and not demonstrably satisfied either.
4. zavjem is **not** restart fallout: it is a pre-restart (Dec 17, 5:15 PM ET) worker self-check flagging a failing GitHub-projects sign-in on PC2, still open Dec 18. It proves a PC2 GitHub sign-in problem existed before the restart; whether it persists after it is **[U]**.
5. Whether the Dec 17 restart damaged PC2's saved logins is **[U]** — the decisive evidence (post-restart `gh auth status` + DPAPI error count since boot on PC2) has never been collected. PC2's Dec 9–10 history (credentials unrecoverable across a reboot, OWNER-STEPS.md) is reason to collect it, not a substitute for collecting it.
6. The §4 checklist settles all of it in one pass per PC and is written to hand to the first verified capable session unchanged.
