// Test fixtures for the extra-usage guard (owner 2026-12-18). The gate fails closed: a decision or check without a fresh trusted
// "extra usage off" reading never runs. Tests about something else get that reading here, the way the worker would have it; the gate
// itself is never weakened. Tests about the guard use the real event and lib.js directly (usage-guard.test.js).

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
export const probeOff = async () => `${realEvent(OFF_INFO)}\n{"type":"result","result":"OK"}\n`;
/** checkOnce with that probe, unless the test passes its own. */
export const probed = (checkOnce) => (o = {}) => checkOnce({ probeImpl: probeOff, ...o });
