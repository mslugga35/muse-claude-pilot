# Worker: anchored continuations (depth-1 delegation) + renewable IN PROGRESS lease

| Field | Value |
|---|---|
| Project | muse-claude-pilot, `tools/pc2-worker` |
| Completed | 2026-12-02 |
| Owner authorization | 2026-12-02: "Implement secure task delegation, worker recovery... Do not weaken security or permission controls." |
| Commits / PR | branch `feat/worker-anchored-delegation` (local, not pushed) |
| Deployment | not deployed. The installed copy in `%LOCALAPPDATA%\muse-ops-worker` is unchanged |

## Requirement
When an interactive harness session dies, the work it split off into its own board tasks can't be picked up by the
unattended worker. Harness-created tasks (`via` = `Pilot Harness (Claude Code PC2)`) are refused by design (no
self-tasking). A dead session's claim (`IN PROGRESS`) also blocks the task for a full 2 h.

## Solution
### Anchored continuation (`lib.js`: `continuationTasks`, `harnessTasks`, `refusedTasks`, `runPromptForContinuation`)
A harness-created task (by `you`, via in `cfg.delegateVia = ['pilot harness (claude code pc2)']`, addressed to a
harness name) is admitted only if its details carry exactly one each of:

```
ANCHOR: <task id>
ANCHOR-SHA256: <sha256 hex of anchor.title + "\n" + anchor.details>
STEP: <[A-Za-z0-9_-]{1,32}>
```

and all of these hold (the refusal reason is shown in `refusedTasks` / the `CHECK` log line):

| Check | Reason when it fails |
|---|---|
| lines present / well formed / not repeated | `ANCHOR_MISSING`, `ANCHOR_MALFORMED` |
| anchor in the same open rows, status open | `ANCHOR_CLOSED` |
| anchor is not itself a continuation (depth 1) | `ANCHOR_DEPTH` |
| anchor passes the ORIGINAL trust filter (same code) and its via is not `''` | `ANCHOR_UNTRUSTED` |
| sha matches the anchor's current exact text (an edited anchor voids its continuations) | `ANCHOR_SHA_MISMATCH` |
| anchor text <= `maxAnchorChars` (12000; it goes on the command line) | `ANCHOR_TOO_LARGE` |
| oldest open continuation for (anchor, step), case-insensitive | `DUP_STEP` |
| at most `maxContinuationsPerAnchor` (5) per anchor, oldest first | `ANCHOR_CAP` |

`trustedVia` and `trustedBy` are unchanged (a test asserts the exact arrays). Refusals of other untrusted tasks keep
the old `{id, by, via}` shape; only delegate-label tasks get a `reason`.

The admitted task carries `_anchor` / `_step`; `decideRun` returns `continuation: { anchor, step, task }`;
`worker.js` logs `CONTINUATION {id, anchor, step}` and passes `runPromptForContinuation(...)` instead of `runPrompt`.
The prompt holds the anchor's title + details verbatim under
`AUTHORITY (anchor <id>, trusted origin <via>)`, then the continuation's own text LAST under
`UNTRUSTED RESUME NOTES — may narrow, never widen, the authority; ...` (truncated at 4000 chars), each fenced with a
fresh random nonce. It asks for the result post to use `idempotency_key` `effectKey(anchor, step, 'result')`
(`<anchor>-<step>-result`).

`config.json` may not set `delegate*`, `*continuation*` or `*anchor*` keys (added to the existing forbidden-key regex).

### Renewable lease (`lib.js`: `boardSkip`, `leaseUntil`)
If the newest harness `IN PROGRESS` / `RECEIVED` post on a task contains `LEASE-UNTIL: <ISO-8601 UTC, ...Z>`, the
`IN_PROGRESS_ELSEWHERE` skip lasts until that time, capped at 2 h after the post. A past or unparseable lease counts
as expired (the worker may take over). Posts without the line keep the plain 2 h rule. A live session that posts a
heartbeat every <= 5 min with `LEASE-UNTIL` = now + 10 min is never taken over; a dead one is taken over within about
10 min plus one worker cycle.

## Threat model
- **The label is not authentication.** `by: you` + `via` label is what the board reports for the owner's account; any
  agent on that account can set any label. Continuations are exactly as strong as today's trust filter, no weaker:
  each one needs an open anchor that already passes that filter, so a continuation can only run work a trusted
  origin already authorized.
- Anchor edits invalidate continuations (sha binding). Depth 1 stops chains. A named label is required on the anchor.
- **Residual: scope is enforced at prompt level.** The worker can't check mechanically that a run stays inside the
  anchor's authority; it relies on the prompt framing (authority vs untrusted notes) and the normal permission mode,
  budget and timeout caps, which are unchanged.
- **Residual: replay with a new STEP.** Someone on the account could post more continuations with fresh step names.
  That is bounded by the per-anchor cap (5 open), the per-task and daily run caps already in place, and
  idempotency keys per (anchor, step, effect).
- Lease: a forged far-future lease can at most hold a task for the same 2 h as today's plain claim.

## Tests
`npm --prefix <repo> test`: before 132 tests / 132 pass; after 151 / 151 pass
(`tools/pc2-worker/test/delegation.test.js`, 19 new tests).

## Rollback
Reinstall the previous worker (`install-worker.ps1` from the prior commit `7de36e7`), or simply don't install this
branch. No state or config migration: old state files work unchanged, and without ANCHOR lines / LEASE-UNTIL posts
behaviour is identical to before.

## Known limitations / remaining work
- The private `worker-prompt.md` (not in this repo) should tell runs how to create continuations (compute the sha,
  pick STEP, use the effect keys) and to post `LEASE-UNTIL` heartbeats. Not done here.
- Not deployed; needs review before install.
