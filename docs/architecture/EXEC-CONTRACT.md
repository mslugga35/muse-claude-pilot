# P0-1218 Phase B: broker ⇄ sandbox contract (v1, lead-defined; both sides build against this)

Owner-approved scope: OWNER-DECISIONS v142, 2026-12-18 ~8:40 ET (board task wu2i3r).
Roles: BROKER = the existing worker process (Windows user museops-<pc>, holds every key). SANDBOX = museops-<pc>x, a keyless account whose only
secret is its own DPAPI-encrypted Claude token; started by task MuseOps-<PC>Exec (LogonType Password, on demand; the broker may START it only).
Base folder: C:\ProgramData\MuseOps\<PC>-exec\ with app\ (code, admin-only write), in\ (broker write, sandbox read), out\ (sandbox write,
broker read), work\ (sandbox only). Config: the admin-only config.json gains `"exec": { "enabled": true, "base": "...\\<PC>-exec", "task":
"MuseOps-<PC>Exec", "limitMinutes": 45, "budgetUsd": 5 }`. Missing or disabled = exec is off (fail closed).

## Board routing (broker side)
- **SUPERSEDED for routing (P0-1218, 12-19): see ROUTING-CONTRACT.md.** With the shared worker key (owner: no separate key) an `[EXEC]` task is
  addressed to the worker's own board name or left unassigned; `Exec Worker PCn` is used only once a separate exec key exists (otherwise refused `EXEC_ROUTE`).
- Exec role board name (separate key only): exactly `Exec Worker PC1` / `Exec Worker PC2` (harness-names.json `machines.<PC>.exec`). Exact match only, no variants.
  The REVIEW role must never match an exec name (today "Exec Worker PC1" would be a 'variant' via tag + "worker": fix that).
- Kind: title starts `[EXEC] ` → kind 'exec'. The exec role takes ONLY kind exec, addressed to its exact name (or unassigned + `[EXEC]`),
  with the same trust filters as today, and is never offered review/dev/general tasks. Refusal reasons: EXEC_NOT_INSTALLED (exec off), plus the existing ones.
- Interactive-only title marker, employer isolation: unchanged, they apply first.

## Job (broker → sandbox): in\<id>\
- `job.json` (written as job.tmp, then renamed): `{ "taskId": "<6 a-z0-9>", "nonce": "<32 hex>", "title": "...", "details": "...", "repo": "<listed repo or ''>",
  "plan": <true for an [EXEC] [PLAN] task, else false>, "limitMinutes": 45, "budgetUsd": 5, "createdAt": "<ISO>" }`. title/details are the board text, untrusted. `plan: true` makes the runner start claude with only Read, Glob, Grep, Edit and Write (no shell, no web) and check its init event; the runner also treats a `[EXEC] [PLAN]` title as a plan when the field is missing.
- `src\` (only when the task names exactly one listed repo): the broker's fresh shallow copy, files only (git checkout-index), no .git, no credentials.

## Result (sandbox → broker): out\<id>\ then out\<id>.json LAST (written .tmp, then renamed)
- `out\<id>\summary.md`: at most 8 KB, what was done, for the RESULT post.
- `out\<id>\files\**`: artifacts. Text extensions only (.md .txt .json .csv .log .html .js .ts .py .ps1 .sh .yml .yaml .xml .sql .css),
  at most 60 files and 1 MB in total, no links.
- `out\<id>\change.patch`: only when src\ existed. A unified diff (git diff --no-color --binary is NOT allowed: text only) of the work copy vs src.
- `out\<id>.json`: `{ "taskId", "nonce" (echo), "status": "DONE"|"BLOCKED"|"FAILED"|"TIMED_OUT"|"ERROR", "reason": "<=200 chars", "seconds", "files": ["rel", ...], "hasPatch": bool, "usage"?: {...} }` (`usage`: see Result fields below).
  BLOCKED = the task needs owner credentials, production or anything outside the scope (the reason names it, `needs: ...`).

## Broker after the result
1. Validate: nonce match, the size and extension caps, no links, `looksSecret` on every file → any failure = status ERROR, nothing published.
2. Publish to the private repo mslugga35/worker-changes with the existing key, on ref `results/<pc>/<id>` (NOT `pc[12]/<id>`, which apply --auto reads):
   summary.md + files/. If hasPatch: ALSO the existing dev publish of change.patch on `pc<n>/<id>` (`<repo>.patch`), so the existing review +
   apply chain handles code.
3. Board: write the outbox entry itself (the existing deliverOutbox posts + closes with the claim token). DONE → close with the artifact link(s).
   BLOCKED → block with the `needs:` note and add one triage task for Muse. FAILED/TIMED_OUT/ERROR → retry once on a later check; a 2nd failure blocks + Muse triage.
4. Review task: for `[EXEC]` with a patch → the existing review task. Results-only tasks → a review task only when the task text asks for review.
5. Liveness vs progress: the broker writes `progress.json` (taskId, step, at) at each step; a stale step with a fresh beat = HUNG (log + daily report).

## Sandbox runner (museops-<pc>x): app\run-exec.ps1 → app\exec-runner.js
1. Reset env: PATH from machine scope only, no NODE_OPTIONS/NODE_PATH/PSModulePath from user scope; absolute node and claude paths from app\exec.json.
2. Refuse to run when `networkClosed()` (suite-runner.js) is false → result ERROR "network open".
3. Clean its own leftovers first (reuse suite-runner `leftoversScript` pattern with its own task name).
4. Take the oldest waiting job (nonce not answered yet). Copy src\ → work\<id>\ (plain copy, no links) and `git init` + commit there to diff later.
5. Decrypt its own Claude token (DPAPI CurrentUser) into the child env only. Fresh CLAUDE_CONFIG_DIR = work\<id>\.claude-config.
6. Run `claude -p <prompt> --permission-mode default --tools Bash,Read,Glob,Grep,Edit,Write,WebFetch,WebSearch --allowedTools Bash,Read,Glob,Grep,Edit,Write,WebFetch,WebSearch
   --max-budget-usd <budget> --setting-sources ''` (no user settings, no MCP), cwd work\<id>\, in a job object (memory and process caps), killed at limitMinutes.
   The prompt has an untrusted-data header, the task text, and the output rules (write files to the out folder, write summary.md, end with STATUS DONE/BLOCKED + needs).
7. After: produce change.patch (text diff vs the initial commit) when src existed; enforce the caps; write out\<id>.json last. Clean leftovers again.

## Security-review amendments to the sandbox side (B4b, 2026-12-18)
- **Accepted owner risk (H1):** the AI runs as the same account, so it can DPAPI-decrypt its own token. The token is dedicated to the exec account,
  budget-capped and rotated. Revoke runbook: revoke it at the provider, re-encrypt a new one as museops-<pc>x, replace `tokenFile`. Known limit: that
  account's profile and HKCU can persist what a job writes there; a broker-side post-run sweep is a later item.
- **`reason` (H2/L1):** only a fixed string (`time limit`, `claude did not start`, `claude ended with an error (exit N)`, `no STATUS line`,
  `needs: see summary.md`, `LEFTOVERS`, `network open`, `unsafe folder`, `runner error`, `token found in output`) plus counts ("2 binary files
  excluded", "1 files dropped: looks secret"). Nothing the AI wrote is echoed. The free-text `needs:` is in summary.md (`Needs: ...`).
- **Result fields:** `out\<id>.json` also has `runStartedAt` (ISO, recorded BEFORE claude is spawned; refusals carry it too) and `stats`
  (`{tools:{name:count}, claudeSeconds}`). The broker rejects a result whose `runStartedAt` is missing or older than its job write (M5).
- **`usage` (owner 2026-12-18, subscription only):** every result written after claude ran carries `usage`, the LAST `rate_limit_event`'s
  `rate_limit_info` of the stream, whitelisted and nothing else of the stream: `status`, `resetsAt`, `rateLimitType`, `overageStatus`,
  `overageDisabledReason`, `overageEnabled`, `isUsingOverage`, `unifiedWindows.{five_hour,seven_day}.{utilization,resetsAt,status}`, plus
  `apiKeySource` from the stream's `system`/`init` event (never anything from the run's text: N2);
  strings at most 40 characters, finite numbers, booleans (anything else is left out by the runner). The broker validates it strictly: unknown
  keys are dropped, a value of the wrong type drops the whole `usage`. The worker merges it TIGHTEN-ONLY (it is untrusted): `apiKeySource`
  other than `none` = API billing (API_BILLING), extra usage on = OVERAGE_GUARD; both are STICKY (N1: the review worker's probe measures
  another credential, so only the owner clears them; logged EXEC_BILLING_STICKY with the field names); missing `apiKeySource`, missing,
  invalid or unknown usage = billing unknown (a trusted billing probe by the review worker's own Claude may clear it, at most every 3 h); "off" needs overageStatus `rejected` with an allowlisted overageDisabledReason and
  never counts as a fresh "off". A refused window (future reset, or none usable) in a result that is not DONE = outcome
  `EXEC_LIMITED`: nothing posted as a failure, no attempt counted, the claim of a shared-queue task released, the run record removed; runs wait
  (LIMIT_PAUSE) until the reset, at most 5 h ahead (an untrusted pause; a refusal without a usable reset = 5 h). After 3 LIMITED outcomes
  in a row for one task the next one is a normal failure (N2).
- **Claude config (M2):** the sandbox's `CLAUDE_CONFIG_DIR` is `work\<id>-cfg`, created after the source copy and outside it; top-level
  `.claude*` and `.exec` entries of the source copy are removed before the run and never part of the patch.
- **One job at a time (M5):** the runner deletes every `out\*.json` and `out\<x>\` before it starts a job. The broker must not enqueue a second job
  until it has consumed the first result. A job already answered must be removed from `in\` by the broker, or a later run can pick it up again.
- **Outputs (H2, M2):** every output (summary, each file, change.patch, reason) is scanned for the real token (raw, reversed, base64, base64url, hex,
  every 12-char chunk) and for secret shapes. A hit drops that item; a hit in the patch makes the whole result ERROR. `out\<id>\` is built in a private
  folder after the run and renamed into place.
- **Cleanup first (H3):** the leftovers cleanup runs right after claude returns, before anything is read; failure = ERROR with no outputs. claude runs in
  its own kill-on-close job object (exec-claude-job.ps1); on timeout the launcher is killed (it holds the only job handle) and a second hard timer
  ends the wait. stdout is read to `close`.
- **Environment (H4):** run-exec.ps1 starts node with a cleared environment block plus an allowlist (machine-scope PATH, Windows-API folders). git and
  claude get allowlisted environments (git: no system/global config, empty private HOME). Git Bash comes only from exec.json `gitBashPath`.
- **Files (M1, M4):** links and multi-name files are removed with lstat before staging and collecting; reads go through a descriptor with an
  fstat-vs-lstat check. The patch is built from a FRESH git repo of in\<id>\src with the swept work tree laid over it; the AI's `.git` is never read.
- **Cleanup of folders (M3):** work\<id>, work\<id>-out and the private staging folders are removed in a finally.
- **Start gate (account-setup review H3), every start, no claude on failure:** run-exec.ps1 checks the proof marker and `Test-ExecWsl` (from
  exec-wsl-probe.ps1; true = some WSL path usable = fail; missing file or error = fail); exec-runner.js then checks `networkClosed()` and that the token
  decrypts to more than 20 characters (never printed). A failure answers the waiting jobs ERROR `start gate: wsl|proof|network|token` and exits 4.
- **Protected names:** result files and patch paths that hit isolation.js `forbiddenPath` are dropped ("N files dropped: protected name"; a patch touching one is dropped whole).
- **Round 3 (N1-N5):** after the cleanup succeeds the runner removes `work\<id>-pub` and `-ref` again (a junction is unlinked, never followed),
  re-sweeps `out\`, creates both folders fresh and non-recursively and checks them with lstat; `out\<id>` is lstat-checked before and after the
  rename. Every path segment of a collected file is scanned for the token and capped (100 per name, 200 per path). PSModulePath is fixed to the
  Windows modules folder for claude and the token read. The result is written through a `wx` temp file; one retry, then exit code 5 (no crash loop).
  **The installer must write `proofSha256` (sha256 hex of `setup\passed.txt`) into `app\exec.json` when the proof passes;** the start gate (both
  run-exec.ps1 and exec-runner.js) fails `start gate: proof` on a missing value, a missing file or a different content.
## Broker implementation notes (B4a, binding for both sides)
- **Board key:** no new key. The exec role claims, posts and closes with the EXISTING worker key (owner scope: "all board/GitHub/publish actions
  via the existing worker as broker"). An optional `creds\crosswalk-exec-key.bin` is used instead when present. Exec posts carry `[EXEC PC1]` /
  `[EXEC PC2]`: results as `[HARNESS PCn] <status> <id> - [EXEC PCn] ...`, notices as `[ACK PCn] [EXEC PCn] <id>: ...`. With the shared key the
  posts come from a HARNESS_NUMBERS number with a worker label, so the worker never reads them as feedback (tested).
- **Exec outbox:** the broker writes results to `<worker home>\outbox-exec\<id>.json` (parseOutbox shape); the existing deliverOutbox posts
  and closes/blocks them with the worker's claim record.
- **Not answered yet, never ERROR:** the broker cannot delete `out\` (sandbox-owned), so an `out\<id>.json` from an earlier job of the same
  task stays there until the runner replaces it. A result counts only when `nonce` matches AND `runStartedAt` (ISO, Z, written by the runner
  before it spawns claude) is at or after the time the broker wrote that job's `job.json` (kept in `progress.json` as `jobAt`). Otherwise
  the broker keeps waiting until limit + 5 min (TIMED_OUT).
- **Result fields:** `stats` and any other unknown field are ignored (stats tool counts are logged). The result file may be up to 16 KB.
- **looksSecret on a patch:** added lines (and file names) only; context lines are the project's own text and trip the random-string rule.
  `changeProblem` re-checks the patch when the existing dev publish saves it.
- **Protected names:** the broker rejects the WHOLE result (ERROR) when any `files\` path fails `forbiddenPath` (`.env*`, `CLAUDE.md`,
  `.github`, `.git`, `node_modules`, ...). The runner must DROP such files (and say so in `reason`) instead of copying them.
- **Health precheck:** before any exec task can be claimed: `base`, `in\` (writable: probe file) and `out\` (readable) are real folders and
  `schtasks /Query /TN \<task>` succeeds. Otherwise exec is off for that check (EXEC_NOT_INSTALLED, logged at most hourly). Never claim-then-fail.
- **Failures:** first FAILED/TIMED_OUT/ERROR = nothing posted, the claim is released only for a shared-queue task (release drops an assignee),
  retried once under the normal backoff. Second failure in a row = BLOCKED via the outbox + one Muse triage task (idempotent by title).
- **Approvals export for apply (B2):** at most every 5 min, when `C:\ProgramData\MuseOps\<PC>-apply` exists (sibling of the worker's config
  folder), the broker writes `board-posts.json` atomically: `{ exportedAt, posts: [{ id, via_number, when, text }] }`, newest first, at most
  500 in all, posts whose first line is exactly `Position APPROVE <40-hex sha> <6-char id>`, or whose FIRST LINE contains `REVISION REQUIRED`
  and a 6-char id, or whose first line is the fixed SAVED writer line (`^\[HARNESS PC[12]\] SAVED [a-z0-9]{6} \S+ blob/<40-hex>/`), so apply
  can tell the patch writer and a same-PC reviewer never approves its own PC's patch. Text below the first line never matches.
- **Security review round (2026-12-18):** out\ is read only while the sandbox task is not Running (`schtasks /Query /FO LIST /V`; unknown =
  running), and only through a broker-owned copy (bigint lstat at every component, realpath under `<base>\out` after each open, at most 8 deep,
  200 folders, 200 entries per folder, no Windows device names). A sandbox task already Running = EXEC_BUSY (nothing claimed or recorded); after
  limit + 5 min a still-running task is ended with `schtasks /End` (the broker's only other schtasks call). An `out\<id>.json` already there
  when the job was written is never a verdict. No sandbox text in briefs or triage (a fixed needs word); the summary only in the body, fenced,
  1500 chars, links and @ removed. limitMinutes at most 45.
  `via_number` is the board's own field.
- **One job at a time; the broker owns in\:** the runner purges `out\` before each job, so the broker keeps exactly one job in `in\`: before
  writing a job it removes every other entry there (a job left by a crashed check), and it deletes `in\<id>\` (job.json + src) as soon as it
  has consumed that job's result or given up on it (timeout, schtasks error, rejected result).
- **No-follow reads (runner review N1):** every path the sandbox wrote is lstat-ed first: `out\`, `out\<id>.json`, `out\<id>\`, every
  subfolder and file. Any symlink or junction, any file with nlink > 1, or a file whose fd fstat (dev, ino, size, nlink) differs from its lstat
  = the result is ERROR at once and nothing is published. An oversized `out\<id>.json` is ERROR too (not "waiting").
- **Writer line (SAVED):** every saved patch, DEV or exec, gets one fixed board post from the worker key, idempotent by
  `pc<n>-harness-<id>-saved-<sha16>`, first line `[HARNESS PC<n>] SAVED <id> <repo> blob/<sha>/<repo>.patch <full patch URL>` (the form
  apply-change accepts: `^\[HARNESS PC[12]\] SAVED [a-z0-9]{6} \S+ blob/<sha>/`). The exec path posts it before its DONE result.
