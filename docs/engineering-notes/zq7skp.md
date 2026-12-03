# zq7skp: owner corrections to the txk9za dispatcher approval, traceability + GitHub entitlement check

| Field | Value |
|---|---|
| Project | muse-claude-pilot (ops / dispatcher pilot) |
| Completed | 2026-12-03 03:20 ET (this note; the task stays open as the spec for txk9za) |
| Board task / posts | task `zq7skp`; earlier BLOCKED `xeytfn` (blockers now cleared: OWNER-DECISIONS v11/v12 + STOP cleared ~12:40 12-02) |
| Muse review | pending |
| Commits / PR | branch `docs/zq7skp-corrections-trace` (docs only) |
| Deployment | not deployed (docs only; nothing installed, no setting changed) |

## Requirement
zq7skp corrects txk9za in 8 items (merge policy, Codex, GitHub safeguards, Muse overnight, continuous production,
communication security, POC bar, preserve everything). Item 3 asks to verify GitHub entitlements before claiming any
safeguard is $0, and to verify that workers cannot merge, push to main, change authorization policy or trigger
unauthorized production deploys, without relying on agent instructions alone.

## Item 3: what was verified (read-only `gh api`, 2026-12-03 03:12 ET)
| Check | Result |
|---|---|
| Account plan | GitHub Free. Branch-protection and ruleset reads on a private repo return 403 "Upgrade to GitHub Pro or make this repository public". So **no server-side protection is available on any private repo at $0**. |
| muse-claude-pilot visibility | public (protection is free here) |
| main protection | PR required, required check `test` (strict), `enforce_admins` on, force push off, deletion off |
| Required approving reviews | **0** |
| Rulesets / environments / CODEOWNERS | none / none / none |
| Collaborators | 1: the owner account, role admin |
| Identity the PC2 worker uses | `gh` logged in as the owner account (admin on the repo) |
| Actions | default workflow token read-only; Actions cannot approve PRs |

### What this means for "workers cannot ..."
| Requirement | Server-enforced today? | Why |
|---|---|---|
| Push directly to main | YES | PR required + admins enforced |
| Force-push / delete main | YES | both disabled, admins enforced |
| Merge a PR | **NO** | 0 approvals required; the worker acts as the admin owner account, so any PR with a green `test` can be merged by the worker. Today only instructions, the Auto Mode classifier and task rules stop it. |
| Change protection / authorization policy | **NO** | the worker's identity is admin; it could edit protection. Only the classifier and instructions stop it. |
| Unauthorized production deploy from this repo | n/a | this repo has no deploy workflow or environment. Other repos: client-side only (see council GIT-AUTHORIZATION-MATRIX.md). |

### Fix options (each needs an owner decision; none is applied)
- A. **Separate worker identity** (a GitHub machine user, write-only collaborator, or a GitHub App) + main requires
  1 approving review. Workers then author PRs but cannot merge or change settings; the owner account approves/merges.
  $0 on Free for a public repo. It is a new account / credential, so it is an owner decision.
- B. Fine-grained PAT on the owner account scoped to this repo without Administration permission. That blocks
  protection edits, but NOT merges (merging needs Contents write, the same permission as pushing a branch). Partial fix.
- C. Keep as is and record the gap: merges are guarded by instructions + classifier only.
Recommendation: A (the only option that makes "workers cannot merge" true server-side at $0). Private repos stay
client-side only unless the owner buys Pro; no repo is made public.

## Other items: where each one stands (no duplication of existing work)
| Item | Status | Evidence |
|---|---|---|
| 1 Merge policy | DRAFT, not in force; owner keeps merge approval in the pilot | council STANDING-AUTHORIZATION-POLICY-DRAFT.md v1 |
| 2 Codex | In use as independent read-only reviewer on the existing ChatGPT plan, no API key, no purchase | council codex-review.sh (unsets API keys); review i6mmj2 on r3tzx1 |
| 3 GitHub | Verified above; gaps found | this note; council GIT-AUTHORIZATION-MATRIX.md |
| 4 Muse overnight | Muse-side | Muse scheduled runs cdejs1, dfydr0 |
| 5 Claims / leases / reconcile | DESIGN, build after RT1 baseline; PR #21 parked | council RECOVERY-DESIGN.md (atomic claim, 60 s heartbeat, fencing) |
| 6 Message security | Constraint on the Stage 2 build (HMAC, schema, replay, stop flag); not built | txk9za / jpeok9 plan |
| 7 POC bar | Not started; Stage 2 not built (PC2-only, no Hetzner, per OWNER-DECISIONS ~11:45) | — |
| 8 Preserve | Crosswalk stays operational; nothing migrated | — |

## Tests
`bash ~/.claude/scratch/zq7skp-gh-checks.sh` (read-only GETs only). Output summarised above. No write call made.

## Rollback
Docs only: revert this commit.

## Known limitations / remaining work
- Owner decision on fix A/B/C above.
- The plan field from `gh api user` is null for this token, so the plan was inferred from GitHub's 403 text
  ("Upgrade to GitHub Pro"), which only appears on Free.

## Lessons learned
- A required status check with admins enforced does not stop an admin identity from merging; only required reviews
  by a different identity do. "Protected" ≠ "workers cannot merge".
