// CLAUDE-OPS mail check. A mail can only say "look at board task X": it never carries instructions, so a forged or
// injected mail has nothing to execute. The task itself still has to pass the worker's own board trust filter.
// The HMAC key is agreed outside email: 32 random bytes, given as hex (64 chars) or base64. With no valid key every
// message is refused. Delivery is at-most-once: see Ledger.firstSeen.
import { createHmac, timingSafeEqual } from 'node:crypto';

const FIELDS = { id: /^[A-Z0-9][A-Z0-9-]{2,40}$/, machine: /^PC[12]$/, task: /^\w{2,20}$/, issued: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/ };
const NAMES = Object.keys(FIELDS);
const MAX_AGE = 24 * 60 * 60 * 1000;
const SKEW = 5 * 60 * 1000;
/** How long a seen message id must be remembered: anything older is refused as EXPIRED before the id is looked up. */
export const SEEN_TTL = MAX_AGE + SKEW;
const payload = (f) => ['CLAUDE-OPS/1', ...NAMES.map((n) => `${n}=${f[n]}`)].join('\n');

/**
 * The key as bytes, or null. Accepts a Buffer, a hex string or a base64 string that decodes to at least 32 bytes.
 * A string made only of hex digits (even length) is ALWAYS read as hex, so give a base64 key that happens to be all hex
 * digits as a Buffer instead. Both ends must use the same form.
 */
export function decodeKey(key) {
  let buf = null;
  if (Buffer.isBuffer(key)) buf = key;
  else if (typeof key === 'string' && /^(?:[0-9a-f]{2})+$/i.test(key)) buf = Buffer.from(key, 'hex');
  else if (typeof key === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(key) && key.length % 4 === 0) buf = Buffer.from(key, 'base64');
  return buf && buf.length >= 32 ? buf : null;
}

export function sign(fields, key) {
  const k = decodeKey(key);
  if (!k) throw new Error('key must decode to at least 32 bytes');
  return createHmac('sha256', k).update(payload(fields)).digest('hex');
}

export function format(fields, key) { return `${payload(fields)}\nsig=${sign(fields, key)}`; }

/** { ok: true, id, task } or { ok: false, reason }. Never throws on bad input. Nothing is remembered until every other check has passed. */
export function check(mail, { key, machine, now, ledger } = {}) {
  const no = (reason) => ({ ok: false, reason });
  const subject = mail && typeof mail.subject === 'string' ? mail.subject : '';
  const body = mail && mail.body;
  if (/\[RESULT\]/i.test(subject)) return no('RESULT_IGNORED'); // loop guard: answers are never new work
  const k = decodeKey(key);
  if (!k) return no('NO_KEY');
  if (typeof body !== 'string' || body.length > 1000) return no('BAD_FORMAT');
  const lines = body.trim().split(/\r?\n/);
  const want = [...NAMES, 'sig'];
  if (lines.length !== want.length + 1 || lines[0] !== 'CLAUDE-OPS/1') return no('BAD_FORMAT');
  const f = {};
  for (const [i, n] of want.entries()) {
    const value = lines[i + 1].startsWith(`${n}=`) ? lines[i + 1].slice(n.length + 1) : '';
    if (!(n === 'sig' ? /^[0-9a-f]{64}$/ : FIELDS[n]).test(value)) return no('BAD_FORMAT');
    f[n] = value;
  }
  if (!timingSafeEqual(Buffer.from(f.sig, 'hex'), Buffer.from(sign(f, k), 'hex'))) return no('BAD_SIGNATURE');
  const age = +now - Date.parse(f.issued);
  if (!(age <= MAX_AGE && age >= -SKEW)) return no('EXPIRED');
  if (f.machine !== machine) return no('OTHER_MACHINE');
  let first;
  try { first = ledger.firstSeen(`mail:${f.id}`, now); } catch { return no('LEDGER_ERROR'); } // missing ledger, SQLITE_BUSY, ...
  if (!first) return no('DUPLICATE');
  return { ok: true, id: f.id, task: f.task };
}
