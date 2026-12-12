// Hashing and strict JSON for the maintenance runner (v2). parseJson is the one parser at every trust boundary (requests,
// statements, policy): strict UTF-8, BOM stripped, duplicate object keys refused (JSON.parse keeps the last one, another
// parser might keep the first, so a reviewer and the runner could read different values).
import crypto from 'node:crypto';

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const isHash = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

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
