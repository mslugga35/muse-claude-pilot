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
 * The ids of all listed sessions and of the running ones, or null when the answer can't be trusted.
 * A crashed background session is still listed, but without a process id, until Claude's own background service has
 * restarted it (about 10 seconds, seen live with 2.1.358). Still without one at the next check = that did not work.
 */
export function readSessions({ status, stdout } = {}) {
  if (status !== 0) return null
  let list
  try { list = JSON.parse(stdout) } catch { return null }
  if (!Array.isArray(list) || !list.every((s) => UUID.test(s?.sessionId))) return null
  return { listed: list.map((s) => s.sessionId), running: list.filter((s) => Number.isInteger(s.pid)).map((s) => s.sessionId) }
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

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

function writeState(file, state) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(state))
  // Windows refuses this for a moment while a virus scanner reads the file
  for (let left = 10; ; left--) {
    try { return fs.renameSync(file + '.tmp', file) } catch (e) { if (!left || e.code !== 'EPERM') throw e }
    sleep(100)
  }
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
  const pause = path.join(dir, 'PAUSE')
  if (fs.existsSync(pause)) {
    // Written by the keeper itself: keep saying so until a person has looked
    const why = fs.readFileSync(pause, 'utf8')
    return why.startsWith('keeper: ') ? ['look', why.slice(8)] : ['paused']
  }

  const file = path.join(dir, 'state.json')
  const state = readState(file)
  const before = readSessions(run(['agents', '--json']))
  if (!before) return ['unknown', 'could not read the list of sessions, nothing done']

  if (before.running.includes(sessionId)) {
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

  // Trust the list, not the words: those can change with any update. A session that starts needs a few seconds.
  let after
  for (let i = 0; i < 4 && !after?.running.includes(sessionId); i++) { wait(); after = readSessions(run(['agents', '--json'])) }
  const said = /backgrounded\W+([0-9a-f]{8})\b/.exec(answer?.stdout ?? '')?.[1]
  const saysCopy = said && said !== sessionId.slice(0, 8)
  if (after?.running.includes(sessionId) && !saysCopy) {
    writeState(file, { ...tried, misses: 0 })
    return ['resumed']
  }

  // Only a clear no may be tried again later. Everything else could be a second session, so a person looks first
  const added = after?.listed.filter((id) => !before.listed.includes(id)) ?? []
  if (answer?.status !== 0 && after && !added.length && !saysCopy) return ['failed', `the resume command gave exit code ${answer?.status}`]
  const why = `there may be a second session (${[said, ...added].filter(Boolean).join(', ') || 'none seen'}). Look at "claude agents", then delete the file PAUSE`
  fs.writeFileSync(pause, 'keeper: ' + why)
  return ['look', why]
}

export function main(configFile) {
  const config = checkConfig(JSON.parse(fs.readFileSync(configFile, 'utf8')))
  const log = ([result, detail = '']) => {
    fs.appendFileSync(path.join(config.dir, 'keeper.log'), `${new Date().toISOString()} ${config.sessionId.slice(0, 8)} ${result} ${detail}`.trimEnd() + '\n')
    console.log(result, detail)
  }
  // No shell, so nothing in the prompt can become a command
  const run = (args) => spawnSync(config.claude, args, { cwd: config.cwd, encoding: 'utf8', timeout: 2 * MIN, windowsHide: true, input: '' })
  const wait = () => sleep(5000)
  let result
  try { result = check(config, { run, wait }) } catch (e) { result = ['stopped', e.message] }
  log(result)
  return ['stopped', 'failed', 'look', 'unknown'].includes(result[0]) ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) { console.error('usage: node keeper.js <config.json>'); process.exit(2) }
  process.exitCode = main(process.argv[2])
}
