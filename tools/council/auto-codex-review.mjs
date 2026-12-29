#!/usr/bin/env node
// Automatic independent Codex review of open PRs (council rule: Codex = read-only code review, $0, ChatGPT sign-in only).
//
//   node tools/council/auto-codex-review.mjs [--repos owner/a,owner/b] [--cap 6] [--dry-run] [--pr N]
//        [--state <json>] [--out-dir <dir>] [--council-dir <dir>] [--max-reviews N]
//
// What it does: lists open PRs, skips any (repo, PR, head SHA) already reviewed, stops at the daily cap or while
// backing off after an allowance error, builds a packet of REQUIREMENTS (PR title + body) + CHANGE.diff only, runs the
// council's codex-review.sh (read-only throwaway copy, ChatGPT login required, secret guard), and PRINTS the review.
// It never posts anywhere; the caller (worker / session) posts the printed text to the board.
// Exit: 0 ran or nothing to do, 2 bad usage, 3 codex not signed in, 10 stopped by backoff/cap with work pending.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, emptyState, reviewKey, plan, classifyFailure, recordSuccess, recordFailure, prune, fallbackReviewer } from './auto-codex-lib.mjs';

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : dflt; };
const flag = (name) => process.argv.includes(`--${name}`);

const HOME = os.homedir();
const REPOS = (arg('repos', 'mslugga35/muse-claude-pilot')).split(',').map((s) => s.trim()).filter(Boolean);
const CAP = Number(arg('cap', DEFAULTS.dailyCap));
const MAX_RUN = Number(arg('max-reviews', CAP));
const COUNCIL = arg('council-dir', path.join(HOME, 'AI Collaboration', 'council'));
const STATE_PATH = arg('state', path.join(HOME, '.claude', 'state', 'auto-codex-review.json'));
const OUT_DIR = arg('out-dir', path.join(os.tmpdir(), 'auto-codex-review'));
const DRY = flag('dry-run');
const ONLY_PR = arg('pr') ? Number(arg('pr')) : null;
if (!Number.isFinite(CAP) || CAP < 0) { console.error('bad --cap'); process.exit(2); }

const loadState = () => { try { return { ...emptyState(), ...JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) }; } catch { return emptyState(); } };
const saveState = (s) => { fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true }); fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); };
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function listPrs() {
  const out = [];
  for (const repo of REPOS) {
    const rows = JSON.parse(gh(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '50', '--json', 'number,title,body,headRefOid,baseRefName,isDraft,files,changedFiles']));
    for (const r of rows) if (!ONLY_PR || r.number === ONLY_PR) out.push({ repo, ...r });
  }
  return out;
}

const PROMPT = (id, key) => `You are the independent Codex code/security reviewer on an AI council. Task id ${id}, round 1, agent "Codex", model = the model you are running as.
Inputs (copied verbatim by a script, no summaries): REQUIREMENTS.md (the PR's own title and description) and CHANGE.diff (the full PR diff). Review ${key}.
Judge whether the change does what REQUIREMENTS says and is correct and secure: logic bugs, unsafe input handling, secrets, permission or data-loss risks, missing tests.
Report ONLY real defects you can point to in CHANGE.diff, each as an objection (C1, C2...) with target file:line, evidence quoted from the diff, alternative, risk, validation. Rate severity in the issue text (HIGH/MEDIUM/LOW). If the change is sound, say so with an empty objections list; do not invent issues. Do not modify files. Answer only in the required JSON schema.
`;

function buildPacket(pr, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'REQUIREMENTS.md'), `# ${pr.title}\n\n${pr.body || '(no description)'}\n`);
  let diff = gh(['pr', 'diff', String(pr.number), '-R', pr.repo]);
  let note = '';
  if (Buffer.byteLength(diff) > DEFAULTS.maxDiffBytes) {
    diff = diff.slice(0, DEFAULTS.maxDiffBytes);
    note = `\n\n[auto-codex-review: diff truncated at ${DEFAULTS.maxDiffBytes} bytes]\n`;
  }
  fs.writeFileSync(path.join(dir, 'CHANGE.diff'), diff + note);
  fs.writeFileSync(path.join(dir, 'MANIFEST.txt'), `repo: ${pr.repo}\npr: ${pr.number}\nhead: ${pr.headRefOid}\nbuilt: ${new Date().toISOString()}\n`);
}

function formatReview(pr, r) {
  const L = [`[CODEX REVIEW] ${pr.repo}#${pr.number} @ ${pr.headRefOid.slice(0, 10)} (auto, read-only, requirements + diff only)`, `Position: ${r.position}`, `Rationale: ${r.rationale}`];
  if (r.objections?.length) for (const o of r.objections) L.push(`- ${o.id} ${o.target}: ${o.issue} | evidence: ${o.evidence} | fix: ${o.alternative}`);
  else L.push('Objections: none');
  if (r.concerns?.length) L.push(`Concerns: ${r.concerns.join('; ')}`);
  L.push(`Next: ${r.next_action} (${r.disagreement_status})`);
  return L.join('\n');
}

function main() {
  const now = new Date();
  const state = prune(loadState(), now);
  const prs = listPrs();
  const p = plan(state, prs, now, CAP);
  console.error(`auto-codex: ${prs.length} open PRs, ${p.pending} need review, used today ${p.usedToday}/${CAP}, backoff=${p.inBackoff ? state.backoff.until : 'no'}`);
  if (DRY) { for (const pr of p.run) console.log(`WOULD REVIEW ${reviewKey(pr.repo, pr.number, pr.headRefOid)}`); return 0; }
  if (!p.run.length) { printFallback(p.waiting, p.inBackoff ? 'BACKOFF' : 'CAP'); return p.pending ? 10 : 0; }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const script = path.join(COUNCIL, 'codex-review.sh');
  if (!fs.existsSync(script)) { console.error(`council script missing: ${script}`); return 2; }
  let code = 0;
  for (const pr of p.run.slice(0, MAX_RUN)) {
    const key = reviewKey(pr.repo, pr.number, pr.headRefOid);
    const tag = `${pr.repo.replace('/', '_')}-${pr.number}-${pr.headRefOid.slice(0, 8)}`;
    const packet = path.join(OUT_DIR, `${tag}.packet`);
    const promptFile = path.join(OUT_DIR, `${tag}.prompt.txt`);
    const outJson = path.join(OUT_DIR, `${tag}.json`);
    buildPacket(pr, packet);
    fs.writeFileSync(promptFile, PROMPT(`AUTO-${pr.repo.split('/')[1]}-${pr.number}`, key));
    const res = spawnSync('bash', [script, packet, promptFile, outJson], { encoding: 'utf8', timeout: 600_000, env: { ...process.env, OPENAI_API_KEY: '', CODEX_API_KEY: '' } });
    const text = `${res.stdout || ''}\n${res.stderr || ''}\n${safeRead(outJson + '.events.jsonl').slice(-4000)}`;
    if (res.status === 0 && fs.existsSync(outJson)) {
      const review = JSON.parse(fs.readFileSync(outJson, 'utf8'));
      recordSuccess(state, key, new Date(), { objections: review.objections?.length ?? 0, out: outJson });
      saveState(state);
      console.log(formatReview(pr, review) + '\n');
    } else {
      const kind = classifyFailure(res.status ?? 124, text);
      recordFailure(state, key, kind, new Date());
      saveState(state);
      console.error(`auto-codex: ${key} failed (${kind}, exit ${res.status}); ${redact(text).slice(-300)}`);
      // Every PR Codex did not review gets a fallback line: this one always, and on a stop the rest of the batch too.
      const rest = [...p.run.slice(p.run.indexOf(pr) + 1), ...p.waiting];
      if (kind === 'ALLOWANCE') { printFallback([pr, ...rest], 'ALLOWANCE'); return 10; } // backoff is saved
      if (kind === 'NOT_SIGNED_IN') { printFallback([pr, ...rest], 'NOT_SIGNED_IN'); return 3; }
      printFallback([pr], kind);
      code = code || 0;
    }
  }
  printFallback(p.waiting, 'CAP');
  return code;
}

// One line per PR Codex could not take, naming the independent reviewer the caller runs instead (requirements + diff only).
function printFallback(prs, why) {
  for (const pr of prs || []) {
    const f = fallbackReviewer((pr.files || []).map((x) => x.path), Number(pr.changedFiles) || 0);
    console.log(`FALLBACK-REVIEW ${reviewKey(pr.repo, pr.number, pr.headRefOid)} reason=${why} reviewer="${f.reviewer}" tier=${f.tier}${f.ownerApprovalStillRequired ? ' owner-approval-still-required' : ''}`);
  }
}
const safeRead = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const redact = (s) => String(s).replace(/(sk-|ghp_|github_pat_|eyJ)[A-Za-z0-9_.-]{12,}/g, '$1***');

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) process.exit(main());
