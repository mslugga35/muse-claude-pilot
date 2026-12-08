// CLAUDE-OPS mail check. A mail can only say "look at board task X": it never carries instructions, so a forged or
// injected mail has nothing to execute. The task itself still has to pass the worker's own board trust filter.
// The HMAC key is agreed outside email. With no key every message is refused.
import { createHmac, timingSafeEqual } from 'node:crypto';

const FIELDS = { id: /^[A-Z0-9][A-Z0-9-]{2,40}$/, machine: /^PC[12]$/, task: /^\w{2,20}$/, issued: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/ };
const NAMES = Object.keys(FIELDS);
const MAX_AGE = 24 * 60 * 60 * 1000;
const SKEW = 5 * 60 * 1000;
const keyOk = (key) => Boolean(key) && Buffer.byteLength(key) >= 32;
const payload = (f) => ['CLAUDE-OPS/1', ...NAMES.map((n) => `${n}=${f[n]}`)].join('\n');

export function sign(fields, key) {
  if (!keyOk(key)) throw new Error('key must be at least 32 bytes');
  return createHmac('sha256', key).update(payload(fields)).digest('hex');
}

export function format(fields, key) { return `${payload(fields)}\nsig=${sign(fields, key)}`; }

/** { ok: true, id, task } or { ok: false, reason }. Nothing is remembered until every other check has passed. */
export function check({ subject = '', body = '' }, { key, machine, now, ledger }) {
  const no = (reason) => ({ ok: false, reason });
  if (/\[RESULT\]/i.test(subject)) return no('RESULT_IGNORED'); // loop guard: answers are never new work
  if (!keyOk(key)) return no('NO_KEY');
  if (body.length > 1000) return no('BAD_FORMAT');
  const lines = body.trim().split(/\r?\n/);
  const want = [...NAMES, 'sig'];
  if (lines.length !== want.length + 1 || lines[0] !== 'CLAUDE-OPS/1') return no('BAD_FORMAT');
  const f = {};
  for (const [i, n] of want.entries()) {
    const value = lines[i + 1].startsWith(`${n}=`) ? lines[i + 1].slice(n.length + 1) : '';
    if (!(n === 'sig' ? /^[0-9a-f]{64}$/ : FIELDS[n]).test(value)) return no('BAD_FORMAT');
    f[n] = value;
  }
  if (!timingSafeEqual(Buffer.from(f.sig, 'hex'), Buffer.from(sign(f, key), 'hex'))) return no('BAD_SIGNATURE');
  const age = +now - Date.parse(f.issued);
  if (!(age <= MAX_AGE && age >= -SKEW)) return no('EXPIRED');
  if (f.machine !== machine) return no('OTHER_MACHINE');
  if (!ledger.firstSeen(`mail:${f.id}`, now)) return no('DUPLICATE');
  return { ok: true, id: f.id, task: f.task };
}
