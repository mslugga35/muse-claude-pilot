# Infrastructure inventory (REDACTED public mirror)

Task nrdo0q. **Source of truth:** board file `files/hiop/INFRASTRUCTURE-INVENTORY.md` on crosswalk museclaudepilot
(mirrored here from v4, sha256 `245a0a7e67b2e7a0a81997868fbe6c6809006aa27adaafb2a827b78ebd6c573a`, 2026-12-03).
When the board file changes, update this mirror in the same change and add a drift-log line.

This repo is PUBLIC, so this mirror is redacted on purpose. It keeps every item, its class, the counts and the owner
items in plain words. It leaves out: IP addresses, port numbers, host names, node and DNS names, account names,
credential names, credential storage paths, ssh aliases and scheduled-task names. Read the board file for those.

Classes (exactly one per item): **V** Verified and operational · **I** Installed but not configured ·
**C** Configured but not working · **M** Missing · **U** Unable to inspect remotely · **O** Genuinely requires owner intervention.

## Headline
- PC1 is reachable remotely from PC2 over the existing private network overlay (remote desktop answers). This corrected
  the earlier "no remote route to PC1" finding. The overlay is on a free non-commercial plan, so it is
  EMERGENCY-ONLY: nothing is built on it, and it is retired once the self-hosted remote-management lane is live.

## Counts
| Machine | V | I | C | M | U | O |
|---|---|---|---|---|---|---|
| PC2 | 26 | 4 | 2 | 9 | 2 | 0 |
| PC1 | 5 | 0 | 2 | 2 | 4 | 2 |
| Hetzner | 6 | 2 | 5 | 3 | 1 | 0 |
| Network | 4 | 1 | 0 | 1 | 0 | 1 |

## PC2 (dev machine, Windows 11 Home ARM64)
| Area | Item | Class |
|---|---|---|
| Remote access | Private overlay network client running | V |
| Remote access | Remote-desktop host (edition has none) | M |
| Remote access | ssh server | M |
| Remote access | Windows remote management service (stopped) | I |
| Remote access | Remote-management agent (planned, gated) | M |
| Remote access | Phone remote-control listener (runs signed-out) | V |
| Remote access | Recovery from the sign-in screen | M |
| Scheduled tasks | Pilot worker, wake poller, Hetzner pull backup (run only while signed in) | V (stop after reboot until sign-in) |
| Scheduled tasks | Weekly restore test (not run yet) | I |
| Scheduled tasks | WSL keepalive at boot (exit code 1) | C |
| Scheduled tasks | An unrelated project's daily refresh (blocked by the large-file guard) | C (out of scope, unchanged) |
| Scheduled tasks | That project's watchdog | U |
| Scheduled tasks | Team Florida weekly check | V |
| Scheduled tasks | Config auto-sync tasks (disabled on purpose) | I |
| Power | Sleep and hibernate on AC: never; modern standby with network | V |
| Power | Wake timers (needs admin to read) | U |
| Power | Windows Update active hours, no pending restart | V |
| Power | Automatic sign-in | M (deliberately not proposed: stores a plaintext password) |
| Software | Claude Code, GitHub CLI, Node, Python, Git, WSL2 + Docker containers, PM2 (0 processes) | V |
| Software | Codex CLI, Ollama, Docker Desktop for Windows | M |
| Software | GPT consult MCP (explicit-ask only) | V |
| Credentials | Local secrets file, poller's encrypted credential store, GitHub keyring, ssh key to Hetzner | V |
| Credentials | Two project credentials not present on PC2 (owner credential session) | M |
| Mail / GitHub | Owner Gmail connector, board inbox, GitHub CLI + https git | V |
| Mail | Team Florida inbox (not visible to the connector) | M |
| Monitoring | Worker run log + usage summary | V |
| Monitoring | PC2 heartbeat to Hetzner | M |
| Monitoring | Hetzner pull backup to PC2 | V |

## PC1 (ops machine, inspected over the network only)
| Item | Class |
|---|---|
| Online on the private overlay | V |
| Overlay client installed | V |
| Remote-desktop host answers | V (reachability) / U (sign-in not tested) |
| ssh / Windows remote management | M |
| File sharing port answers | U (not used) |
| Phone on the overlay | O (O-1) |
| Heartbeat to Hetzner | V |
| PM2 processes all online | V |
| Local infra monitor reports failures | C (details U) |
| Pilot worker | O at the time (installed later, 12-04) |
| Config sync behind origin | C |
| Board pickup without a worker | M until worker install |
| Task logon modes, power plan, update policy, tools, credentials | U |
| Gmail briefing logs | U |
| Static-site deploy credentials | U |

## Hetzner (production VPS)
| Item | Class |
|---|---|
| Host and OS | V |
| Restart pending + upgradable packages (needs a window) | C |
| PM2 processes | V |
| Log rotation (fixed 12-02) | V |
| Secret file permissions (fixed 12-02) | V |
| Two AI timer jobs failing (budget unset, owner decision) | C |
| Orphan PM2 daemon (owner decision) | C |
| Web server, sites, firewall, ban service, key-only ssh | V |
| One ssh setting to tighten (pending security pass) | C |
| One test port public (owned by another task) | C |
| Remote-management server installed, not started | I |
| Proxy / VPN / database / Docker services with unknown consumers | I |
| Backups: pull to PC2 | V |
| Second off-site backup destination | M |
| Provider console facts (needs a read-only token) | U |
| External uptime monitor | M |
| Claude workers on Hetzner | M by design (not enough memory) |

## Network
| From → To | Class |
|---|---|
| PC2 → Hetzner (ssh) | V |
| PC1 → Hetzner (heartbeat push) | V |
| Hetzner → PC1 / PC2 | M |
| PC2 → PC1 (overlay) | V (network) / U (auth) |
| PC1 → PC2 (no listener on PC2) | I |
| Phone → PCs | O |
| Both PCs → board / GitHub | V (PC2) / U (PC1 at the time) |

## Owner items (one-time, consolidated by Muse into OWNER-STEPS)
- **O-1 (emergency only):** put the owner's phone on the existing private overlay to reach PC1 by remote desktop.
  Retired when the self-hosted remote-management lane is live. $0.
- **O-2:** switch the PC2 ops tasks (worker, poller, backup) and the PC1 equivalents to run whether signed in or not.
  Windows asks for the owner's password once per task. $0.

## Drift log
| Date | Change |
|---|---|
| 2026-12-02 | v1 board inventory (machine sections) |
| 2026-12-02 | v2 remote management section; v3 candidate services |
| 2026-12-03 | v4 overlay marked emergency-only |
| 2026-12-04 | This redacted public mirror created from v4 (nrdo0q) |
