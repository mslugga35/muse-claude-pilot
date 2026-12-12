// Canonical form and hashes for the maintenance protocol (spec/PROTOCOL.md section 2). Language-neutral on purpose:
// objects with keys sorted by UTF-16 code unit, no whitespace, JSON string escaping, integers only (no floats, so every
// language prints numbers the same way). The manifest hash is sha256 over these UTF-8 bytes, lowercase hex.
import crypto from 'node:crypto';

export function canonicalJson(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('canonical JSON allows safe integers only');
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => {
      if (v[k] === undefined) throw new Error(`canonical JSON: undefined value at ${k}`);
      return `${JSON.stringify(k)}:${canonicalJson(v[k])}`;
    }).join(',')}}`;
  }
  throw new Error(`canonical JSON: unsupported ${typeof v}`);
}

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const manifestHash = (manifest) => sha256(Buffer.from(canonicalJson(manifest), 'utf8'));
export const isHash = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

/** The owner's one-tap option text for a manifest: 40 characters, the Crosswalk option limit. 128-bit prefix. */
export const ownerOption = (hash) => `Approve ${hash.slice(0, 32)}`;
/** What an agent writes as the first line of its review task's done note. */
export const agentApprovalLine = (hash) => `APPROVE ${hash}`;
/** The exact bytes an owner signature covers (ed25519, raw, pinned public key). */
export const signedStatement = (hash) => Buffer.from(`museops.approval/1\n${hash}\n`, 'utf8');

/**
 * Parse JSON from bytes or text; strips a UTF-8 BOM (PowerShell 5.1 writes one). Strict at the approval boundary:
 * refuses duplicate object keys (JSON.parse keeps the last one, another parser might keep the first) and invalid UTF-8.
 */
export function parseJson(raw) {
  if (Buffer.isBuffer(raw)) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw); // throws on malformed UTF-8
    return parseJson(text);
  }
  const text = String(raw).replace(/^﻿/, '');
  const value = JSON.parse(text);
  assertNoDuplicateKeys(text);
  return value;
}

/** Walks the JSON text once (it already parsed) and throws on a repeated key inside any one object. */
function assertNoDuplicateKeys(text) {
  const stack = []; let i = 0;
  const readString = () => { let s = ''; i += 1; while (text[i] !== '"') { if (text[i] === '\\') { s += text.slice(i, i + 2); i += 2; } else { s += text[i]; i += 1; } } i += 1; return JSON.parse(`"${s}"`); };
  while (i < text.length) {
    const c = text[i];
    if (c === '{') { stack.push({ obj: true, keys: new Set(), expectKey: true }); i += 1; } else if (c === '[') { stack.push({ obj: false }); i += 1; } else if (c === '}' || c === ']') { stack.pop(); i += 1; } else if (c === ',') { const top = stack[stack.length - 1]; if (top?.obj) top.expectKey = true; i += 1; } else if (c === '"') {
      const top = stack[stack.length - 1];
      const s = readString();
      if (top?.obj && top.expectKey) {
        if (top.keys.has(s)) throw new Error(`duplicate key "${s}"`);
        top.keys.add(s); top.expectKey = false;
      }
    } else i += 1;
  }
}
