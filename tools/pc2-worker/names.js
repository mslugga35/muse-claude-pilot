// Assignee-name matching (owner 2026-12-01, task acbdqc). All names live in harness-names.json, nowhere else.
import { createRequire } from 'node:module';

export const NAMES = createRequire(import.meta.url)('./harness-names.json');

/** Lower-case words only; 'PC 2', 'PC-2' and 'pc2' are one tag, and 'PC1/2' names both machines. */
export function nameWords(name) {
  let s = String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  s = s.replace(/\bpc (?=\d)/g, 'pc');
  for (let prev = ''; prev !== s;) { prev = s; s = s.replace(/\b(pc\d+) (\d+)\b/g, '$1 pc$2'); }
  return s ? s.split(' ') : [];
}

/**
 * How an assignee name relates to this machine's worker (cfg: { machine, harnessNames }):
 *  'exact'   a listed name, ignoring case
 *  'variant' a listed name with different punctuation, or this machine's tag plus a worker word (extra words are fine)
 *  'unknown' this machine's tag but no known worker word: claimed, and the run posts a note naming it (safety net)
 *  'other'   names this machine but belongs to another agent there (an interactive session, Codex, a relay): not claimed
 *  null      not ours. Any OTHER machine's tag always lands here, whatever else the name says.
 */
export function matchName(name, cfg) {
  const words = nameWords(name);
  if (!words.length) return null;
  const own = NAMES.machines[cfg.machine].tags;
  const foreign = Object.entries(NAMES.machines).filter(([m]) => m !== cfg.machine).flatMap(([, v]) => v.tags);
  if (words.some((w) => foreign.includes(w) || (/^pc\d+$/.test(w) && !own.includes(w)))) return null;
  if (cfg.harnessNames.includes(String(name).trim().toLowerCase())) return 'exact';
  if (cfg.harnessNames.some((n) => nameWords(n).join(' ') === words.join(' '))) return 'variant';
  if (!words.some((w) => own.includes(w))) return null;
  if (words.some((w) => NAMES.otherAgentWords.includes(w))) return 'other';
  return words.some((w) => NAMES.workerWords.includes(w)) ? 'variant' : 'unknown';
}

export const isOurs = (name, cfg) => ['exact', 'variant', 'unknown'].includes(matchName(name, cfg));
