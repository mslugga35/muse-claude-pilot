// Test fixtures for the extra-usage guard (owner 2026-12-18). The gate fails closed: a decision or check without a fresh trusted
// "extra usage off" reading never runs. Tests about something else get that reading here, the way the worker would have it; the gate
// itself is never weakened. Tests about the guard use the real event and lib.js directly (usage-guard.test.js).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A REAL rate_limit_event of this account (2026-12): extra usage disabled at org level, not in use.
export const REAL_INFO = Object.freeze({ status: 'allowed', resetsAt: 1796835600, rateLimitType: 'seven_day', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled',
  isUsingOverage: false, unifiedWindows: { seven_day: { utilization: 0.45, resetsAt: 1796835600, status: 'allowed' } } });
export const realEvent = (info = REAL_INFO) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info });

const iso = (t) => new Date(t).toISOString();
/** A trusted "extra usage off" reading observed at `now`. */
export const offReading = (now, extra = {}) => ({ observedAt: iso(now), status: 'allowed', resetsAt: null, windows: {}, overageEnabled: false, isUsingOverage: false,
  billing: 'off', trusted: true, billingOffAt: iso(now), ...extra });

/** The state with a fresh trusted "off" added, unless the fixture already states its own billing (guard tests). Existing windows are kept. */
export function withBilling(state, now) {
  const s = state || {};
  if (s.limits && s.limits.billing !== undefined) return s;
  return { ...s, limits: { ...offReading(now), ...(s.limits || {}), billing: 'off', trusted: true, billingOffAt: iso(now) } };
}
/** decideRun with the fixture's state given a fresh trusted "off" reading. */
export const billed = (decideRun) => (o) => decideRun({ ...o, state: withBilling(o.state, o.now) });
/** A billing probe that answers "extra usage off" with the real event's billing fields (no windows: they would move the pace tests' numbers). */
export const OFF_INFO = Object.freeze({ status: 'allowed', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false });
/** The init event of a subscription run on this PC: apiKeySource "none" = authenticated by the Claude subscription (OAuth). */
export const INIT_LINE = JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'none' });
/** A subscription run's usage lines: init, then the usage event. */
export const subStream = (info = OFF_INFO) => `${INIT_LINE}\n${realEvent(info)}\n`;
export const probeOff = async () => `${subStream()}{"type":"result","result":"OK"}\n`;
/**
 * checkOnce as a real subscription worker sees it, unless the test passes its own: the probe answers "off"; every review / dev run's output
 * also carries the init + usage lines a real subscription run prints (appended after the fake's own lines); the worker user's Claude settings
 * folder is an empty one (the machine running the tests is not the worker).
 */
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cfg-'));
export const subscriptionRun = (spawnImpl) => (cmd, args, opts) => {
  const child = spawnImpl(cmd, args, opts);
  if (opts && Array.isArray(opts.stdio) && Number.isInteger(opts.stdio[1])) fs.writeSync(opts.stdio[1], subStream());
  return child;
};
export const probed = (checkOnce) => (o = {}) => checkOnce({ probeImpl: probeOff, claudeConfigDir: emptyDir, ...o, ...(o.spawnImpl ? { spawnImpl: subscriptionRun(o.spawnImpl) } : {}) });
