// Session keeper: when one named Claude Code session is gone at two checks in a row, resume that same session once.
// One run = one check. A scheduler runs it every 10 to 15 minutes: node keeper.js <config.json>
// It never stops a process, never changes a permission and never passes an option that could start a copy.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
// Two checks closer together than this count as one, so a double start can't make "twice in a row" out of one moment
const MIN_GAP = 5 * MIN

/**
 * The ids of the running sessions, or null when the answer can't be trusted.
 * A crashed background session is still listed, but without a process id, until Claude's own background service has
 * restarted it (about 10 seconds, seen live with 2.1.358). Still without one at the next check = that did not work.
 */
export function readSessions({ status, stdout } = {}) {
  if (status !== 0) return null
  let list
  try { list = JSON.parse(stdout) } catch { return null }
  if (!Array.isArray(list) || !list.every((s) => UUID.test(s?.sessionId))) return null
  return list.filter((s) => Number.isInteger(s.pid)).map((s) => s.sessionId)
}

/** A missing file is a first run. Anything unreadable throws: guessing would forget the limits. */
export function readState(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return { misses: 0, lastMiss: 0, attempts: [] }
    throw e
  }
  const s = JSON.parse(text)
  const time = (n) => Number.isFinite(n) && n >= 0
  if (!s || !Number.isInteger(s.misses) || s.misses < 0 || !time(s.lastMiss) || !Array.isArray(s.attempts) || !s.attempts.every(time)) {
    throw new Error('the state file is damaged')
  }
  return s
}

function writeState(file, state) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(state))
  fs.renameSync(file + '.tmp', file)
}

export function checkConfig(c) {
  if (!UUID.test(c?.sessionId)) throw new Error('sessionId must be the full session id, in small letters')
  for (const k of ['claude', 'cwd', 'dir']) if (typeof c[k] !== 'string' || !path.isAbsolute(c[k])) throw new Error(`${k} must be a full path`)
  // A prompt that starts with a dash would be read as an option
  if (typeof c.prompt !== 'string' || !/^[A-Za-z]/.test(c.prompt)) throw new Error('prompt must start with a letter')
  return c
}

/** One check. `run(args)` calls the claude program and returns { status, stdout }. Returns [result, detail]. */
export function check(config, { run, now = Date.now(), wait = () => {} }) {
  const { sessionId, dir, prompt } = checkConfig(config)
  if (fs.existsSync(path.join(dir, 'PAUSE'))) return ['paused']

  const file = path.join(dir, 'state.json')
  const state = readState(file)
  const before = readSessions(run(['agents', '--json']))
  if (!before) return ['unknown', 'could not read the list of sessions, nothing done']

  if (before.includes(sessionId)) {
    if (state.misses) writeState(file, { ...state, misses: 0 })
    return ['running']
  }

  // A clock that was set back must not hide an attempt: those count too
  const attempts = state.attempts.filter((t) => now - t < DAY)
  if (state.misses && Math.abs(now - state.lastMiss) < MIN_GAP) return ['gone', 'checked again too soon, not counted']
  const next = { misses: state.misses + 1, lastMiss: now, attempts }
  if (next.misses < 2) { writeState(file, next); return ['gone', 'first time, waiting for the next check'] }
  if (attempts.some((t) => now - t < HOUR)) { writeState(file, next); return ['limit', 'already tried within the hour'] }
  if (attempts.length >= 4) { writeState(file, next); return ['limit', 'already tried 4 times in 24 hours'] }

  // Saved first: if this program dies right after the command, the attempt still counts
  const tried = { ...next, attempts: [...attempts, now] }
  writeState(file, tried)
  const answer = run(['--bg', '--resume', sessionId, prompt])
  const said = /backgrounded\W+([0-9a-f]{8})\b/.exec(answer?.stdout ?? '')?.[1]
  if (said && said !== sessionId.slice(0, 8)) {
    // Never add another copy every hour: a person looks first and deletes the file
    fs.writeFileSync(path.join(dir, 'PAUSE'), `copy ${said}`)
    return ['copy', `a second session was started: ${said}. Paused; stop one of the two by hand, then delete PAUSE`]
  }
  if (answer?.status !== 0 || !said) return ['failed', `the resume command gave exit code ${answer?.status}`]

  wait()
  const after = readSessions(run(['agents', '--json']))
  if (!after?.includes(sessionId)) return ['failed', 'the command said yes, but the session is not in the list']
  writeState(file, { ...tried, misses: 0 })
  return ['resumed']
}

export function main(configFile) {
  const config = checkConfig(JSON.parse(fs.readFileSync(configFile, 'utf8')))
  const log = ([result, detail = '']) => {
    fs.appendFileSync(path.join(config.dir, 'keeper.log'), `${new Date().toISOString()} ${config.sessionId.slice(0, 8)} ${result} ${detail}`.trimEnd() + '\n')
    console.log(result, detail)
  }
  // No shell, so nothing in the prompt can become a command
  const run = (args) => spawnSync(config.claude, args, { cwd: config.cwd, encoding: 'utf8', timeout: 2 * MIN, windowsHide: true, input: '' })
  const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)
  let result
  try { result = check(config, { run, wait }) } catch (e) { result = ['stopped', e.message] }
  log(result)
  return ['stopped', 'failed', 'copy', 'unknown'].includes(result[0]) ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) { console.error('usage: node keeper.js <config.json>'); process.exit(2) }
  process.exitCode = main(process.argv[2])
}
