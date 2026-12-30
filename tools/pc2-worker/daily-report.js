// One daily report for both worker PCs, built by plain code (no AI call). Owner 2026-12-04: real weekly usage, remaining
// allowance and reset time, finished assignments, and run / idle / blocked hours per PC, without depending on any open
// Claude session. Inputs are each worker's own usage-summary.json "today" block (lib.js usageSummary).
//
// Transport (no new platform): each worker publishes its block once a day as a board post "[DAILY <PC> <date>]" with the
// JSON in the body (dailyPost). Whoever has a board write path (a worker with its own key) renders the combined report
// from the latest PC1 + PC2 posts (parseDailyPost + renderReport) and posts it for the owner, which emails him.

const DAY_MIN = 24 * 60;
// Why a check did not start a run. "idle" = nothing eligible to do; "held" = deliberately waiting (pace / owner budget);
// everything else is "blocked" (a fault or a guard that stopped work that existed).
// AHEAD_OF_BUDGET and PROBE_WAIT exist only in logs from before s1en79 (2026-12-30).
// LOW_MEMORY / CPU_BUSY / PAUSED are the worker making room for the owner, not faults, so they count as held.
const IDLE = new Set(['NO_HARNESS_TASKS', 'ALL_ATTEMPTED_RECENTLY', 'ALL_WAITING_ON_OTHERS', 'MIN_GAP', 'OUT_OF_WINDOW', 'RUN_IN_PROGRESS']);
const HELD = new Set(['AHEAD_OF_BUDGET', 'PROBE_WAIT', 'LOW_MEMORY', 'CPU_BUSY', 'PAUSED']);

/** Minutes of the ET day `date` that had passed at asOf (a whole day once asOf is a later date). */
export function elapsedDayMinutes(date, asOf) {
  const t = Date.parse(asOf);
  if (!Number.isFinite(t)) return DAY_MIN;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const today = `${p.year}-${p.month}-${p.day}`;
  if (String(date) < today) return DAY_MIN;
  if (String(date) > today) return 0;
  return Number(p.hour) * 60 + Number(p.minute);
}

const round1 = (n) => Math.round(n * 10) / 10;
// The numbers arrive in a board post, so every value is bounded and no free text reaches the owner's email.
const num = (v) => (Number.isFinite(Number(v)) ? Math.min(100000, Math.max(0, Number(v))) : 0);
const isoTime = (v) => { const t = Number(v); return t > 0 && t < 4102444800000 ? new Date(t).toISOString() : null; };

/** One PC's numbers for the report, from its usage-summary "today" block. finished = tasks it closed that day. */
export function pcSection(summary, machine, { finished = summary?.finished ?? null, asOf = null } = {}) {
  if (!summary || typeof summary !== 'object') return { machine, missing: true };
  const byReason = (summary.inactivity && summary.inactivity.minutesByReason) || {};
  let idle = 0; let held = 0; let blocked = 0; const blockedBy = {};
  for (const [reason, mins] of Object.entries(byReason)) {
    const m = num(mins);
    if (IDLE.has(reason)) idle += m;
    else if (HELD.has(reason)) held += m;
    else { blocked += m; blockedBy[/^[A-Z][A-Z_]{1,39}$/.test(reason) ? reason : 'OTHER'] = m; }
  }
  const runMin = num(summary.minutes);
  const reading = summary.latestUsageReading || null;
  const week = reading && reading.windows && reading.windows.seven_day;
  const usedPct = week && Number.isFinite(Number(week.utilization)) ? Math.round(num(week.utilization) * 100) : null;
  const resetsAt = isoTime((week && week.resetsAt) || (reading && reading.resetsAt));
  return {
    machine,
    date: /^\d{4}-\d{2}-\d{2}$/.test(summary.date) ? summary.date : '',
    runs: num(summary.runs),
    okRuns: num(summary.outcomes && summary.outcomes.EXITED_OK),
    finished: finished !== null && finished !== undefined && Number.isFinite(Number(finished)) ? num(finished) : null,
    runHours: round1(runMin / 60),
    idleHours: round1(idle / 60),
    heldHours: round1(held / 60),
    blockedHours: round1(blocked / 60),
    blockedBy,
    // Time the log does not explain (e.g. the PC was off or asleep, or checks that log no period).
    unaccountedHours: round1(Math.max(0, elapsedDayMinutes(summary.date, asOf || summary.generatedAt) - runMin - idle - held - blocked) / 60),
    weeklyUsedPct: usedPct,
    weeklyLeftPct: usedPct === null ? null : Math.max(0, 100 - usedPct),
    resetsAt,
    usageObservedAt: reading ? reading.observedAt || null : null,
    overage: !!(reading && (reading.overageEnabled || reading.isUsingOverage || reading.billing === 'on' || reading.billing === 'api')),
    alerts: summary.alerts || {},
  };
}

/** The board post a worker publishes once a day with its own numbers. */
export function dailyPost(summary, machine) {
  const s = pcSection(summary, machine);
  const brief = s.missing
    ? `[DAILY ${machine}] no usage summary available`
    : `[DAILY ${machine} ${s.date}] runs ${s.runs} (${s.runHours} h), idle ${s.idleHours} h, blocked ${s.blockedHours} h, weekly use ${s.weeklyUsedPct ?? '?'}%`;
  return { brief, body: JSON.stringify({ kind: 'daily-worker-summary', v: 1, machine, summary }) };
}

/**
 * Reads a "[DAILY <PC> <date>]" post back into { machine, summary }, or null. Only the JSON body is used, and only from
 * the owner's own account (author 'you') and only from that PC's worker label (via must match fromVia[machine]).
 */
export function parseDailyPost(row, { fromVia } = {}) {
  if (!row || typeof row.body !== 'string' || row.author !== 'you') return null;
  try {
    const o = JSON.parse(row.body);
    if (!o || o.kind !== 'daily-worker-summary' || !/^PC[12]$/.test(String(o.machine)) || !o.summary || typeof o.summary !== 'object') return null;
    // The guard keeps [DAILY out of every post a run writes, so the plain-text brief is the proof that fixed code posted this.
    if (!String(row.brief || '').startsWith(`[DAILY ${o.machine} ${o.summary.date}]`)) return null;
    if (!(fromVia?.[o.machine] instanceof RegExp && fromVia[o.machine].test(String(row.via || '')))) return null;
    return { machine: o.machine, summary: o.summary };
  } catch { return null; }
}

const hm = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET' : 'unknown');

/** The owner's combined report: plain text, one block per PC, then the shared allowance. */
export function renderReport(sections, { date, generatedAt = new Date().toISOString() } = {}) {
  const lines = [];
  const known = sections.filter((s) => !s.missing);
  // Both PCs bill the same subscription: the freshest reading is the shared number.
  const fresh = known.filter((s) => s.weeklyUsedPct !== null).sort((a, b) => String(b.usageObservedAt).localeCompare(String(a.usageObservedAt)))[0];
  const finishedTotal = known.reduce((a, s) => a + (s.finished || 0), 0);
  const brief = `DAILY WORKER REPORT ${date}: ${known.map((s) => `${s.machine} ${s.runs} runs / ${s.runHours} h work / ${s.finished ?? '?'} finished`).join('; ')}`
    + (fresh ? `; weekly allowance used ${fresh.weeklyUsedPct}% (${fresh.weeklyLeftPct}% left), resets ${hm(fresh.resetsAt)}` : '; weekly allowance: no reading today');
  lines.push(brief, '');
  for (const s of sections) {
    if (s.missing) { lines.push(`${s.machine}: no report received today.`, ''); continue; }
    lines.push(`${s.machine}`);
    lines.push(`  Finished assignments: ${s.finished ?? 'not counted'}   Runs: ${s.runs} (${s.okRuns} ended normally)`);
    lines.push(`  Hours: working ${s.runHours}, idle (nothing eligible) ${s.idleHours}, held for you (budget, memory, CPU, pause) ${s.heldHours}, blocked ${s.blockedHours}, not logged ${s.unaccountedHours}`);
    if (Object.keys(s.blockedBy).length) lines.push(`  Blocked by: ${Object.entries(s.blockedBy).map(([r, m]) => `${r} ${round1(m / 60)} h`).join(', ')}`);
    const a = s.alerts || {};
    const flags = [a.usageCeilingHit && 'weekly ceiling reached', a.circuitOpened && 'repeated failures paused it', a.lowMemoryStreak && 'long low-memory stretch', s.overage && 'PAID EXTRA USAGE ON',
      a.overageGuardHit && 'runs stopped: paid extra usage on', a.apiBillingHit && 'runs stopped: API billing detected', a.billingUnknownHit && 'runs stopped: billing status unknown', a.billingStaleHit && 'runs stopped: billing status not confirmed recently',
      a.limitPauseHit && 'subscription limit reached, waited for the reset'].filter(Boolean);
    if (flags.length) lines.push(`  Alerts: ${flags.join(', ')}`);
    lines.push('');
  }
  lines.push(fresh
    ? `Shared Claude allowance (both PCs and your own sessions): ${fresh.weeklyUsedPct}% used, ${fresh.weeklyLeftPct}% left, resets ${hm(fresh.resetsAt)} (reading from ${fresh.machine}, ${hm(fresh.usageObservedAt)}).`
    : 'Shared Claude allowance: no reading today.');
  lines.push(`Total finished assignments: ${finishedTotal}. Built by code from the workers' own logs, no AI; generated ${generatedAt}.`);
  return { brief: brief.slice(0, 1900), body: lines.join('\n') };
}
