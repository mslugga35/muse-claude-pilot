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

/** Parse JSON from bytes or text; strips a UTF-8 BOM (PowerShell 5.1 writes one). Throws on anything else. */
export function parseJson(raw) {
  return JSON.parse(String(raw).replace(/^﻿/, ''));
}
