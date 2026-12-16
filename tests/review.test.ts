import { expect, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { amend, blockOf, bytesOf, dayOf, dayRecord, drawDay, drawMonth, isDay, isTask, record } from '../hooks/ledger'
import type { TaskRecord } from '../hooks/ledger'
import { excerptOf } from '../hooks/meter'
import { HEADLESS, MIN, NOW, ROOT, START, dayFile, done, forked, handed, host, monthFile, standing, typed, usage } from './kit'

// Cases a review of 0.3.0 found, each as the behaviour that is right.

const brief = (tasks: readonly TaskRecord[]) =>
  tasks.map(t => ({ n: t.n, usd: t.usd, tokens: t.tokens, prompt: t.prompt, agentRuns: t.agentRuns }))

const ONE = { input: 1, output: 100, cacheRead: 1000, cacheWrite: 0 }
const NOTICE = '<task-notification>bg done</task-notification>'

// ---- prompts typed over a running turn

test('a notice that holds a typed-over prompt’s words hands nothing over: the prompt’s own turn begins its task', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('run the tests'))
  await $.turn.start({ text: 'run the tests', turnId: 't1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('yes', 'composer', 't1'))
  for (const text of [
    '[SYSTEM NOTIFICATION - NOT USER INPUT] Background command finished: yes | head exited 0',
    'Another Claude session sent a message while you were working: <agent-message from="A1">yes, done</agent-message>',
  ]) {
    await $.prompt.attachment({ type: 'queued_command', text, origin: { kind: 'engine' } })
  }
  world.usd = 0.5
  await $.turn.complete(done('t1', MIN, usage(1, 100, 1000, 0)))
  // the turn ended before the prompt was handed to it: it gets a turn of its own
  await $.turn.start({ text: 'yes', turnId: 't2' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('t2', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, tokens: ONE, prompt: 'run the tests', agentRuns: 0 },
    { n: 2, usd: 0.5, tokens: ONE, prompt: 'yes', agentRuns: 0 },
  ])
})

test('a prompt that waits for a turn of its own keeps its task, though a notice arrives first', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('second thing', 'composer', 't1'))
  world.usd = 0.5
  await $.turn.complete(done('t1', MIN, usage(1, 100, 1000, 0)))
  await $.prompt.submit(typed(NOTICE, 'task-notification'))
  await $.turn.start({ text: 'second thing', turnId: 't2' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('t2', MIN, usage(1, 100, 1000, 0)))
  // the notice's own turn follows, and is part of the task
  await $.turn.start({ text: NOTICE, turnId: 't3' })
  await clock.advance(MIN)
  world.usd = 1.25
  await $.turn.complete(done('t3', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, tokens: ONE, prompt: 'first', agentRuns: 0 },
    { n: 2, usd: 0.75, tokens: { input: 2, output: 200, cacheRead: 2000, cacheWrite: 0 }, prompt: 'second thing', agentRuns: 0 },
  ])
})

test('the turn a notice wakes begins no task for a prompt that still stands armed', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('second thing', 'composer', 't1'))
  // handed to the turn in words the mod does not know: it stands armed, unseen
  await $.prompt.attachment({ type: 'queued_command', text: 'A message came in: second thing', origin: { kind: 'engine' } })
  world.usd = 0.5
  await $.turn.complete(done('t1', MIN, usage(1, 100, 1000, 0)))
  await $.prompt.submit(typed(NOTICE, 'task-notification'))
  await $.turn.start({ text: NOTICE, turnId: 't2' })
  await clock.advance(MIN)
  world.usd = 0.75
  await $.turn.complete(done('t2', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.75, tokens: { input: 2, output: 200, cacheRead: 2000, cacheWrite: 0 }, prompt: 'first', agentRuns: 0 },
  ])
  // the person's next prompt begins a task as ever, under its own name
  await $.prompt.submit(typed('third'))
  await $.turn.start({ text: 'third', turnId: 't3' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('t3', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => t.prompt)).toEqual(['first', 'third'])
})

test('a prompt handed to its turn is part of that turn’s task, and a later notice begins nothing', async ($, on) => {
  const { clock, world, tasks } = host(on, { env: { HOME: '/Users/dev', USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  await $.session.start(START)
  await $.prompt.submit(typed('first, for ABC-1'))
  await $.turn.start({ text: 'first, for ABC-1', turnId: 't1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('and ABC-2 as well', 'composer', 't1'))
  await $.prompt.attachment(handed('and ABC-2 as well'))
  world.usd = 0.5
  await $.turn.complete(done('t1', MIN, usage(1, 100, 1000, 0)))
  await $.prompt.submit(typed(NOTICE, 'task-notification'))
  await $.turn.start({ text: NOTICE, turnId: 't2' })
  await clock.advance(MIN)
  world.usd = 0.75
  await $.turn.complete(done('t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.jira])).toEqual([['first, for ABC-1', ['ABC-1', 'ABC-2']]])
})

// ---- dollars, and work that outlives its task

test('a task that opens while the answer before is still being recorded starts its dollars where that record ends', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('second', 'composer', 't1'))
  world.usd = 0.5
  const ending = $.turn.complete(done('t1', MIN, usage(1, 100, 1000, 0)))
  // not handed over: its own turn starts as the first ends
  await $.turn.start({ text: 'second', turnId: 't2' })
  await ending
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('t2', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, tokens: ONE, prompt: 'first', agentRuns: 0 },
    { n: 2, usd: 0.5, tokens: ONE, prompt: 'second', agentRuns: 0 },
  ])
})

test('a subagent of a task that left no record is counted in the task after it', async ($, on) => {
  const { clock, world, tasks } = host(on)
  world.usd = null
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 't1' })
  await $.turn.start({ text: 'bg', turnId: 'a1', agentId: 'A' })
  await clock.advance(MIN)
  // stopped before its first response: nothing to record
  await $.turn.complete(done('t1', MIN))
  await $.prompt.submit(typed('next'))
  await $.turn.start({ text: 'next', turnId: 't2' })
  await clock.advance(MIN)
  await $.turn.complete(done('a1', 2 * MIN, usage(5, 500, 5000, 0), 'A'))
  await $.turn.complete(done('t2', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 2, usd: null, tokens: { input: 6, output: 600, cacheRead: 6000, cacheWrite: 0 }, prompt: 'next', agentRuns: 1 },
  ])
})

test('an agent of the conversation before /clear that starts another turn begins no task in the new one: its use goes to the old task', async ($, on) => {
  const { clock, world, tasks, notices } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 't1' })
  await $.turn.start({ text: 'bg', turnId: 'a1', agentId: 'A' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.complete(done('a1', MIN, usage(1, 100, 1000, 0), 'A'))
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = 'bbbb2222-0000-4000-8000-000000000002'
  await $.turn.start({ text: 'bg more', turnId: 'a2', agentId: 'A' })
  await clock.advance(MIN)
  world.usd = 0.9
  await $.turn.complete(done('a2', MIN, usage(2, 200, 2000, 0), 'A'))
  // its tokens and its run are the old task's; the dollars stay where they fell
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, tokens: { input: 4, output: 400, cacheRead: 4000, cacheWrite: 0 }, prompt: 'start it', agentRuns: 2 },
  ])
  // the new conversation's first prompt is its first task, from zero
  await $.prompt.submit(typed('fresh'))
  await $.turn.start({ text: 'fresh', turnId: 't2' })
  await clock.advance(MIN)
  world.usd = 1.4
  await $.turn.complete(done('t2', MIN, usage(1, 100, 1000, 0)))
  expect(notices().at(-1)).toBe(
    'Session  1m 00s AI time · 1.1k tokens (in 1 · out 100 · cache read 1.0k · cache write 0) · 1 task · ≈$0.50',
  )
  expect(brief(tasks()).at(-1)).toEqual({ n: 1, usd: 0.5, tokens: ONE, prompt: 'fresh', agentRuns: 0 })
})

test('a command’s fork spawned after a reload, with a main turn still running from before, begins no task', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(MIN)
  // the mod's code is loaded anew while t1 runs
  await $.session.start(START)
  world.agentId = 'F1'
  await $.agent.spawn(forked('side job'))
  await $.turn.start({ text: 'side job', turnId: 'f1', agentId: 'F1' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('f1', MIN, usage(1, 100, 1000, 0), 'F1'))
  await $.turn.complete(done('t1', 2 * MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.n, t.prompt, t.agentRuns])).toEqual([[1, 'first', 1]])
})

test('a task first recorded while the session’s id could not be read keeps the one record', async ($, on) => {
  const { clock, world, tasks } = host(on)
  world.refused.add('session.id')
  await $.session.start(START)
  await $.prompt.submit(typed('run it'))
  await $.turn.start({ text: 'run it', turnId: 't1' })
  await clock.advance(10_000)
  world.usd = 0.1
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1000, 0)))
  world.refused.delete('session.id')
  // a background task's notification wakes the main loop: the same task, recorded again
  await $.prompt.submit(typed(NOTICE, 'task-notification'))
  await $.turn.start({ text: NOTICE, turnId: 't2' })
  await clock.advance(5_000)
  world.usd = 0.2
  await $.turn.complete(done('t2', 5_000, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.id.startsWith('@'), t.usd, t.tokens.output])).toEqual([[true, 0.2, 200]])
})

// ---- what the session's state holds of a prompt

function captured(on: On) {
  const seen = { last: undefined as unknown, largest: 0 }
  on('state.set', (_, e, next) => {
    seen.last = e.value
    seen.largest = Math.max(seen.largest, JSON.stringify(e.value).length)

    return next(e)
  })

  return seen
}

test('with excerpts off, the state holds no word of the prompt but a key that may be a ticket', async ($, on) => {
  const { clock, tasks } = host(on, { env: { HOME: '/Users/dev', USAGE_METER_PROMPT_CHARS: '0', USAGE_METER_JIRA_PROJECTS: 'abc' } })
  const seen = captured(on)
  await $.session.start(START)
  const prompt = `please look ${'x '.repeat(3000)} the bot token is xoxb-123456789012-abcdefghij, the ref is customer-4471-ssn-123456789, for abc-12`
  await $.prompt.submit(typed(prompt))
  await $.turn.start({ text: prompt, turnId: 't1' })
  await clock.advance(MIN)
  await $.turn.complete(done('t1', MIN, usage(1, 100, 1000, 0)))
  const state = JSON.stringify(seen.last)
  for (const word of ['xoxb', '123456789012', 'customer', '4471', 'ssn', 'please']) expect(state, word).not.toContain(word)
  expect(state).toContain('"bareKeys":["abc-12"]')
  expect(tasks().map(t => [t.prompt, t.jira])).toEqual([['', ['ABC-12']]])
})

test('the state stays small: a word of any length, and keys typed over one turn again and again', async ($, on) => {
  const { clock } = host(on)
  const seen = captured(on)
  await $.session.start(START)
  const long = `${'Q'.repeat(19_000)}-1`
  await $.prompt.submit(typed(long))
  await $.turn.start({ text: long, turnId: 't1' })
  for (let i = 0; i < 30; i++) {
    // a pasted list: 400 keys of its own each time
    const text = Array.from({ length: 400 }, (_, j) => `BUILD${i}X${j}-${j}`).join(' ')
    await $.prompt.submit(typed(text, 'composer', 't1'))
    await $.prompt.attachment(handed(text))
    await clock.advance(1000)
  }
  await $.turn.complete(done('t1', 30_000, usage(1, 100, 1000, 0)))
  expect(seen.largest).toBeLessThan(8_000)
})

// ---- Windows

test('on Windows the folder is under USERPROFILE, though a shell set HOME to a folder of its own', async ($, on) => {
  const { clock, files } = host(on, {
    env: { HOME: 'C:\\msys64\\home\\dev', USERPROFILE: 'C:\\Users\\dev', USERNAME: 'dev' },
    platform: 'windows',
  })
  await $.session.start(START)
  await $.prompt.submit(typed('build it'))
  await $.turn.start({ text: 'build it', turnId: 't1' })
  await clock.advance(MIN)
  await $.turn.complete(done('t1', MIN, usage(1, 100, 1000, 0)))
  const day = dayOf(NOW)
  expect(files.paths().filter(path => path.includes('msys64'))).toEqual([])
  expect(files.ending(`C:\\Users\\dev\\.claude\\statistics\\${day.slice(0, 7)}\\${day}.md`)).not.toBe('')
  expect(files.ending('C:\\Users\\dev\\.claude\\statistics\\README.md')).not.toBe('')
})

// ---- the files

const task = (id: string, change: Partial<TaskRecord> = {}): TaskRecord => ({
  v: 1,
  kind: 'task',
  id: `${id}@${NOW}`,
  session: id,
  n: 1,
  start: NOW,
  end: NOW + 60_000,
  user: '',
  platform: 'linux',
  project: '~/work/app',
  branch: 'main',
  mode: 'interactive',
  surfaces: ['terminal'],
  entry: 'cli',
  originKind: 'composer',
  origin: 'interactive',
  job: '',
  isScheduled: false,
  jira: [],
  jiraFrom: '',
  byModel: { 'claude-fable-5-2': { input: 10, output: 100, cacheRead: 2_000, cacheWrite: 90 } },
  aiMs: 60_000,
  tokens: { input: 10, output: 100, cacheRead: 2_000, cacheWrite: 90 },
  agentRuns: 0,
  usd: 1,
  prompt: 'do the thing',
  ...change,
})

// a promise a test opens by hand
function latch() {
  const held: { open: () => void } = { open: () => undefined }
  const promise = new Promise<void>(resolve => {
    held.open = resolve
  })

  return { promise, resolve: () => held.open() }
}

type Gate = {
  before?: (who: string, op: string, path: string) => Promise<void> | void
  failWrite?: (who: string, path: string) => string | undefined
}

// One disk that several sessions write, each through an engine of its own, with a gate
// before every call so that a test can order them.
function shared(seed: Record<string, string> = {}) {
  const held = new Map<string, { text: string; version: number; mtimeMs: number }>()
  const reads: string[] = []
  let minted = 0
  let now = NOW
  const put = (path: string, text: string) => void held.set(path, { text, version: ++minted, mtimeMs: NOW + minted })
  for (const [path, text] of Object.entries(seed)) put(path, text)
  const gate: Gate = {}
  const missing = (call: string, path: string) => new Error(`${call} ${path} failed: ENOENT`)
  const make = (who: string): EngineInterface =>
    ({
      clock: { now: async () => ++now, sleep: async () => undefined },
      fs: {
        stat: async (path: string) => {
          await gate.before?.(who, 'stat', path)
          const file = held.get(path)
          if (file === undefined) throw missing('fs.stat', path)

          return { kind: 'file', size: bytesOf(file.text), mtimeMs: file.mtimeMs, isLink: false, version: file.version }
        },
        read: async (path: string) => {
          await gate.before?.(who, 'read', path)
          const file = held.get(path)
          if (file === undefined) throw missing('fs.read', path)
          reads.push(`${who} ${path.slice(ROOT.length + 1)}`)

          return file.text
        },
        list: async (path: string) => {
          await gate.before?.(who, 'list', path)
          const entries = [...held]
            .filter(([name]) => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes('/'))
            .map(([name, file]) => ({
              name: name.slice(path.length + 1),
              kind: 'file',
              size: bytesOf(file.text),
              mtimeMs: file.mtimeMs,
              isLink: false,
            }))
          if (entries.length === 0) throw missing('fs.list', path)

          return entries
        },
        write: async (path: string, text: string, options?: { ifVersion: number }) => {
          await gate.before?.(who, 'write', path)
          const why = gate.failWrite?.(who, path)
          if (why !== undefined) throw new Error(`fs.write ${path} failed: ${why}`)
          const standing = held.get(path)?.version ?? 0
          if (options !== undefined && standing !== options.ifVersion) return { isSet: false, version: standing }
          put(path, text)

          return options === undefined ? undefined : { isSet: true, version: minted }
        },
      },
    }) as unknown as EngineInterface
  const text = (path: string) => held.get(path)?.text ?? ''

  return { make, gate, put, text, reads }
}

const place = { root: ROOT, sep: '/' as const }
const day = dayOf(NOW)
const month = day.slice(0, 7)
const partPath = (n: number) => `${ROOT}/${month}/${n > 1 ? `${day}.${n}.md` : `${day}.md`}`
const KEPT = '## Text that was in this file before'
// a day of the same month that is not this one
const OTHER = NOW + (new Date(NOW).getDate() > 15 ? -2 : 2) * 86_400_000
const later = (id: string, at: number) => task(id, { id: `${id}@${at}`, start: at, end: at + 1 })
// the day's tasks as the month holds them, over the day's files
const inMonth = (disk: ReturnType<typeof shared>) =>
  blockOf(disk.text(monthFile()), isDay)
    .rows.filter(d => d.day === day)
    .reduce((n, d) => n + d.total.tasks, 0)

test('a file saved with CRLF line ends, or with a byte order mark, is read as the mod drew it', async () => {
  const tasks = [task('s1')]
  const drawn = drawDay(dayRecord(day, NOW, 1, tasks), tasks, [], '')
  for (const saved of [drawn.replace(/\n/g, '\r\n'), `\uFEFF${drawn}`, `\uFEFF${drawn.replace(/\n/g, '\r\n')}`]) {
    const disk = shared({ [dayFile()]: saved })
    await record(disk.make('A'), place, later('s2', NOW + 1))
    const text = disk.text(dayFile())
    expect(text).not.toContain(KEPT)
    expect(text).not.toContain('\r')
    expect(text.startsWith('# Claude Code usage · ')).toBe(true)
    expect(blockOf(text, isTask).rows.map(r => r.session)).toEqual(['s1', 's2'])
  }
})

test('a line of the mod’s that a person rewrote in their own words is kept as theirs, with no line added', async () => {
  const tasks = [task('s1')]
  const drawn = drawDay(dayRecord(day, NOW, 1, tasks), tasks, [], '')
  const disk = shared({ [dayFile()]: drawn.replace('## Day total', 'The total, as I see it') })
  await record(disk.make('A'), place, later('s2', NOW + 1))
  const text = disk.text(dayFile())
  expect(text.endsWith(`-->\n\n${KEPT}\n\nThe total, as I see it\n`)).toBe(true)
  expect(text).toContain('\n## Day total\n')
})

// a first file of the day just over the size at which it takes no new task, tuned with
// tasks whose prompts pad it
function fullPart(extra: readonly TaskRecord[]): string {
  const tasks: TaskRecord[] = [...extra]
  const bytes = (all: readonly TaskRecord[]) => bytesOf(drawDay(dayRecord(day, NOW, 1, all), all, [], ''))
  const padded = (i: number) => task(`p${String(i).padStart(7, '0')}`, { id: `p${i}@${NOW + i}`, start: NOW + i, prompt: 'x'.repeat(400) })
  let i = 0
  for (;;) {
    tasks.push(padded(i))
    i++
    if (i % 100 === 0 && bytes(tasks) > 3_150_000) break
  }
  while (bytes(tasks) < 3_297_000) {
    tasks.push(padded(i))
    i++
  }
  // the last task's prompt shows twice: in its table cell and in its block line
  const last = tasks[tasks.length - 1] as TaskRecord
  const need = 3_300_002 - bytes(tasks)
  tasks[tasks.length - 1] = { ...last, prompt: last.prompt + 'y'.repeat(Math.floor(need / 2)), job: need % 2 === 1 ? 'j' : '' }

  return drawDay(dayRecord(day, NOW, 1, tasks), tasks, [], '')
}

test('a full first file that a shorter record shrinks takes in no task that has its record in the second', async () => {
  const x = task('xxxxxxxx', { id: `X@${NOW - 5}`, start: NOW - 5, prompt: 'z'.repeat(300) })
  const part1 = fullPart([x])
  const y = task('yyyyyyyy', { id: `Y@${NOW + 999_999}`, start: NOW + 999_999 })
  const disk = shared({ [partPath(1)]: part1, [partPath(2)]: drawDay(dayRecord(day, NOW, 1, [y], 2), [y], [], '') })
  expect(bytesOf(part1)).toBeGreaterThan(3_300_000)
  const named = (n: number) =>
    blockOf(disk.text(partPath(n)), isTask)
      .rows.filter(r => !r.id.startsWith('p'))
      .map(r => [r.id, r.agentRuns])

  // X's next record is shorter: the file drops under the size again
  await record(disk.make('A'), place, { ...x, end: x.end + 1, prompt: 'short' })
  expect(bytesOf(disk.text(partPath(1)))).toBeLessThan(3_300_000)
  expect(blockOf(disk.text(partPath(1)), isTask).header.isFull).toBe(true)

  await record(disk.make('A'), place, { ...y, end: y.end + 1 })
  await amend(disk.make('A'), place, { id: y.id, start: y.start }, t => ({ ...t, agentRuns: t.agentRuns + 1 }))
  // and a task that is new goes to the second file too
  await record(disk.make('A'), place, later('zzzzzzzz', NOW + 1_999_999))

  expect(named(1)).toEqual([[x.id, 0]])
  expect(named(2)).toEqual([
    [y.id, 1],
    [`zzzzzzzz@${NOW + 1_999_999}`, 0],
  ])
  const all = [1, 2].flatMap(n => blockOf(disk.text(partPath(n)), isTask).rows.map(r => r.id))
  expect(new Set(all).size).toBe(all.length)
  expect(inMonth(disk)).toBe(all.length)
})

test('the month takes in a day file that another session drew again while its own drawing was on the way', async () => {
  const disk = shared()
  await record(disk.make('A'), place, task('s0'))
  const reached = latch()
  const goOn = latch()
  let isFirst = true
  // A has written the day's file and is about to begin its month write
  disk.gate.before = async (who, op, path) => {
    if (who === 'A' && op === 'stat' && path === monthFile() && isFirst) {
      isFirst = false
      reached.resolve()
      await goOn.promise
    }
  }
  // B draws the day's file again meanwhile, and its own month write fails
  disk.gate.failWrite = (who, path) => (who === 'B' && path === monthFile() ? 'EIO' : undefined)
  const a = record(disk.make('A'), place, later('s1', NOW + 1))
  await reached.promise
  const why = await record(disk.make('B'), place, later('s2', NOW + 2)).then(
    () => '',
    err => String(err),
  )
  goOn.resolve()
  await a
  expect(why).toContain('EIO')
  expect(blockOf(disk.text(dayFile()), isTask).rows).toHaveLength(3)
  expect(inMonth(disk)).toBe(3)
})

test('a day file drawn after a month write had listed the folder is taken in at the next month write', async () => {
  const disk = shared()
  await record(disk.make('C'), place, task('s0'))
  const reached = latch()
  const landed = latch()
  let isFirst = true
  // C, recording a task of another day, has listed the folder and is about to write the month
  disk.gate.before = async (who, op, path) => {
    if (who === 'C' && op === 'write' && path === monthFile() && isFirst) {
      isFirst = false
      reached.resolve()
      await landed.promise
    }
  }
  disk.gate.failWrite = (who, path) => (who === 'B' && path === monthFile() ? 'EIO' : undefined)
  const c = record(disk.make('C'), place, later('s1', OTHER))
  await reached.promise
  // B's day write lands after that listing, and its own month write fails
  await record(disk.make('B'), place, later('s2', NOW + 2)).catch(() => undefined)
  landed.resolve()
  await c
  disk.gate.before = undefined
  disk.gate.failWrite = undefined
  expect(inMonth(disk)).toBe(1)

  // the next record of any day catches the month up
  await record(disk.make('D'), place, later('s3', OTHER + 5))
  expect(blockOf(disk.text(dayFile()), isTask).rows).toHaveLength(2)
  expect(inMonth(disk)).toBe(2)
})

test('a record reads the day’s own file once, and no other day’s once the month has taken it in', async () => {
  const disk = shared()
  await record(disk.make('A'), place, later('s0', OTHER))
  await record(disk.make('A'), place, task('s1'))
  // the month has not taken in the other day's file as it stands since: read once more
  await record(disk.make('A'), place, later('s2', NOW + 1))
  disk.reads.length = 0
  await record(disk.make('A'), place, later('s3', NOW + 2))
  await record(disk.make('A'), place, later('s4', NOW + 3))
  const name = (path: string) => path.slice(ROOT.length + 1)
  expect(disk.reads).toEqual([
    `A ${name(dayFile())}`,
    `A ${name(monthFile())}`,
    `A ${name(dayFile())}`,
    `A ${name(monthFile())}`,
  ])
})

test('one day file that cannot be read does not keep the month from the others', async () => {
  const disk = shared()
  await record(disk.make('A'), place, later('s0', OTHER))
  await record(disk.make('A'), place, later('s1', OTHER + 86_400_000))
  disk.put(monthFile(), '')
  const broken = dayOf(OTHER)
  disk.gate.before = (who, op, path) => {
    if (who === 'B' && op === 'read' && path.endsWith(`${broken}.md`)) throw new Error(`fs.read ${path} failed: EIO`)
  }
  await record(disk.make('B'), place, task('s2'))
  const days = () => blockOf(disk.text(monthFile()), isDay).rows.map(d => d.day).sort()
  expect(days()).toEqual([day, dayOf(OTHER + 86_400_000)].sort())
  // and it is taken in once it can be read
  disk.gate.before = undefined
  await record(disk.make('B'), place, later('s3', NOW + 1))
  expect(days()).toEqual([day, broken, dayOf(OTHER + 86_400_000)].sort())
})

test('a month drawn again from what was read is the same text', () => {
  const tasks = [task('s1', { prompt: 'a\\b `c` *d* [e](f) |g| <h>' })]
  const drawn = drawMonth(month, NOW, [dayRecord(day, NOW, 1, tasks)], [], '', NOW + 7)
  const read = blockOf(drawn, isDay)
  expect(read.header).toEqual({ at: NOW, rev: 0, lines: read.head.filter(line => line.trim() !== '').length, isFull: false, seen: NOW + 7 })
  expect(drawMonth(month, read.header.at, read.rows, read.kept, read.tail, read.header.seen)).toBe(drawn)
})

// ---- second review

const OTHER_SESSION = 'cccc3333-0000-4000-8000-000000000003'
const THIRD_SESSION = 'dddd4444-0000-4000-8000-000000000004'

test('a prompt handed over after a marker in brackets is folded; a notice that starts with a bracket and quotes the same words is not', async ($, on) => {
  const { clock, world, tasks } = host(on, { env: { HOME: '/Users/dev', USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  await $.session.start(START)
  await $.prompt.submit(typed('first, for ABC-1'))
  await $.turn.start({ text: 'first, for ABC-1', turnId: 'mk-t1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('and ABC-2 as well', 'composer', 'mk-t1'))
  await $.prompt.attachment({
    type: 'queued_command',
    text: '[SYSTEM NOTIFICATION - NOT USER INPUT] A command printed: The user sent a new message while you were working:\nand ABC-2 as well',
    origin: { kind: 'engine' },
  })
  world.usd = 0.5
  await $.turn.complete(done('mk-t1', MIN, usage(1, 100, 1000, 0)))
  // not handed over: its own turn begins its task
  await $.turn.start({ text: 'and ABC-2 as well', turnId: 'mk-t2' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('and ABC-3 too', 'composer', 'mk-t2'))
  await $.prompt.attachment({
    type: 'queued_command',
    text: '[<marker>one</marker>] The user sent a new message while you were working:\nand ABC-3 too\nThis is how messages sent mid-turn are shown.',
    origin: { kind: 'engine' },
  })
  world.usd = 1
  await $.turn.complete(done('mk-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.jira])).toEqual([
    ['first, for ABC-1', ['ABC-1']],
    ['and ABC-2 as well', ['ABC-2', 'ABC-3']],
  ])
})

test('an old agent’s turn two conversations later is still added to the task its own conversation ended with', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 'lo-t1' })
  await $.turn.start({ text: 'bg', turnId: 'lo-a1', agentId: 'LO' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('lo-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.complete(done('lo-a1', MIN, usage(1, 100, 1000, 0), 'LO'))
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = OTHER_SESSION
  // a conversation with no task of its own
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = THIRD_SESSION
  await $.prompt.submit(typed('fresh'))
  await $.turn.start({ text: 'fresh', turnId: 'lo-t2' })
  await $.turn.start({ text: 'bg more', turnId: 'lo-a2', agentId: 'LO' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('lo-a2', MIN, usage(2, 200, 2000, 0), 'LO'))
  await $.turn.complete(done('lo-t2', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, tokens: { input: 4, output: 400, cacheRead: 4000, cacheWrite: 0 }, prompt: 'start it', agentRuns: 2 },
    { n: 1, usd: 0.5, tokens: ONE, prompt: 'fresh', agentRuns: 0 },
  ])
})

test('a task that spent nothing yet is recorded at /clear when a subagent of it is still at work, and takes what the subagent used', async ($, on) => {
  const { clock, world, tasks } = host(on)
  world.usd = null
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 'ow-t1' })
  await $.turn.start({ text: 'bg', turnId: 'ow-a1', agentId: 'OW' })
  await clock.advance(5_000)
  // stopped with nothing reported, where no cost is kept: no record yet
  await $.turn.complete(done('ow-t1', 5_000))
  expect(tasks()).toEqual([])
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = OTHER_SESSION
  await clock.advance(MIN)
  await $.turn.complete(done('ow-a1', MIN + 5_000, usage(5, 500, 5000, 0), 'OW'))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: null, tokens: { input: 5, output: 500, cacheRead: 5000, cacheWrite: 0 }, prompt: 'start it', agentRuns: 1 },
  ])
})

test('with excerpts off, the mask is asked only about a prompt that holds a key-shaped word, and only to drop what it hides', async ($, on) => {
  const { clock, world, tasks } = host(on, {
    env: { HOME: '/Users/dev', USAGE_METER_PROMPT_CHARS: '0', USAGE_METER_JIRA_PROJECTS: 'ABC,KEY' },
  })
  const seen = captured(on)
  await $.session.start(START)
  await $.prompt.submit(typed('plain words only'))
  await $.turn.start({ text: 'plain words only', turnId: 'x0-t1' })
  await clock.advance(MIN)
  await $.turn.complete(done('x0-t1', MIN, usage(1, 100, 1000, 0)))
  expect(world.redacted).toEqual([])

  const prompt = 'fix ABC-12 with secret-KEY-1234'
  await $.prompt.submit(typed(prompt))
  await $.turn.start({ text: prompt, turnId: 'x0-t2' })
  await clock.advance(MIN)
  await $.turn.complete(done('x0-t2', MIN, usage(1, 100, 1000, 0)))
  expect(world.redacted).toEqual([prompt])
  expect(JSON.stringify(seen.last)).not.toContain('KEY-1234')
  expect(tasks().map(t => [t.prompt, t.jira])).toEqual([
    ['', []],
    ['', ['ABC-12']],
  ])
})

test('an excerpt is not cut in the middle of an emoji', () => {
  expect(excerptOf(`${'a'.repeat(79)}🚀 and the rest`, 80)).toBe(`${'a'.repeat(79)}…`)
  expect(excerptOf(`${'a'.repeat(78)}🚀 and the rest`, 80)).toBe(`${'a'.repeat(78)}🚀…`)
  expect(excerptOf(`${'a'.repeat(78)}🚀`, 80)).toBe(`${'a'.repeat(78)}🚀`)
})

test('with no home folder known and no USAGE_METER_DIR nothing is written, and the debug log says why, once', async ($, on) => {
  const { clock, world, files } = host(on, { env: { USERNAME: 'dev' }, platform: 'windows' })
  await $.session.start(START)
  for (const id of ['nh-t1', 'nh-t2']) {
    await $.prompt.submit(typed('build it'))
    await $.turn.start({ text: 'build it', turnId: id })
    await clock.advance(MIN)
    await $.turn.complete(done(id, MIN, usage(1, 100, 1000, 0)))
  }
  expect(files.paths()).toEqual([])
  expect(world.debug.filter(line => line.includes('USAGE_METER_DIR'))).toHaveLength(1)
})

// ---- a real /clear: the engine starts the session's state over (seen in a real session,
// where a background agent of the old conversation worked on and reported to the new one)

// Ends the conversation as the engine does: the hooks hear it, then the state is empty.
async function cleared($: Engine, held: { value: unknown }, world: { session: string }, next: string) {
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  held.value = undefined
  world.session = next
}

test('a real /clear empties the state: a background agent still at work is counted in the task that started it, not in the new conversation', async ($, on) => {
  const { clock, world, tasks, notices } = host(on)
  const held = standing(on, undefined)
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 'rc-t1' })
  await $.turn.start({ text: 'bg', turnId: 'rc-a1', agentId: 'RC' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('rc-t1', MIN, usage(1, 100, 1000, 0)))
  await cleared($, held, world, OTHER_SESSION)
  await $.prompt.submit(typed('fresh'))
  await $.turn.start({ text: 'fresh', turnId: 'rc-t2' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('rc-t2', MIN, usage(1, 100, 1000, 0)))
  // the old agent ends in the new conversation, and its report wakes the main loop there
  await clock.advance(MIN)
  await $.turn.complete(done('rc-a1', 3 * MIN, usage(4, 400, 4000, 0), 'RC'))
  const report = '<agent-message from="RC"> [Subagent hand-back] done'
  await $.prompt.submit({ text: report, wait: false, isMeta: true, origin: { kind: 'peer' } })
  await $.turn.start({ text: report, turnId: 'rc-t3' })
  await clock.advance(MIN)
  world.usd = 1.5
  await $.turn.complete(done('rc-t3', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, tokens: { input: 5, output: 500, cacheRead: 5000, cacheWrite: 0 }, prompt: 'start it', agentRuns: 1 },
    { n: 1, usd: 1, tokens: { input: 2, output: 200, cacheRead: 2000, cacheWrite: 0 }, prompt: 'fresh', agentRuns: 0 },
  ])
  // the new conversation's session row counts its own two turns alone
  expect(notices().at(-1)).toBe(
    'Session  2m 00s AI time · 2.2k tokens (in 2 · out 200 · cache read 2.0k · cache write 0) · 1 task · ≈$1.00',
  )
})

test('a real /clear: an old agent that starts another turn later begins no task, and that turn is the old task’s too', async ($, on) => {
  const { clock, world, tasks } = host(on)
  const held = standing(on, undefined)
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 'rd-t1' })
  await $.turn.start({ text: 'bg', turnId: 'rd-a1', agentId: 'RD' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('rd-a1', MIN, usage(1, 100, 1000, 0), 'RD'))
  await $.turn.complete(done('rd-t1', MIN, usage(1, 100, 1000, 0)))
  await cleared($, held, world, OTHER_SESSION)
  // before the new conversation has a task: no task begins with it
  await $.turn.start({ text: 'bg more', turnId: 'rd-a2', agentId: 'RD' })
  await clock.advance(MIN)
  await $.turn.complete(done('rd-a2', MIN, usage(2, 200, 2000, 0), 'RD'))
  // and with nothing between this /clear and the next, it is still known two conversations on
  await cleared($, held, world, THIRD_SESSION)
  await cleared($, held, world, 'eeee5555-0000-4000-8000-000000000005')
  await $.prompt.submit(typed('fresh'))
  await $.turn.start({ text: 'fresh', turnId: 'rd-t2' })
  await $.turn.start({ text: 'bg again', turnId: 'rd-a3', agentId: 'RD' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('rd-a3', MIN, usage(3, 300, 3000, 0), 'RD'))
  await $.turn.complete(done('rd-t2', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, tokens: { input: 7, output: 700, cacheRead: 7000, cacheWrite: 0 }, prompt: 'start it', agentRuns: 3 },
    { n: 1, usd: 0.5, tokens: ONE, prompt: 'fresh', agentRuns: 0 },
  ])
})

test('a real /clear in a session with nobody at the prompt: it is still known as one', async ($, on) => {
  const { clock, world, tasks, notices } = host(on)
  const held = standing(on, undefined)
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('first', 'sdk'))
  await $.turn.start({ text: 'first', turnId: 're-t1' })
  await clock.advance(MIN)
  await $.turn.complete(done('re-t1', MIN, usage(1, 100, 1000, 0)))
  await cleared($, held, world, OTHER_SESSION)
  await $.prompt.submit(typed('second', 'sdk'))
  await $.turn.start({ text: 'second', turnId: 're-t2' })
  await clock.advance(MIN)
  await $.turn.complete(done('re-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.origin, t.mode])).toEqual([
    ['first', tasks()[0]?.origin, 'headless'],
    ['second', tasks()[0]?.origin, 'headless'],
  ])
  expect(notices()).toEqual([])
})
