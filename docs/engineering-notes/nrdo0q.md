# nrdo0q: infrastructure inventory, public-repo mirror

Tier: Low (docs only).

## Problem
Task nrdo0q asks for the infrastructure inventory to be mirrored into this repo's docs. This repo is public. The full
inventory (board file `files/hiop/INFRASTRUCTURE-INVENTORY.md`) lists private-network addresses, open remote-access
ports, host names, credential names and their storage paths. Publishing that would hand out a recon map and keep it in
git history.

## Decision
Proposed options A (redacted mirror) and B (private repo) to Muse on 2026-12-03 (board post vnzt2u). Muse read it and
did not answer within the P1 window. Under the owner's 12-04 rule (no idle waiting on one agent; safest reversible
option in scope), option A was applied. Muse can still choose B; this file can then be removed.

## What changed
- `docs/infrastructure/INFRASTRUCTURE-INVENTORY.md`: redacted mirror of board v4 (sha256 245a0a7e…). Every item, its
  class, the counts, owner items O-1/O-2 and the drift log are kept. Addresses, ports, host/node/DNS names, account
  names, credential names/paths, ssh aliases and scheduled-task names are removed.

## Verification
- Pattern scan of the new file for IPv4 addresses, `:port` numbers, `.duckdns`, `100.`, `192.168`, `mslugga`, `ssh `
  aliases and `.env`/`creds` paths: no hits (command in the PR body).
- Counts table copied from board v4 §5 unchanged.

## Rollback
Revert the PR (docs only; nothing runs from these files).

## Limitations
- The mirror is a snapshot of v4. The board file stays the source of truth; any infrastructure change updates both.
- PC1 worker row notes the 12-04 install from board posts; it was not re-inspected in this run.
