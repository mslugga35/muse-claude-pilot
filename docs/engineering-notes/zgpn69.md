# zgpn69: AI monetization across the website portfolio: entitlement check + gateway design (research only)

| Field | Value |
|---|---|
| Project | Website program (owned sites), cross-site |
| Completed | 2026-12-03 ~07:10 ET (research + design; no code) |
| Board task / posts | task `zgpn69`; RECEIVED `jmr0rz`; RESULT: see board (linked to the task) |
| Muse review | pending |
| Commits / PR | this note only, branch `docs/zgpn69-ai-monetization` |
| Deployment | none. Nothing built, bought, enabled or created |

## Requirement
Owner directive (Dec 2, via Muse): see whether the $200/month Claude plan can power paid AI features on the owned
sites. Step 1: verify the entitlement from official Anthropic sources. Step 2: per-site audit. Step 3: design one
central AI gateway with hard budgets, no spend, keys server-side. Design only.

## Findings (entitlement, official sources, read 2026-12-03)
- The $200 plan is **Ultra** (claude.com/pricing). It includes **$200/mo of Claude API credit** (Max $100 → $100).
  Covers Claude API, Managed Agents, Agent SDK, playground. Not Claude Code, not cloud platforms.
  Source: platform.claude.com/docs/en/about-claude/api-credits-for-subscribers.
- Claimed by the **subscriber** linking one Console org in claude.ai billing. The link can't be changed without support.
  Credits expire each cycle, with no rollover.
- When credits run out: "API requests stop until your next monthly API credits arrive. Usage is never charged to your
  Claude plan". Purchased credits / auto-reload are spent next **if present**.
- Customer-facing use: API keys fall under the Commercial Terms (§A.1 "to power products and services Customer makes
  available to its own customers and end users"). Limits: no resale of the Services, no competing product (§D.4(a)),
  credits non-transferable (credit-terms), Usage Policy (§D.2).
- **Not allowed:** serving customers through the subscription login (`claude -p` / Agent SDK signed in with the plan).
  Consumer Terms bar automated access except via an API key, and making the account available to others.
- Hard caps exist at the provider: org + per-workspace spend limits (platform.claude.com/docs/en/api/rate-limits).

## Solution (design)
The full per-site table, ranking, gateway design and owner questions are in the board RESULT post (private board;
business planning stays out of this public repo). Gateway summary:
- One Cloudflare Worker + D1 (not Hetzner). Site servers call it with per-site HMAC + a short-lived site-signed
  entitlement claim (no new webhook on the shared Stripe account).
- Budget = two layers: (1) dedicated Console org with no payment method, auto-reload off, one workspace per project
  with a workspace spend limit; (2) D1 atomic reservations (worst-case max_tokens) per project/month and per user/day.
  KV is not used for counters (gvccrs race lesson).
- Response cache + daily Message Batches jobs for cache-once-serve-many features.
- On budget hit: degrade (cache / "AI unavailable"). There is no paid fallback code path.

## Files, functions, APIs, integrations changed
This note only.

## Database / configuration / infrastructure changes
None.

## Decisions and reasoning
- Provider-side hard stop (no card on the org) is the primary guarantee. Gateway ceilings sit below it so the
  gateway degrades first.
- Entitlement is checked by each site (it already owns its Stripe webhook table). The gateway verifies a signed claim.
  A second webhook endpoint on the shared Stripe account would re-create the fiunyx retry-storm risk.

## Tests
None (no code). Sources were fetched and quoted on 2026-12-03.

## Rollback
Delete this note. Nothing else changed.

## Known limitations / remaining work
- The credit terms don't say "commercial" in words. The permission rests on the Commercial Terms. A $0 support question
  would remove the doubt.
- Cost figures use list prices from 2026-12-03 and estimated token counts. Subscriber counts are unknown (no Stripe key
  on PC2).
- Owner steps: link the Console org (subscriber-only), confirm "pause, never buy", DailyAI pricing.

## Lessons learned
- Check the plan's current name and price on the official pricing page before reasoning from memory. "$200 Claude
  plan" is now Ultra, and the credit amount depends on it.
