import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { promptKeys } from '../hooks/jira'
import { bytesOf } from '../hooks/ledger'
import { homeOf } from '../hooks/paths'
import { HOME, MIN, START, done, forked, handed, host, typed, usage } from './kit'

// Lines of the 0.3.0 fixes that no other test holds: each test here fails when one of
// them is changed. The hooks keep what was typed over a turn and what the engine sent by
// itself in module memory, which the tests of one file share: every test uses turn ids
// and texts of its own.

const ONE = { input: 1, output: 100, cacheRead: 1000, cacheWrite: 0 }
const TWO = { input: 2, output: 200, cacheRead: 2000, cacheWrite: 0 }
const JIRA = { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC' } }

// a promise a test opens by hand
function latch() {
  const held: { open: () => void } = { open: () => undefined }
  const promise = new Promise<void>(resolve => {
    held.open = resolve
  })

  return { promise, open: () => held.open() }
}

// Holds back one write of the session's state once armed: the second from then on (the
// first is the ending turn's own count, the second the note its record's draft makes),
// until let go. A write held back meets a newer value when it lands, and is made again.
function draftGate(on: On) {
  const gate = { isArmed: false, writes: 0, reached: latch(), go: latch() }
  on('state.set', async (_, e, next) => {
    if (gate.isArmed && ++gate.writes === 2) {
      gate.isArmed = false
      gate.reached.open()
      await gate.go.promise
    }

    return next(e)
  })

  return gate
}

// The longest list kept under `key` anywhere in a value.
function longest(value: unknown, key: string): number {
  if (Array.isArray(value)) return Math.max(0, ...value.map(v => longest(v, key)))
  if (typeof value !== 'object' || value === null) return 0
  let most = 0
  for (const [k, v] of Object.entries(value)) {
    if (k === key && Array.isArray(v)) most = Math.max(most, v.length)
    most = Math.max(most, longest(v, key))
  }

  return most
}

// ---- N1: what a handed-over attachment folds

test('an attachment without the engine’s lead-in folds nothing, though it starts with the typed prompt', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('build the app'))
  await $.turn.start({ text: 'build the app', turnId: 'a-t1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('deploy', 'composer', 'a-t1'))
  // a notice of the engine's own whose words happen to begin as the prompt does
  await $.prompt.attachment({ type: 'queued_command', text: 'deploy finished with exit 0', origin: { kind: 'engine' } })
  world.usd = 0.5
  await $.turn.complete(done('a-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: 'deploy', turnId: 'a-t2' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('a-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.tokens])).toEqual([
    ['build the app', ONE],
    ['deploy', ONE],
  ])
})

test('a prompt handed over in the engine’s words folds only the prompt it starts with, not one it merely contains', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('check the logs'))
  await $.turn.start({ text: 'check the logs', turnId: 'b-t1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('yes', 'composer', 'b-t1'))
  // what is handed over is another message, which holds the typed prompt's word
  await $.prompt.attachment(handed('I said yes to the other one'))
  world.usd = 0.5
  await $.turn.complete(done('b-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: 'yes', turnId: 'b-t2' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('b-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.tokens])).toEqual([
    ['check the logs', ONE],
    ['yes', ONE],
  ])
})

test('a prompt handed to a subagent’s turn is not folded into the main loop’s task', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('start the review'))
  await $.turn.start({ text: 'start the review', turnId: 'c-t1' })
  await $.turn.start({ text: 'review part one', turnId: 'c-a1', agentId: 'C-A' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('then summarise', 'composer', 'c-t1'))
  await $.prompt.attachment(handed('then summarise', 'C-A'))
  await $.turn.complete(done('c-a1', MIN, usage(1, 100, 1000, 0), 'C-A'))
  world.usd = 0.5
  await $.turn.complete(done('c-t1', MIN, usage(1, 100, 1000, 0)))
  // the main loop never had it: it gets a turn of its own
  await $.turn.start({ text: 'then summarise', turnId: 'c-t2' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('c-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.tokens])).toEqual([
    ['start the review', TWO],
    ['then summarise', ONE],
  ])
})

// ---- N2: a prompt that waits for a turn of its own

test('a turn nobody typed begins no task for a prompt that waits for a turn of its own', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first of d'))
  await $.turn.start({ text: 'first of d', turnId: 'd-t1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('second of d', 'composer', 'd-t1'))
  world.usd = 0.5
  await $.turn.complete(done('d-t1', MIN, usage(1, 100, 1000, 0)))
  // the engine runs a turn of its own before the prompt's
  await $.turn.start({ text: '', turnId: 'd-t2' })
  await clock.advance(MIN)
  world.usd = 0.75
  await $.turn.complete(done('d-t2', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: 'second of d', turnId: 'd-t3' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('d-t3', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.tokens, t.usd])).toEqual([
    ['first of d', TWO, 0.75],
    ['second of d', ONE, 0.25],
  ])
})

test('a prompt that waits keeps its task through two notices, each with a turn of its own', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first of e'))
  await $.turn.start({ text: 'first of e', turnId: 'e-t1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('second of e', 'composer', 'e-t1'))
  world.usd = 0.5
  await $.turn.complete(done('e-t1', MIN, usage(1, 100, 1000, 0)))
  const notice = (n: number) => `<task-notification>job e${n} done</task-notification>`
  await $.prompt.submit(typed(notice(1), 'task-notification'))
  await $.turn.start({ text: notice(1), turnId: 'e-t2' })
  await clock.advance(MIN)
  world.usd = 0.75
  await $.turn.complete(done('e-t2', MIN, usage(1, 100, 1000, 0)))
  // a second notice arrives while the prompt still waits
  await $.prompt.submit(typed(notice(2), 'task-notification'))
  await $.turn.start({ text: 'second of e', turnId: 'e-t3' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('e-t3', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.tokens])).toEqual([
    ['first of e', TWO],
    ['second of e', ONE],
  ])
})

test('a prompt worded as an earlier notice was still begins its own task once that notice has had its turn', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first of f'))
  await $.turn.start({ text: 'first of f', turnId: 'f-t1' })
  await clock.advance(MIN)
  world.usd = 0.25
  await $.turn.complete(done('f-t1', MIN, usage(1, 100, 1000, 0)))
  // the engine follows up by itself, and its turn answers that
  await $.prompt.submit(typed('carry on f', 'task-notification'))
  await $.turn.start({ text: 'carry on f', turnId: 'f-t2' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('f-t2', MIN, usage(1, 100, 1000, 0)))
  // later the person types the same words over a turn, which ends before it is handed over
  await $.prompt.submit(typed('next of f'))
  await $.turn.start({ text: 'next of f', turnId: 'f-t3' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('carry on f', 'composer', 'f-t3'))
  world.usd = 0.75
  await $.turn.complete(done('f-t3', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: 'carry on f', turnId: 'f-t4' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('f-t4', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.tokens])).toEqual([
    ['first of f', TWO],
    ['next of f', ONE],
    ['carry on f', ONE],
  ])
})

test('a prompt typed over an earlier turn and handed in words the mod does not know is not taken for a later one', async ($, on) => {
  const { clock, world, tasks } = host(on, JIRA)
  await $.session.start(START)
  await $.prompt.submit(typed('first of g'))
  await $.turn.start({ text: 'first of g', turnId: 'g-t1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('yes g', 'composer', 'g-t1'))
  await $.prompt.attachment({ type: 'queued_command', text: 'A message came in: yes g', origin: { kind: 'engine' } })
  world.usd = 0.5
  await $.turn.complete(done('g-t1', MIN, usage(1, 100, 1000, 0)))
  await $.prompt.submit(typed('next of g'))
  await $.turn.start({ text: 'next of g', turnId: 'g-t2' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('yes g, and ABC-3 too', 'composer', 'g-t2'))
  await $.prompt.attachment(handed('yes g, and ABC-3 too'))
  world.usd = 1
  await $.turn.complete(done('g-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.jira])).toEqual([
    ['first of g', []],
    ['next of g', ['ABC-3']],
  ])
})

// ---- N3: dollars

test('a task that opens while a subagent’s late record is drafted starts its dollars where that record ends', async ($, on) => {
  const { clock, world, tasks } = host(on)
  const gate = draftGate(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first of h'))
  await $.turn.start({ text: 'first of h', turnId: 'h-t1' })
  await $.turn.start({ text: 'bg h', turnId: 'h-a1', agentId: 'H-A' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('h-t1', MIN, usage(1, 100, 1000, 0)))
  await clock.advance(MIN)
  world.usd = 0.8
  // the subagent ends with the main loop idle: its task is recorded again, at $0.80
  gate.isArmed = true
  const ending = $.turn.complete(done('h-a1', 2 * MIN, usage(1, 100, 1000, 0), 'H-A'))
  await gate.reached.promise
  await $.prompt.submit(typed('next of h'))
  await $.turn.start({ text: 'next of h', turnId: 'h-t2' })
  gate.go.open()
  await ending
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('h-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.usd])).toEqual([
    ['first of h', 0.8],
    ['next of h', 0.2],
  ])
})

test('a task that opens while the one before is drafted keeps its own surfaces', async ($, on) => {
  const { clock, world, tasks } = host(on)
  const gate = draftGate(on)
  world.surfaces = ['desktop']
  await $.session.start(START)
  await $.prompt.submit(typed('first of i'))
  await $.turn.start({ text: 'first of i', turnId: 'i-t1' })
  await clock.advance(MIN)
  world.usd = 0.5
  gate.isArmed = true
  const ending = $.turn.complete(done('i-t1', MIN, usage(1, 100, 1000, 0)))
  await gate.reached.promise
  // the app has gone by the time the next prompt is typed at the terminal
  world.surfaces = ['terminal']
  await $.prompt.submit(typed('next of i'))
  await $.turn.start({ text: 'next of i', turnId: 'i-t2' })
  gate.go.open()
  await ending
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('i-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.surfaces])).toEqual([
    ['first of i', ['desktop']],
    ['next of i', ['terminal']],
  ])
})

// ---- N4, N5: subagents

test('a subagent of a recorded task is still added to that task when a task after it leaves no record', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first of j'))
  await $.turn.start({ text: 'first of j', turnId: 'j-t1' })
  await $.turn.start({ text: 'bg j', turnId: 'j-a1', agentId: 'J-A' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('j-t1', MIN, usage(1, 100, 1000, 0)))
  // a prompt stopped before its first response: no tokens, no cost, no record
  await $.prompt.submit(typed('second of j'))
  await $.turn.start({ text: 'second of j', turnId: 'j-t2' })
  await clock.advance(1000)
  await $.turn.complete(done('j-t2', 1000))
  await $.prompt.submit(typed('third of j'))
  await $.turn.start({ text: 'third of j', turnId: 'j-t3' })
  await clock.advance(MIN)
  await $.turn.complete(done('j-a1', 3 * MIN, usage(5, 500, 5000, 0), 'J-A'))
  world.usd = 1
  await $.turn.complete(done('j-t3', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.tokens, t.agentRuns])).toEqual([
    ['first of j', { input: 6, output: 600, cacheRead: 6000, cacheWrite: 0 }, 1],
    ['third of j', ONE, 0],
  ])
})

test('a subagent that works on in a second turn of its own is counted in its task both times', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first of k'))
  await $.turn.start({ text: 'first of k', turnId: 'k-t1' })
  await $.turn.start({ text: 'bg k', turnId: 'k-a1', agentId: 'K-A' })
  await clock.advance(MIN)
  await $.turn.complete(done('k-a1', MIN, usage(1, 100, 1000, 0), 'K-A'))
  // the same agent is sent another message and works again
  await $.turn.start({ text: 'bg k again', turnId: 'k-a2', agentId: 'K-A' })
  await clock.advance(MIN)
  await $.turn.complete(done('k-a2', MIN, usage(1, 100, 1000, 0), 'K-A'))
  world.usd = 0.5
  await $.turn.complete(done('k-t1', 2 * MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.prompt, t.tokens, t.agentRuns])).toEqual([
    ['first of k', { input: 3, output: 300, cacheRead: 3000, cacheWrite: 0 }, 2],
  ])
})

test('after /clear, an old agent’s turn heard while a command’s fork is being spawned begins no task: the fork’s own turn does', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first of l'))
  await $.turn.start({ text: 'first of l', turnId: 'l-t1' })
  await $.turn.start({ text: 'bg l', turnId: 'l-a1', agentId: 'L-A' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('l-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.complete(done('l-a1', MIN, usage(1, 100, 1000, 0), 'L-A'))
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = 'cccc3333-0000-4000-8000-000000000003'
  // /subtask at idle; before its spawn is answered, the old agent starts another turn
  world.agentId = 'L-F'
  world.spawning = async () => {
    await $.turn.start({ text: 'bg l more', turnId: 'l-a2', agentId: 'L-A' })
  }
  await $.agent.spawn(forked('side job of l'))
  world.spawning = undefined
  await $.turn.start({ text: 'side job of l', turnId: 'l-f1', agentId: 'L-F' })
  await clock.advance(MIN)
  world.usd = 0.9
  await $.turn.complete(done('l-a2', MIN, usage(4, 400, 4000, 0), 'L-A'))
  world.usd = 1.2
  await $.turn.complete(done('l-f1', MIN, usage(1, 100, 1000, 0), 'L-F'))
  const fresh = tasks().filter(t => t.session === world.session)
  expect(fresh.map(t => [t.prompt, t.tokens, t.agentRuns])).toEqual([['side job of l', ONE, 1]])
})

// ---- N9: what of a prompt may be a key

test('a key-shaped word the mask hid is no key, and is not kept in the session’s state', async ($, on) => {
  // a project named in the environment whose key a credential's shape matches too
  const { clock, tasks } = host(on, { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC,SECRET' } })
  const written: string[] = []
  on('state.set', (_, e, next) => {
    written.push(JSON.stringify(e.value))

    return next(e)
  })
  await $.session.start(START)
  const text = 'log in with secret-7781234 and fix ABC-12'
  await $.prompt.submit(typed(text))
  await $.turn.start({ text, turnId: 'm-t1' })
  await clock.advance(MIN)
  await $.turn.complete(done('m-t1', MIN, usage(1, 100, 1000, 0)))
  expect(written.join('\n')).not.toContain('secret-7781234')
  expect(tasks().map(t => t.jira)).toEqual([['ABC-12']])
})

test('a key past the masked head of a long prompt is still read', async ($, on) => {
  const { clock, tasks } = host(on, JIRA)
  await $.session.start(START)
  const text = `${'word '.repeat(1_800)} and then fix ABC-12`
  expect(text.indexOf('ABC-12')).toBeGreaterThan(8_000)
  await $.prompt.submit(typed(text))
  await $.turn.start({ text, turnId: 'n-t1' })
  await clock.advance(MIN)
  await $.turn.complete(done('n-t1', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => t.jira)).toEqual([['ABC-12']])
})

test('prompts handed to one turn keep 48 keys from Jira links at most in the session’s state', async ($, on) => {
  const { clock } = host(on)
  const seen = { most: 0 }
  on('state.set', (_, e, next) => {
    seen.most = Math.max(seen.most, longest(e.value, 'urlKeys'))

    return next(e)
  })
  await $.session.start(START)
  await $.prompt.submit(typed('first of o'))
  await $.turn.start({ text: 'first of o', turnId: 'o-t1' })
  for (let i = 0; i < 4; i++) {
    const text = Array.from({ length: 24 }, (_, j) => `https://example.atlassian.net/browse/LNK${i}X${j}-${j + 1}`).join(' ')
    await $.prompt.submit(typed(text, 'composer', 'o-t1'))
    await $.prompt.attachment(handed(text))
    await clock.advance(1000)
  }
  await $.turn.complete(done('o-t1', 4000, usage(1, 100, 1000, 0)))
  expect(seen.most).toBe(48)
})

test('a prompt keeps 24 keys from Jira links at most', () => {
  const text = Array.from({ length: 30 }, (_, j) => `https://example.atlassian.net/browse/ABC-${j + 1}`).join(' ')
  const keys = promptKeys(text)
  expect(keys.urlKeys).toHaveLength(24)
  expect(keys.urlKeys[0]).toBe('ABC-1')
})

// ---- N10, N14: pure parts

test('on Windows home is a path Windows reads, whichever of USERPROFILE and HOME holds it', () => {
  expect(homeOf({ userProfile: '/c/Users/dev', home: 'C:\\Users\\dev', platform: 'windows' })).toBe('C:\\Users\\dev')
  expect(homeOf({ userProfile: 'C:\\Users\\dev', home: '/c/Users/dev', platform: 'windows' })).toBe('C:\\Users\\dev')
  expect(homeOf({ home: '/c/Users/dev', platform: 'windows' })).toBe('/c/Users/dev')
})

test('a text’s size is counted in UTF-8 bytes: two, three or four for a character past ASCII', () => {
  expect(bytesOf('abc')).toBe(3)
  expect(bytesOf('é')).toBe(2)
  expect(bytesOf('€')).toBe(3)
  expect(bytesOf('😀')).toBe(4)
  expect(bytesOf('a é € 😀 ж')).toBe(1 + 1 + 2 + 1 + 3 + 1 + 4 + 1 + 2)
})
