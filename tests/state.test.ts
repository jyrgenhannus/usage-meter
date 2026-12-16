import { expect, test } from 'claude-code/testing'

import type { TaskRecord } from '../hooks/ledger'
import { HEADLESS, MIN, START, done, forked, handBack, handed, host, monthFile, spawned, typed, usage } from './kit'

// The accounting of 0.3.0's second round under event orders a real session produces:
// prompts typed over a turn, the engine's own messages, forks, /clear, reloads, and
// hooks that run between one another's steps. Turn ids carry a prefix of their own in
// each test: the lists the hooks keep in module memory outlive a test.

const ONE = { input: 1, output: 100, cacheRead: 1000, cacheWrite: 0 }
const CLEARED = 'cccc3333-0000-4000-8000-000000000003'

const brief = (tasks: readonly TaskRecord[]) =>
  [...tasks]
    .sort((a, b) => a.start - b.start)
    .map(t => ({ n: t.n, usd: t.usd, out: t.tokens.output, prompt: t.prompt, agentRuns: t.agentRuns }))

const cents = (usd: number) => Math.round(usd * 1e6) / 1e6
const usdOf = (tasks: readonly TaskRecord[]) => cents(tasks.reduce((a, t) => a + (t.usd ?? 0), 0))

// A promise's state, read without waiting for it.
function watched(work: Promise<unknown>): { isDone: boolean } {
  const seen = { isDone: false }
  void work.then(
    () => {
      seen.isDone = true
    },
    () => {
      seen.isDone = true
    },
  )

  return seen
}

// ======== findings: each fails on the base build

test('a second prompt typed over a turn that ends before it is handed over begins its own task, though the first was handed over', async ($, on) => {
  const { clock, world, tasks, notices } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 'f1-t1' })
  await clock.advance(MIN)
  // two prompts typed in quick succession; the engine had taken the first for the
  // turn's next step when the second was entered, and the turn ends before another step
  await $.prompt.submit(typed('second', 'composer', 'f1-t1'))
  await $.prompt.submit(typed('third', 'composer', 'f1-t1'))
  await $.prompt.attachment(handed('second'))
  world.usd = 0.5
  await $.turn.complete(done('f1-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: 'third', turnId: 'f1-t2' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('f1-t2', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, out: 100, prompt: 'first', agentRuns: 0 },
    { n: 2, usd: 0.5, out: 100, prompt: 'third', agentRuns: 0 },
  ])
  expect(notices().at(-1)).toContain('· 2 tasks · ≈$1.00')
})

test('a command’s fork at idle begins its own task, though a prompt typed over the turn before was handed over unseen across a reload', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 'f2-t1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('also this', 'composer', 'f2-t1'))
  // the mod's code is loaded anew before the engine hands the prompt to the turn
  await $.session.start(START)
  await $.prompt.attachment(handed('also this'))
  world.usd = 0.5
  await $.turn.complete(done('f2-t1', 2 * MIN, usage(1, 100, 1000, 0)))
  // `/subtask side job` at idle: no prompt.submit
  world.agentId = 'F2F'
  await $.agent.spawn(forked('side job'))
  await $.turn.start({ text: 'side job', turnId: 'f2-f1', agentId: 'F2F' })
  await clock.advance(MIN)
  world.usd = 0.8
  await $.turn.complete(done('f2-f1', MIN, usage(2, 200, 2000, 0), 'F2F'))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, out: 100, prompt: 'first', agentRuns: 0 },
    { n: 2, usd: 0.3, out: 200, prompt: 'side job', agentRuns: 1 },
  ])
})

test('a prompt typed over a main turn that was running when the code was reloaded is folded into that turn’s task', async ($, on) => {
  const { clock, world, tasks } = host(on, { env: { HOME: '/Users/dev', USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  await $.session.start(START)
  await $.prompt.submit(typed('first ABC-1'))
  await $.turn.start({ text: 'first ABC-1', turnId: 'f3-t1' })
  await clock.advance(MIN)
  await $.session.start(START)
  // typed after the reload, so this load of the code saw it typed and sees it handed over
  await $.prompt.submit(typed('and ABC-2', 'composer', 'f3-t1'))
  await $.prompt.attachment(handed('and ABC-2'))
  world.usd = 0.5
  await $.turn.complete(done('f3-t1', 2 * MIN, usage(1, 100, 1000, 0)))
  // the fork a command starts next is a task of its own: nothing stands armed
  world.agentId = 'F3F'
  await $.agent.spawn(forked('side job'))
  await $.turn.start({ text: 'side job', turnId: 'f3-f1', agentId: 'F3F' })
  await clock.advance(MIN)
  world.usd = 0.8
  await $.turn.complete(done('f3-f1', MIN, usage(2, 200, 2000, 0), 'F3F'))
  const all = [...tasks()].sort((a, b) => a.start - b.start)
  expect(all.map(t => [t.n, t.prompt, t.jira, t.jiraFrom, t.agentRuns])).toEqual([
    [1, 'first ABC-1', ['ABC-1', 'ABC-2'], 'prompt', 0],
    // the fork's command names no ticket: it is filed under the one the task before named
    [2, 'side job', ['ABC-1', 'ABC-2'], 'carried', 1],
  ])
})

test('an agent of the conversation before /clear is counted nowhere in the new one, though its next turn starts after the new conversation’s first prompt', async ($, on) => {
  const { clock, world, tasks, notices } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 'f4-t1' })
  await $.turn.start({ text: 'bg', turnId: 'f4-a1', agentId: 'F4A' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('f4-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.complete(done('f4-a1', MIN, usage(1, 100, 1000, 0), 'F4A'))
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = CLEARED
  await $.prompt.submit(typed('fresh'))
  await $.turn.start({ text: 'fresh', turnId: 'f4-t2' })
  // the old conversation's agent goes on, now that the new one has a task
  await $.turn.start({ text: 'bg more', turnId: 'f4-a2', agentId: 'F4A' })
  await clock.advance(MIN)
  await $.turn.complete(done('f4-a2', MIN, usage(2, 200, 2000, 0), 'F4A'))
  world.usd = 1
  await $.turn.complete(done('f4-t2', MIN, usage(1, 100, 1000, 0)))
  const mine = tasks().filter(t => t.session === CLEARED)
  expect(mine.map(t => [t.prompt, t.tokens, t.agentRuns])).toEqual([['fresh', ONE, 0]])
  expect(notices().at(-1)).toBe(
    'Session  1m 00s AI time · 1.1k tokens (in 1 · out 100 · cache read 1.0k · cache write 0) · 1 task · ≈$0.50',
  )
})

test('a subagent still at work at /clear whose task left no record yet is still recorded somewhere', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 'f5-t1' })
  await $.turn.start({ text: 'bg', turnId: 'f5-a1', agentId: 'F5A' })
  await clock.advance(5_000)
  // stopped before its first response, at a fraction of a cent: no record
  world.usd = 0.002
  await $.turn.complete(done('f5-t1', 5_000))
  expect(tasks()).toEqual([])
  await clock.advance(MIN)
  world.usd = 0.5
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = CLEARED
  await $.prompt.submit(typed('fresh'))
  await $.turn.start({ text: 'fresh', turnId: 'f5-t2' })
  await clock.advance(MIN)
  await $.turn.complete(done('f5-a1', 2 * MIN, usage(5, 500, 5000, 0), 'F5A'))
  world.usd = 0.6
  await $.turn.complete(done('f5-t2', MIN, usage(1, 100, 1000, 0)))
  // the subagent's 500 output tokens are in some record
  expect(tasks().reduce((a, t) => a + t.tokens.output, 0)).toBe(600)
})

test('/clear with a subagent still at work records the task once more, with what the subagent cost until the clear', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 'f11-t1' })
  await $.turn.start({ text: 'bg', turnId: 'f11-a1', agentId: 'F11A' })
  await clock.advance(MIN)
  world.usd = 0.2
  await $.turn.complete(done('f11-t1', MIN, usage(1, 100, 1000, 0)))
  // the agent works on for a while, then the person clears the conversation
  await clock.advance(5 * MIN)
  world.usd = 0.7
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = CLEARED
  await clock.advance(MIN)
  await $.turn.complete(done('f11-a1', 7 * MIN, usage(5, 500, 5000, 0), 'F11A'))
  // the 0.50 the agent spent before the clear is in its task's record, not lost between conversations
  expect(brief(tasks())).toEqual([{ n: 1, usd: 0.7, out: 600, prompt: 'start it', agentRuns: 1 }])
})

test('/cost refused once at the end of a later turn of a task does not wipe the dollars its earlier record held', async ($, on) => {
  const { clock, world, tasks, notices } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 'f6-t1' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('f6-t1', MIN, usage(1, 100, 1000, 0)))
  const notice = '<task-notification>f6 done</task-notification>'
  await $.prompt.submit(typed(notice, 'task-notification'))
  await $.turn.start({ text: notice, turnId: 'f6-t2' })
  await clock.advance(MIN)
  world.refused.add('session.usage')
  await $.turn.complete(done('f6-t2', MIN, usage(1, 100, 1000, 0)))
  world.refused.delete('session.usage')
  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 'f6-t3' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('f6-t3', MIN, usage(1, 100, 1000, 0)))
  // the next task counts from 0.5, so the first must keep its 0.5: together, the session's 1.00
  expect(notices().at(-1)).toContain('· 2 tasks · ≈$1.00')
  expect(brief(tasks()).map(t => t.usd)).toEqual([0.5, 0.5])
  expect(usdOf(tasks())).toBe(1)
})

test('a subagent’s end after its task gave way waits 3 s at most, though the disk and the working copy are both slow', async ($, on) => {
  const { clock, world, files, tasks } = host(on)
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('first', 'sdk'))
  await $.turn.start({ text: 'first', turnId: 'f7-t1' })
  world.agentId = 'F7A'
  await $.agent.spawn(spawned('long job', { background: true }))
  await $.turn.start({ text: 'long job', turnId: 'f7-a1', agentId: 'F7A' })
  await clock.advance(5_000)
  await $.turn.complete(done('f7-t1', 5_000, usage(5, 50, 900, 45)))
  // a command's fork is the task now: only subagents' hooks record it, so where it runs
  // is looked up again at each record
  world.agentId = 'F7F'
  await $.agent.spawn(forked('side job'))
  await $.turn.start({ text: 'side job', turnId: 'f7-f1', agentId: 'F7F' })
  await clock.advance(5_000)
  await $.turn.complete(done('f7-f1', 5_000, usage(5, 50, 900, 45), 'F7F'))
  // from here the disk's next answer, and finding the working copy, take ten seconds
  let isFirst = true
  files.state.before = async () => {
    if (!isFirst) return
    isFirst = false
    await clock.sleep(10_000)
  }
  world.copy = clock.sleep(10_000).then(() => null) as never
  const ending = $.turn.complete(done('f7-a1', 10_000, usage(100, 1_000, 10_000, 0), 'F7A'))
  const ended = watched(ending)
  await clock.advance(3_000)
  expect(ended.isDone).toBe(true)
  await clock.advance(20_000)
  expect(brief(tasks()).map(t => [t.prompt, t.agentRuns, t.out])).toEqual([
    ['first', 1, 1_050],
    ['side job', 1, 50],
  ])
})

test('a notice whose text quotes the engine’s lead-in words before the prompt’s words folds nothing', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 'f8-t1' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('yes', 'composer', 'f8-t1'))
  // a background command that searched the session's notes finishes first; its output
  // holds the lead-in, quoted from an earlier session
  await $.prompt.attachment({
    type: 'queued_command',
    origin: { kind: 'engine' },
    text: '[SYSTEM NOTIFICATION - NOT USER INPUT] Background command finished: grep -h "new message" notes.txt\nThe user sent a new message while you were working:\nyes, ship it',
  })
  world.usd = 0.5
  await $.turn.complete(done('f8-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: 'yes', turnId: 'f8-t2' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('f8-t2', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 0.5, out: 100, prompt: 'first', agentRuns: 0 },
    { n: 2, usd: 0.5, out: 100, prompt: 'yes', agentRuns: 0 },
  ])
})

test('a prompt of the person’s that reads as a scheduled prompt handed over earlier begins its task when it gets a turn of its own', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 'f9-t1' })
  await clock.advance(MIN)
  // a /loop job fires while the turn runs and is handed to it
  await $.prompt.submit(typed('check the build', 'scheduled-trigger', 'f9-t1'))
  await $.prompt.attachment(handed('check the build'))
  world.usd = 0.5
  await $.turn.complete(done('f9-t1', MIN, usage(1, 100, 1000, 0)))
  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 'f9-t2' })
  await clock.advance(MIN)
  // the person asks the same in their own words while that turn runs; it ends first
  await $.prompt.submit(typed('check the build', 'composer', 'f9-t2'))
  world.usd = 1
  await $.turn.complete(done('f9-t2', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: 'check the build', turnId: 'f9-t3' })
  await clock.advance(MIN)
  world.usd = 1.5
  await $.turn.complete(done('f9-t3', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks()).map(t => [t.n, t.prompt, t.usd])).toEqual([
    [1, 'first', 0.5],
    [2, 'second', 0.5],
    [3, 'check the build', 0.5],
  ])
})

test('a command’s fork that begins a task while a subagent of the task before still works records that task once more, with what it cost until then', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('one'))
  await $.turn.start({ text: 'one', turnId: 'f10-t1' })
  await $.turn.start({ text: 'long', turnId: 'f10-a1', agentId: 'F10A' })
  await clock.advance(MIN)
  world.usd = 0.2
  await $.turn.complete(done('f10-t1', MIN, usage(1, 100, 1000, 0)))
  // A works on at idle and costs 0.05 more; then `/subtask side`
  await clock.advance(MIN)
  world.usd = 0.25
  world.agentId = 'F10F'
  await $.agent.spawn(forked('side'))
  await $.turn.start({ text: 'side', turnId: 'f10-f1', agentId: 'F10F' })
  await clock.advance(MIN)
  world.usd = 0.4
  await $.turn.complete(done('f10-f1', MIN, usage(1, 100, 1000, 0), 'F10F'))
  // the fork's task counts from 0.25: the 0.05 before it is the first task's
  expect(brief(tasks()).map(t => [t.prompt, t.usd])).toEqual([
    ['one', 0.25],
    ['side', 0.15],
  ])
  await $.turn.complete(done('f10-a1', 3 * MIN, usage(1, 100, 1000, 0), 'F10A'))
  expect(usdOf(tasks())).toBe(0.4)
})

test('a mixed session with a fork, a reload, a subagent outliving its task and a stopped turn adds up to the session in tokens and dollars', async ($, on) => {
  const { clock, world, files, tasks, notices } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('one'))
  await $.turn.start({ text: 'one', turnId: 'g5-t1' })
  await $.turn.start({ text: 'long', turnId: 'g5-a1', agentId: 'G5A' })
  await clock.advance(MIN)
  world.usd = 0.2
  await $.turn.complete(done('g5-t1', MIN, usage(1, 100, 1000, 0)))
  // a fork at idle, while A still works: a task of its own, and the first one's closing record
  world.agentId = 'G5F'
  world.usd = 0.25
  await $.agent.spawn(forked('side'))
  await $.turn.start({ text: 'side', turnId: 'g5-f1', agentId: 'G5F' })
  await clock.advance(MIN)
  world.usd = 0.4
  await $.turn.complete(done('g5-f1', MIN, usage(1, 100, 1000, 0), 'G5F'))
  // reload with A still at work
  await $.session.start(START)
  world.usd = 0.45
  await $.prompt.submit(typed('two'))
  await $.turn.start({ text: 'two', turnId: 'g5-t2' })
  await clock.advance(MIN)
  world.usd = 0.6
  await $.turn.complete(done('g5-a1', 3 * MIN, usage(1, 100, 1000, 0), 'G5A'))
  world.usd = 0.7
  await $.turn.complete(done('g5-t2', MIN, usage(1, 100, 1000, 0)))
  // stopped before its first response, then one more
  await $.prompt.submit(typed('three'))
  await $.turn.start({ text: 'three', turnId: 'g5-t3' })
  await clock.advance(1_000)
  world.usd = 0.701
  await $.turn.complete({ answer: '', durationMs: 1_000, isAborted: true, turnId: 'g5-t3', reason: 'aborted' })
  await $.prompt.submit(typed('four'))
  await $.turn.start({ text: 'four', turnId: 'g5-t4' })
  await clock.advance(MIN)
  world.usd = 0.9
  await $.turn.complete(done('g5-t4', MIN, usage(1, 100, 1000, 0)))
  const all = [...tasks()].sort((a, b) => a.start - b.start)
  expect(all.map(t => [t.n, t.prompt, t.tokens.output, t.agentRuns])).toEqual([
    [1, 'one', 200, 1],
    [2, 'side', 100, 1],
    [3, 'two', 100, 0],
    [5, 'four', 100, 0],
  ])
  expect(usdOf(all)).toBe(0.9)
  expect(notices().at(-1)).toContain('5.5k tokens (in 5 · out 500 · cache read 5.0k · cache write 0) · 2 subagent runs · 5 tasks · ≈$0.90')
  expect(cents(files.days(monthFile())[0]?.total.usd ?? 0)).toBe(0.9)
})

// ======== behaviour pinned down: each passes on the base build

test('two prompts typed over one turn with the same first 200 characters both fold into its task', async ($, on) => {
  const { clock, world, tasks } = host(on, { env: { HOME: '/Users/dev', USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 'g1-t1' })
  await clock.advance(MIN)
  const log = 'x '.repeat(150)
  await $.prompt.submit(typed(`${log} see ABC-1`, 'composer', 'g1-t1'))
  await $.prompt.submit(typed(`${log} see ABC-2`, 'composer', 'g1-t1'))
  await $.prompt.attachment(handed(`${log} see ABC-1`))
  await $.prompt.attachment(handed(`${log} see ABC-2`))
  world.usd = 0.5
  await $.turn.complete(done('g1-t1', MIN, usage(1, 100, 1000, 0)))
  const notice = '<task-notification>g1</task-notification>'
  await $.prompt.submit(typed(notice, 'task-notification'))
  await $.turn.start({ text: notice, turnId: 'g1-t2' })
  await clock.advance(MIN)
  world.usd = 0.75
  await $.turn.complete(done('g1-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.n, t.prompt, [...t.jira].sort(), t.usd])).toEqual([[1, 'first', ['ABC-1', 'ABC-2'], 0.75]])
})

test('a prompt that itself begins with the engine’s lead-in words is still found when it is handed over', async ($, on) => {
  const { clock, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 'g2-t1' })
  await clock.advance(MIN)
  const odd = 'The user sent a new message while you were working: what does this line mean?'
  await $.prompt.submit(typed(odd, 'composer', 'g2-t1'))
  await $.prompt.attachment(handed(odd))
  await $.turn.complete(done('g2-t1', MIN, usage(1, 100, 1000, 0)))
  await $.prompt.submit(typed('<task-notification>g2</task-notification>', 'task-notification'))
  await $.turn.start({ text: '<task-notification>g2</task-notification>', turnId: 'g2-t2' })
  await clock.advance(MIN)
  await $.turn.complete(done('g2-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().map(t => [t.n, t.prompt])).toEqual([[1, 'first']])
})

test('an agent of the conversation before /clear whose turn runs as the new first prompt arrives is counted in neither the new task nor the new session', async ($, on) => {
  const { clock, world, tasks, notices } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('start it'))
  await $.turn.start({ text: 'start it', turnId: 'g3-t1' })
  await $.turn.start({ text: 'bg', turnId: 'g3-a1', agentId: 'G3A' })
  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('g3-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.complete(done('g3-a1', MIN, usage(1, 100, 1000, 0), 'G3A'))
  await $.session.end({ reason: 'clear', sessionId: world.session, resume: { id: world.session } })
  world.session = CLEARED
  await $.turn.start({ text: 'bg more', turnId: 'g3-a2', agentId: 'G3A' })
  await clock.advance(10_000)
  await $.prompt.submit(typed('fresh'))
  await $.turn.start({ text: 'fresh', turnId: 'g3-t2' })
  await clock.advance(10_000)
  await $.turn.complete(done('g3-a2', 20_000, usage(2, 200, 2000, 0), 'G3A'))
  await clock.advance(MIN - 10_000)
  world.usd = 1
  await $.turn.complete(done('g3-t2', MIN, usage(1, 100, 1000, 0)))
  expect(tasks().filter(t => t.session === CLEARED).map(t => [t.prompt, t.tokens, t.agentRuns, t.aiMs])).toEqual([
    ['fresh', ONE, 0, MIN],
  ])
  expect(notices().at(-1)).toBe(
    'Session  1m 00s AI time · 1.1k tokens (in 1 · out 100 · cache read 1.0k · cache write 0) · 1 task · ≈$0.50',
  )
})

test('a prompt typed over a turn waits through a subagent’s report and a notice, and its own turn begins its task', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 'g4-t1' })
  await $.turn.start({ text: 'bg', turnId: 'g4-a1', agentId: 'G4A' })
  await clock.advance(MIN)
  await $.prompt.submit(typed('second', 'composer', 'g4-t1'))
  world.usd = 0.5
  await $.turn.complete(done('g4-t1', MIN, usage(1, 100, 1000, 0)))
  await $.turn.complete(done('g4-a1', MIN, usage(1, 100, 1000, 0), 'G4A'))
  // the report and a notice are queued before the prompt's turn, and wake turns of their own first
  const notice = '<task-notification>g4</task-notification>'
  await $.prompt.submit(typed(handBack('G4A'), 'peer'))
  await $.prompt.submit(typed(notice, 'task-notification'))
  await $.turn.start({ text: handBack('G4A'), turnId: 'g4-t2' })
  await clock.advance(MIN)
  world.usd = 0.75
  await $.turn.complete(done('g4-t2', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: notice, turnId: 'g4-t3' })
  await clock.advance(MIN)
  world.usd = 1
  await $.turn.complete(done('g4-t3', MIN, usage(1, 100, 1000, 0)))
  await $.turn.start({ text: 'second', turnId: 'g4-t4' })
  await clock.advance(MIN)
  world.usd = 1.5
  await $.turn.complete(done('g4-t4', MIN, usage(1, 100, 1000, 0)))
  expect(brief(tasks())).toEqual([
    { n: 1, usd: 1, out: 400, prompt: 'first', agentRuns: 1 },
    { n: 2, usd: 0.5, out: 100, prompt: 'second', agentRuns: 0 },
  ])
})

