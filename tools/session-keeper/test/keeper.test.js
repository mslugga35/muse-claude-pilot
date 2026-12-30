import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { check, checkConfig } from '../keeper.js'

const ID = '11111111-2222-3333-4444-555555555555', OTHER = '99999999-2222-3333-4444-555555555555'
const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 30)
const list = (...ids) => ({ status: 0, stdout: JSON.stringify(ids.map((sessionId) => ({ sessionId, pid: 1 }))) })
const YES = { status: 0, stdout: `backgrounded · ${ID.slice(0, 8)} · My session\n` }

/** A pretend claude program. `up` says whether the session runs; `answer` is what a resume prints. */
function setup(t, { up = false, answer = YES, comesBack = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const w = { dir, up, answer, listing: null, resumes: [], state: path.join(dir, 'state.json') }
  w.config = { sessionId: ID, dir, claude: path.join(dir, 'claude'), cwd: dir, prompt: 'Read the handoff file and carry on.' }
  w.run = (args) => {
    if (args[0] === 'agents') { assert.deepEqual(args, ['agents', '--json']); return w.listing ?? list(OTHER, ...(w.up ? [ID] : [])) }
    w.resumes.push({ args, at: w.now, saved: JSON.parse(fs.readFileSync(w.state, 'utf8')).attempts })
    if (comesBack) w.up = true
    return w.answer
  }
  w.at = (minutes) => { w.now = T0 + minutes * MIN; return check(w.config, { run: w.run, now: w.now })[0] }
  return w
}

test('running at three checks: no command, nothing written', (t) => {
  const w = setup(t, { up: true })
  assert.deepEqual([0, 15, 30].map(w.at), ['running', 'running', 'running'])
  assert.equal(w.resumes.length, 0)
  assert.equal(fs.existsSync(w.state), false)
})

test('gone twice: exactly one command, without options, and the attempt is saved before it', (t) => {
  const w = setup(t)
  assert.deepEqual([0, 15, 30].map(w.at), ['gone', 'resumed', 'running'])
  assert.equal(w.resumes.length, 1)
  assert.deepEqual(w.resumes[0].args, ['--bg', '--resume', ID, w.config.prompt])
  assert.deepEqual(w.resumes[0].saved, [T0 + 15 * MIN])
})

test('crashed: still in the list, but without a process id, counts as gone', (t) => {
  const w = setup(t)
  const crashed = { status: 0, stdout: JSON.stringify([{ sessionId: ID, state: 'working' }]) }
  w.listing = crashed
  assert.equal(w.at(0), 'gone')
  w.answer = YES
  const run = w.run
  w.run = (args) => { const r = run(args); if (args[0] === '--bg') w.listing = null; return r }
  assert.equal(w.at(15), 'resumed')
  assert.equal(w.resumes.length, 1)
})

test('gone once, then back: no command, and the count starts again', (t) => {
  const w = setup(t)
  assert.equal(w.at(0), 'gone'); w.up = true
  assert.equal(w.at(15), 'running'); w.up = false
  assert.equal(w.at(30), 'gone')
  assert.equal(w.resumes.length, 0)
})

test('two checks at almost the same moment count as one', (t) => {
  const w = setup(t)
  assert.deepEqual([0, 1].map(w.at), ['gone', 'gone'])
  assert.equal(w.resumes.length, 0)
})

test('gone for 24 hours: four commands, at least an hour apart; a fifth only after a day', (t) => {
  const w = setup(t, { comesBack: false })
  for (let m = 0; m < 24 * 60; m += 15) w.at(m)
  assert.equal(w.resumes.length, 4)
  w.resumes.slice(1).forEach((r, i) => assert.ok(r.at - w.resumes[i].at >= HOUR))
  for (let m = 24 * 60; m <= 25 * 60; m += 15) w.at(m)
  assert.equal(w.resumes.length, 5)
  assert.ok(w.resumes[4].at - w.resumes[0].at >= 24 * HOUR)
})

test('stopped again within the hour: not resumed until the hour is over', (t) => {
  const w = setup(t)
  w.at(0); assert.equal(w.at(15), 'resumed'); w.up = false
  assert.deepEqual([30, 45, 60].map(w.at), ['gone', 'limit', 'limit'])
  assert.equal(w.at(75), 'resumed')
})

test('an answer that can not be trusted: nothing done and nothing counted', (t) => {
  const w = setup(t)
  w.at(0)
  const saved = fs.readFileSync(w.state, 'utf8')
  const bad = [{ status: 1, stdout: '[]' }, { status: null, stdout: null }, { status: 0, stdout: 'oops' }, { status: 0, stdout: '{}' }, { status: 0, stdout: '[{"pid":1}]' }]
  bad.forEach((b, i) => { w.listing = b; assert.equal(w.at(15 * (i + 1)), 'unknown') })
  assert.equal(w.resumes.length, 0)
  assert.equal(fs.readFileSync(w.state, 'utf8'), saved)
})

test('a PAUSE file: not even the list is read', (t) => {
  const w = setup(t)
  fs.writeFileSync(path.join(w.dir, 'PAUSE'), '')
  w.run = () => assert.fail('called claude')
  assert.deepEqual([0, 15, 30].map(w.at), ['paused', 'paused', 'paused'])
})

test('a damaged state file stops the run and stays as it is', (t) => {
  for (const text of ['', '{', 'null', '{"misses":1}', '{"misses":1,"lastMiss":0,"attempts":["x"]}', '{"misses":-1,"lastMiss":0,"attempts":[]}']) {
    const w = setup(t)
    fs.writeFileSync(w.state, text)
    assert.throws(() => w.at(0), undefined, text)
    assert.equal(fs.readFileSync(w.state, 'utf8'), text)
    assert.equal(w.resumes.length, 0)
  }
})

test('a copy, a refusal and a session that does not come back are reported and count for the hour', (t) => {
  for (const [answer, comesBack, result] of [
    [{ status: 0, stdout: `backgrounded · ${OTHER.slice(0, 8)}\n` }, false, 'copy'],
    [{ status: 1, stdout: '' }, false, 'failed'],
    [{ status: 0, stdout: 'something new' }, true, 'failed'],
    [YES, false, 'failed'],
  ]) {
    const w = setup(t, { answer, comesBack })
    w.at(0); assert.equal(w.at(15), result); w.up = false
    const later = [30, 45, 60].map(w.at)
    if (result === 'copy') assert.deepEqual(later, ['paused', 'paused', 'paused'])
    assert.equal(w.resumes.length, 1)
  }
})

test('a clock set back does not forget an attempt', (t) => {
  const w = setup(t, { comesBack: false })
  w.at(0); w.at(15)
  for (const m of [-600, -585, -570]) assert.notEqual(w.at(m), 'resumed')
  assert.equal(w.resumes.length, 1)
})

test('the state can not be saved: no command', (t) => {
  const w = setup(t)
  w.at(0)
  fs.mkdirSync(w.state + '.tmp')
  assert.throws(() => w.at(15))
  assert.equal(w.resumes.length, 0)
})

test('a config that could do something else is refused', (t) => {
  const { config } = setup(t)
  for (const bad of [{ sessionId: ID.slice(0, 8) }, { sessionId: undefined }, { claude: 'claude' }, { cwd: '.' }, { dir: undefined }, { prompt: '--model opus' }, { prompt: '' }]) {
    assert.throws(() => checkConfig({ ...config, ...bad }))
  }
})

test('the program itself: exit code and one log line', (t) => {
  const { config, dir, state } = setup(t)
  const file = path.join(dir, 'config.json'), keeper = fileURLToPath(new URL('../keeper.js', import.meta.url))
  fs.writeFileSync(file, JSON.stringify(config))
  const start = () => spawnSync(process.execPath, [keeper, file], { encoding: 'utf8' }).status
  fs.writeFileSync(path.join(dir, 'PAUSE'), '')
  assert.equal(start(), 0)
  fs.rmSync(path.join(dir, 'PAUSE'))
  assert.equal(start(), 1) // there is no claude program here
  fs.writeFileSync(state, '{')
  assert.equal(start(), 1)
  const log = fs.readFileSync(path.join(dir, 'keeper.log'), 'utf8').trim().split('\n').map((l) => l.split(' ')[2])
  assert.deepEqual(log, ['paused', 'unknown', 'stopped'])
})
