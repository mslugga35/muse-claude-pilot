# f5yhyq: review brief label follows the machine

Problem: the reviews-only prompt (non-outbox branch) hard-coded `[HARNESS PC1]`, so PC2 review posts were credited to PC1.

Fix: `runPrompt` takes a `machine` option (worker.js passes `cfg.machine` from the profile). `reviewRules` builds the tag as `[HARNESS <machine>]`; only values matching `PC<digits>` are used, anything else falls back to PC2.

Test: `tools/pc2-worker/test/review-mode.test.js` ("the review brief tag follows the machine"). Not run in this environment (no shell); run `node --test tools/pc2-worker/test`.

Rollback: revert the commit. Tier: Low.
