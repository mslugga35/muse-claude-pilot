// Assignee-name matching (owner 2026-12-01, task acbdqc). All names live in harness-names.json, nowhere else.
import { createRequire } from 'node:module';

export const NAMES = createRequire(import.meta.url)('./harness-names.json');

const lower = (name) => name.normalize('NFKC').toLowerCase();
const nameWords = (name) => lower(name).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// 'pc' and 'mslugga' (the tags without their number), with any punctuation allowed between the characters.
const PREFIXES = [...new Set(Object.values(NAMES.machines).flatMap((m) => m.tags.map((t) => t.replace(/\d+$/, ''))))];
const GAP = '[\\W_]*';
// A second machine in shorthand: 'PC1/2', 'PC1 and 2', 'PC1-2'. One digit standing alone, so '/2026' and 'and 1st' are not one.
const ALSO = '(?:(?:\\s*(?:[/&+]|and|or)\\s*|[-\u2010-\u2015])\\d(?![a-z0-9]))';
// The main number has no end boundary on purpose: 'PC1PC2' must still count as naming PC1.
const MENTIONS = PREFIXES.map((p) => [p, new RegExp(`${[...p].join(GAP)}${GAP}(\\d+)(${ALSO}*)`, 'g')]);
/**
 * Every machine a name mentions, as tags. Read from the raw text, not from words, so 'PC 1', 'P.C.1' and 'HarnessPC1' all
 * count, and 'PC1/2' means both. A plain number after a tag ('PC2 2026') is not a machine.
 */
export function machineTags(name) {
  return MENTIONS.flatMap(([p, re]) => [...lower(name).matchAll(re)].flatMap((m) => [m[1], ...(m[2].match(/\d+/g) || [])].map((n) => p + n)));
}

/**
 * How an assignee name relates to this machine's worker (cfg: { machine, harnessNames }):
 *  'exact'   a listed name, ignoring case
 *  'variant' a listed name with different punctuation, or this machine's tag plus a worker word (extra words are fine)
 *  'unknown' this machine's tag but no known worker word: claimed, and the run posts a note naming it (safety net)
 *  'other'   names this machine but belongs to another agent there (an interactive session, Codex, a relay): not claimed
 *  null      not ours. Any OTHER machine's tag always lands here, whatever else the name says.
 */
// The execution role's names (P0-1218 Phase B, EXEC-CONTRACT.md), as words, so no punctuation variant of one reaches the review role.
const EXEC_WORDS = Object.values(NAMES.machines).map((m) => m.exec).filter((n) => typeof n === 'string' && n).map((n) => nameWords(n).join(' '));
export function matchName(name, cfg) {
  if (typeof name !== 'string') return null; // a malformed board row must never stop the check
  const words = nameWords(name);
  const tags = machineTags(name);
  const own = NAMES.machines[cfg.machine].tags;
  if (tags.some((t) => !own.includes(t))) return null;
  // An exec name of this machine belongs to its execution role: never 'exact', 'variant' or 'unknown' for the review role.
  if (EXEC_WORDS.includes(words.join(' '))) return 'other';
  if (cfg.harnessNames.includes(name.trim().toLowerCase())) return 'exact';
  if (cfg.harnessNames.some((n) => nameWords(n).join(' ') === words.join(' '))) return 'variant';
  if (!tags.length) return null;
  if (words.some((w) => NAMES.otherAgentWords.includes(w))) return 'other';
  return words.some((w) => NAMES.workerWords.includes(w)) ? 'variant' : 'unknown';
}

export const isOurs = (name, cfg) => ['exact', 'variant', 'unknown'].includes(matchName(name, cfg));

/** This machine's execution-role board name ('Exec Worker PC1'), or ''. */
export const execName = (machine) => (typeof NAMES.machines[machine]?.exec === 'string' ? NAMES.machines[machine].exec : '');
/** The execution role matches its own name EXACTLY (case and outer spaces aside): no variants, no tags, no other machine's name. */
export function isExecName(name, cfg) {
  const own = execName(cfg.machine);
  return typeof name === 'string' && !!own && name.trim().toLowerCase() === own.toLowerCase();
}
