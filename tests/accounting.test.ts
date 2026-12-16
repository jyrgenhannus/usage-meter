import { expect, test } from 'claude-code/testing'

import type { TaskRecord } from '../hooks/ledger'
import type { Counts } from '../types'
import {
  MIN,
  NOW,
  SESSION,
  START,
  done,
  forked,
  handBack,
  handed,
  host,
  monthFile,
  spawned,
  typed,
  usage,
} from './kit'

// What a task is and what it is charged with: which prompt begins one, which work is
// counted in which task, and the cost of each.

const link = (key: string) => `https://example.atlassian.net/browse/${key}`

// Another message the engine hands a running turn with the same attachment type as a
// prompt typed over it: a background agent's report, a system notification.
const queued = (text: string) => ({ type: 'queued_command', text, origin: { kind: 'engine' } }) as const

// The conversation a /clear goes on with.
const CLEARED = 'cccc3333-0000-4000-8000-000000000003'

const question = (agentId?: string) => ({
  tool: 'AskUserQuestion' as const,
  questions: [
    {
      question: 'Which one?',
      header: 'Pick',
      options: [
        { label: 'A', description: 'the first' },
        { label: 'B', description: 'the second' },
      ],
      multiSelect: false,
    },
  ],
  ...(agentId === undefined ? {} : { agentId }),
})

const sum = (all: readonly Counts[]): Counts =>
  all.reduce(
    (a, c) => ({
      input: a.input + c.input,
      output: a.output + c.output,
      cacheRead: a.cacheRead + c.cacheRead,
      cacheWrite: a.cacheWrite + c.cacheWrite,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  )

const cents = (usd: number) => Math.round(usd * 1e6) / 1e6

const byStart = (all: readonly TaskRecord[]) => [...all].sort((a, b) => a.start - b.start)

// ---- A1: a prompt typed over a running turn

test('a prompt typed over a turn and handed to it begins no task, and its tickets count for the running task', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  const over = `and also ${link('ABC-12')}`
  await $.prompt.submit(typed(over, 'composer', 't1'))
  await clock.advance(5_000)
  await $.prompt.attachment(handed(over))
  await clock.advance(5_000)
  world.usd = 0.2
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ n: 1, prompt: 'first', originKind: 'composer', jira: ['ABC-12'], jiraFrom: 'prompt' })

  // the next prompt begins the next task, with its own words, origin and ticket
  await clock.advance(MIN)
  const next = `then ${link('DEF-3')}`
  await $.prompt.submit(typed(next, 'bridge'))
  await $.turn.start({ text: next, turnId: 't2' })
  await clock.advance(10_000)
  world.usd = 0.3
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(byStart(tasks()).map(task => [task.n, task.prompt, task.originKind, task.origin, task.jira])).toEqual([
    [1, 'first', 'composer', 'interactive', ['ABC-12']],
    [2, next, 'bridge', 'remote control', ['DEF-3']],
  ])
  expect(notices()[3]).toContain('· 2 tasks')
})

test('a prompt typed over a turn with ctrl+x enter is handed over the same way', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  const over = `and also ${link('ABC-12')}`
  await $.prompt.submit({ ...typed(over, 'composer', 't1'), wait: true })
  await $.prompt.attachment(handed(over))
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))

  // a background task's notification wakes the main loop: still the same task
  await $.prompt.submit(typed('<task-notification>done</task-notification>', 'task-notification'))
  await $.turn.start({ text: '<task-notification>done</task-notification>', turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ prompt: 'first', jira: ['ABC-12'] })
  expect(notices()[3]).toContain('· 1 task')
})

test('a report or a notification handed to the running turn folds nothing: the prompt typed over it still begins its own task', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await $.turn.start({ text: 'look around', turnId: 'a1', agentId: 'A' })
  await clock.advance(10_000)
  await $.turn.complete(done('a1', 10_000, usage(1, 100, 1_000, 0), 'A'))
  const over = `look at ${link('ABC-12')}`
  await $.prompt.submit(typed(over, 'composer', 't1'))
  // the agent's report and a notice reach the running turn before the prompt does
  await $.prompt.submit(typed(handBack('A'), 'peer', 't1'))
  await $.prompt.attachment(queued(`Another Claude session sent a message while you were working: ${handBack('A')}`))
  await $.prompt.attachment(queued('[SYSTEM NOTIFICATION - NOT USER INPUT] a background task finished'))
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))

  // the turn ended first: the prompt gets a turn of its own, and that begins a task
  await $.turn.start({ text: over, turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(byStart(tasks()).map(task => [task.n, task.prompt, task.jira])).toEqual([
    [1, 'first', []],
    [2, over, ['ABC-12']],
  ])
  expect(notices()[3]).toContain('· 2 tasks')
})

test('a short prompt typed over a turn is not taken for a report that happens to contain its words', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await $.turn.start({ text: 'look around', turnId: 'a1', agentId: 'A' })
  await clock.advance(10_000)
  await $.turn.complete(done('a1', 10_000, usage(1, 100, 1_000, 0), 'A'))
  // the person answers in one word; the agent's report ends in the same word
  await $.prompt.submit(typed('done', 'composer', 't1'))
  await $.prompt.attachment(queued(`Another Claude session sent a message while you were working: ${handBack('A')}`))
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))

  await $.turn.start({ text: 'done', turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(byStart(tasks()).map(task => task.prompt)).toEqual(['first', 'done'])
  expect(notices()[3]).toContain('· 2 tasks')
})

test('a prompt typed over a turn that the mod never saw handed over is dropped by the next prompt, so a wake-up begins no task', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  // handed to the turn by the engine, but its attachment was not heard (a reload between)
  await $.prompt.submit(typed(`also ${link('ABC-12')}`, 'composer', 't1'))
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))

  await clock.advance(MIN)
  const notice = '<task-notification>agent A is done</task-notification>'
  await $.prompt.submit(typed(notice, 'task-notification'))
  // the wake-up turn has text of its own, as the engine gives it
  await $.turn.start({ text: notice, turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ prompt: 'first', tokens: { input: 2, output: 200, cacheRead: 2_000, cacheWrite: 0 } })
  expect(notices()[3]).toContain('· 1 task')
})

test('two prompts typed over one turn both fold into its task, and the next prompt begins a task of its own', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  const one = `one more ${link('ABC-12')}`
  const two = `and ${link('DEF-3')} too`
  await $.prompt.submit(typed(one, 'composer', 't1'))
  await $.prompt.submit(typed(two, 'composer', 't1'))
  await $.prompt.attachment(handed(one))
  await $.prompt.attachment(handed(two))
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))

  await $.prompt.submit(typed('third'))
  await $.turn.start({ text: 'third', turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  const [first, second] = byStart(tasks())
  expect(first).toMatchObject({ n: 1, prompt: 'first', jiraFrom: 'prompt' })
  expect([...(first?.jira ?? [])].sort()).toEqual(['ABC-12', 'DEF-3'])
  // the ticket carried from the task before is the third prompt's, as it names none
  expect(second).toMatchObject({ n: 2, prompt: 'third', jiraFrom: 'carried' })
  expect(notices()[3]).toContain('· 2 tasks')
})

test('a prompt typed over a turn and refused on the way in begins nothing and folds nothing', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  const over = `also ${link('ABC-12')}`
  await $.prompt.submit(typed(over, 'composer', 't1'))
  await $.prompt.submit(typed('refuse me', 'composer', 't1'))
  await $.prompt.attachment(handed(over))
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))

  // refused alone, over the wake-up turn: the turn ends and nothing stands armed
  const notice = '<task-notification>done</task-notification>'
  await $.prompt.submit(typed(notice, 'task-notification'))
  await $.turn.start({ text: notice, turnId: 't2' })
  await $.prompt.submit(typed('refuse me', 'composer', 't2'))
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))
  await $.prompt.submit(typed(notice, 'task-notification'))
  await $.turn.start({ text: notice, turnId: 't3' })
  await clock.advance(10_000)
  await $.turn.complete(done('t3', 10_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ prompt: 'first', jira: ['ABC-12'] })
  expect(notices()[5]).toContain('· 1 task')
})

test('the full text of a prompt typed over a turn is never kept in the session state', async ($, on) => {
  const { clock, tasks } = host(on)
  const kept: string[] = []
  on('state.set', (_, e, next) => {
    kept.push(JSON.stringify(e.value))

    return next(e)
  })
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  const tail = 'the words past the excerpt that only module memory may hold'
  const over = `${'x'.repeat(90)} ${tail}`
  await $.prompt.submit(typed(over, 'composer', 't1'))
  await $.prompt.attachment(handed(over))
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(1)
  expect(kept.length).toBeGreaterThan(0)
  expect(kept.some(value => value.includes(tail))).toBe(false)
})

// ---- A2: a subagent's report, and another session's message

test('a subagent\'s report at idle begins no task, marked or not, and the task\'s record is rewritten', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('run two agents'))
  await $.turn.start({ text: 'run two agents', turnId: 't1' })
  await $.turn.start({ text: 'job A', turnId: 'a1', agentId: 'A' })
  await $.turn.start({ text: 'job B', turnId: 'b1', agentId: 'B' })
  await clock.advance(10_000)
  world.usd = 0.1
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))
  await clock.advance(MIN)
  await $.turn.complete(done('a1', MIN + 10_000, usage(1, 100, 1_000, 0), 'A'))

  // A's report, in the engine's own words, wakes the main loop
  await $.prompt.submit(typed(handBack('A'), 'peer'))
  await $.turn.start({ text: handBack('A'), turnId: 't2' })
  await clock.advance(10_000)
  world.usd = 0.2
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))
  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ usd: 0.2, agentRuns: 1, tokens: { input: 3, output: 300, cacheRead: 3_000, cacheWrite: 0 } })

  // B's report lacks the marker, but B is an agent this session has heard
  await clock.advance(MIN)
  await $.turn.complete(done('b1', 2 * MIN + 20_000, usage(1, 100, 1_000, 0), 'B'))
  const unmarked = '<agent-message from="B">\nall finished'
  await $.prompt.submit(typed(unmarked, 'peer'))
  await $.turn.start({ text: unmarked, turnId: 't3' })
  await clock.advance(10_000)
  world.usd = 0.3
  await $.turn.complete(done('t3', 10_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({
    n: 1,
    prompt: 'run two agents',
    usd: 0.3,
    agentRuns: 2,
    tokens: { input: 5, output: 500, cacheRead: 5_000, cacheWrite: 0 },
  })
  expect(notices()[5]).toContain('· 2 subagent runs · 1 task')
})

test('a message from another session at idle begins a task of its own, from another session', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))

  // a sender this session never heard, with no marker of a report
  const tagged = `<agent-message from="peer-7">\nplease review ${link('ABC-12')}`
  await $.prompt.submit(typed(tagged, 'peer'))
  await $.turn.start({ text: tagged, turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  await $.prompt.submit(typed('a note from another session', 'peer'))
  await $.turn.start({ text: 'a note from another session', turnId: 't3' })
  await clock.advance(10_000)
  await $.turn.complete(done('t3', 10_000, usage(1, 100, 1_000, 0)))

  expect(byStart(tasks()).map(task => [task.n, task.originKind, task.origin])).toEqual([
    [1, 'composer', 'interactive'],
    [2, 'peer', 'another session'],
    [3, 'peer', 'another session'],
  ])
  expect(byStart(tasks())[1]?.jira).toEqual(['ABC-12'])
  expect(notices()[5]).toContain('· 3 tasks')
})

// ---- A3: a command's fork, and the first agent turn heard

test('a command\'s fork at idle is one task of its own, with the command\'s prompt, its wake-up included', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  world.surfaces = ['terminal']
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  world.usd = 0.1
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))
  await clock.advance(MIN)

  // `/subtask look into ABC-12`: a fork, and no prompt.submit for it
  world.agentId = 'F1'
  const prompt = `look into ${link('ABC-12')}`
  const answer = await $.agent.spawn(forked(prompt))
  expect(answer).toMatchObject({ agentId: 'F1' })
  await $.turn.start({ text: prompt, turnId: 'f1', agentId: 'F1' })
  await clock.advance(MIN)
  world.usd = 0.4
  await $.turn.complete(done('f1', MIN, usage(2, 200, 2_000, 0, 'claude-haiku-5-5'), 'F1'))
  const notice = '<task-notification>fork F1 is done</task-notification>'
  await $.prompt.submit(typed(notice, 'task-notification'))
  await $.turn.start({ text: notice, turnId: 't2' })
  await clock.advance(10_000)
  world.usd = 0.5
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(2)
  expect(byStart(tasks())[1]).toMatchObject({
    n: 2,
    start: NOW + 10_000 + MIN,
    prompt,
    originKind: '',
    origin: 'interactive',
    jira: ['ABC-12'],
    agentRuns: 1,
    usd: 0.4,
    tokens: { input: 3, output: 300, cacheRead: 3_000, cacheWrite: 0 },
  })
  expect(notices()[3]).toContain('· 2 tasks')
})

test('a fork whose turn starts before its spawn is answered still begins its task with the command\'s prompt', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))

  world.agentId = 'F1'
  world.spawning = async () => {
    await $.turn.start({ text: 'side job', turnId: 'f1', agentId: 'F1' })
  }
  await $.agent.spawn(forked('side job'))
  await clock.advance(MIN)
  await $.turn.complete(done('f1', MIN, usage(2, 200, 2_000, 0), 'F1'))

  expect(byStart(tasks()).map(task => [task.n, task.prompt, task.agentRuns])).toEqual([
    [1, 'first', 0],
    [2, 'side job', 1],
  ])
})

test('a refused fork, an Agent-tool spawn and a fork spawned while a main turn runs begin no task', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  // a fork started while the main loop works belongs to the main loop's task
  world.agentId = 'F1'
  await $.agent.spawn(forked('inside the turn'))
  await $.turn.start({ text: 'inside the turn', turnId: 'f1', agentId: 'F1' })
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))
  await clock.advance(10_000)
  await $.turn.complete(done('f1', 20_000, usage(1, 100, 1_000, 0), 'F1'))

  // refused: no turn follows, and the next agent's turn is not taken for it
  world.spawnDeny = 'no more agents'
  await $.agent.spawn(forked('refused one'))
  world.spawnDeny = undefined
  // an ordinary background agent, spawned through the Agent tool
  world.agentId = 'G1'
  await $.agent.spawn(spawned('look around', { background: true }))
  await $.turn.start({ text: 'look around', turnId: 'g1', agentId: 'G1' })
  await clock.advance(10_000)
  await $.turn.complete(done('g1', 10_000, usage(1, 100, 1_000, 0), 'G1'))

  const notice = '<task-notification>done</task-notification>'
  await $.prompt.submit(typed(notice, 'task-notification'))
  await $.turn.start({ text: notice, turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ prompt: 'first', agentRuns: 2 })
  expect(notices()[3]).toContain('· 2 subagent runs · 1 task')
})

test('a fork spawned while a main turn runs begins no task, though its turn starts after the answer', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  world.agentId = 'F1'
  await $.agent.spawn(forked('spawned mid-turn'))
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))
  await $.turn.start({ text: 'spawned mid-turn', turnId: 'f1', agentId: 'F1' })
  await clock.advance(10_000)
  await $.turn.complete(done('f1', 10_000, usage(1, 100, 1_000, 0), 'F1'))

  const notice = '<task-notification>done</task-notification>'
  await $.prompt.submit(typed(notice, 'task-notification'))
  await $.turn.start({ text: notice, turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ prompt: 'first', agentRuns: 1 })
  expect(notices()[3]).toContain('· 1 task')
})

test('the first agent turn heard when no task has begun opens one, with no prompt', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)

  await $.turn.start({ text: 'already at work', turnId: 'x1', agentId: 'X' })
  await clock.advance(30_000)
  world.usd = 0.05
  await $.turn.complete(done('x1', 30_000, usage(1, 100, 1_000, 0), 'X'))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({
    n: 1,
    start: NOW,
    prompt: '',
    originKind: '',
    origin: 'interactive',
    agentRuns: 1,
    aiMs: 30_000,
    usd: 0.05,
  })
})

// ---- A4: a subagent that outlives its task

test('a subagent that ends in the next task is added to its own task\'s record, and the session counts it once', async ($, on) => {
  const { clock, world, files, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'A' })
  await clock.advance(10_000)
  world.usd = 1
  await $.turn.complete(done('t1', 20_000, usage(10, 100, 1_000, 0)))

  // the agent works on while nobody types; what it costs meanwhile is the first task's
  await clock.advance(MIN)
  world.usd = 1.5
  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  const second = NOW + 20_000 + MIN
  await clock.advance(30_000)
  world.usd = 2
  await $.turn.complete(done('t2', 30_000, usage(30, 300, 3_000, 0)))
  // the closing snapshot: the first task as it stood when the second began
  expect(byStart(tasks())[0]).toMatchObject({ end: second, usd: 1.5, agentRuns: 0 })
  expect(notices()[2]).toContain('Task     30s AI time · 3.3k tokens')
  expect(notices()[2]).toContain('· ≈$0.50')

  await clock.advance(MIN)
  world.usd = 2.6
  await $.turn.complete(done('a1', 2 * MIN + 40_000, usage(20, 200, 2_000, 0, 'claude-haiku-5-5'), 'A'))

  const [first, next] = byStart(tasks())
  expect(first).toMatchObject({
    id: `${SESSION}@${NOW}`,
    end: second + 30_000 + MIN,
    agentRuns: 1,
    usd: 1.5, // the cost stays where it fell
    tokens: { input: 30, output: 300, cacheRead: 3_000, cacheWrite: 0 },
    byModel: {
      'claude-fable-5-2': { input: 10, output: 100, cacheRead: 1_000, cacheWrite: 0 },
      'claude-haiku-5-5': { input: 20, output: 200, cacheRead: 2_000, cacheWrite: 0 },
    },
  })
  // the current task is recorded again, with what the session spent until now
  expect(next).toMatchObject({
    id: `${SESSION}@${second}`,
    agentRuns: 0,
    usd: 1.1,
    tokens: { input: 30, output: 300, cacheRead: 3_000, cacheWrite: 0 },
    byModel: { 'claude-fable-5-2': { input: 30, output: 300, cacheRead: 3_000, cacheWrite: 0 } },
  })

  await clock.advance(MIN)
  await $.prompt.submit(typed('third'))
  await $.turn.start({ text: 'third', turnId: 't3' })
  await clock.advance(10_000)
  world.usd = 3
  await $.turn.complete(done('t3', 10_000, usage(40, 400, 4_000, 0)))

  expect(byStart(tasks()).map(task => task.usd)).toEqual([1.5, 1.1, 0.4])
  expect(notices()[5]).toBe(
    `Session  ${notices()[5]?.split('Session  ')[1]?.split(' AI time')[0]} AI time · 11.1k tokens (in 100 · out 1.0k · cache read 10.0k · cache write 0) · 1 subagent run · 3 tasks · ≈$3.00`,
  )
  const month = files.days(monthFile())[0]
  expect(month?.total).toMatchObject({
    tasks: 3,
    agentRuns: 1,
    tokens: { input: 100, output: 1_000, cacheRead: 10_000, cacheWrite: 0 },
  })
  expect(cents(month?.total.usd ?? 0)).toBe(3)
  expect(month?.byModel).toEqual({
    'claude-fable-5-2': { input: 80, output: 800, cacheRead: 8_000, cacheWrite: 0 },
    'claude-haiku-5-5': { input: 20, output: 200, cacheRead: 2_000, cacheWrite: 0 },
  })
})

test('after /clear a subagent of the old conversation is added to its old task, not to the new session', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('before'))
  await $.turn.start({ text: 'before', turnId: 't1' })
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'A' })
  await clock.advance(10_000)
  world.usd = 1
  await $.turn.complete(done('t1', 10_000, usage(10, 100, 1_000, 0)))

  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })
  world.session = CLEARED
  world.usd = 0

  await $.prompt.submit(typed('after'))
  await $.turn.start({ text: 'after', turnId: 't2' })
  const after = NOW + 10_000
  await clock.advance(10_000)
  world.usd = 0.3
  await $.turn.complete(done('t2', 10_000, usage(30, 300, 3_000, 0)))

  await clock.advance(MIN)
  world.usd = 0.5
  await $.turn.complete(done('a1', MIN + 20_000, usage(20, 200, 2_000, 0, 'claude-haiku-5-5'), 'A'))

  const old = tasks().find(task => task.session === SESSION)
  const mine = tasks().find(task => task.session === CLEARED)
  expect(tasks()).toHaveLength(2)
  expect(old).toMatchObject({
    id: `${SESSION}@${NOW}`,
    agentRuns: 1,
    tokens: { input: 30, output: 300, cacheRead: 3_000, cacheWrite: 0 },
  })
  expect(mine).toMatchObject({
    id: `${CLEARED}@${after}`,
    agentRuns: 0,
    tokens: { input: 30, output: 300, cacheRead: 3_000, cacheWrite: 0 },
  })

  await $.prompt.submit(typed('later'))
  await $.turn.start({ text: 'later', turnId: 't3' })
  await clock.advance(10_000)
  world.usd = 0.6
  await $.turn.complete(done('t3', 10_000, usage(40, 400, 4_000, 0)))

  // the new conversation's session counts its own two tasks and no subagent
  expect(notices()[5]).toContain('7.8k tokens (in 70 · out 700 · cache read 7.0k · cache write 0) · 2 tasks · ≈$0.60')
  expect(notices()[5]).not.toContain('subagent')
})

// ---- A5: the cost of each task

test('what the session spends between two tasks falls in the later one, and the tasks add up to the session', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  world.usd = 1
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))

  // a compaction, say, between the two prompts
  await clock.advance(MIN)
  world.usd = 1.3

  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  await clock.advance(10_000)
  world.usd = 2
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(byStart(tasks()).map(task => task.usd)).toEqual([1, 1])
  expect(notices()[2]).toContain('· ≈$1.00')
  expect(notices()[3]).toContain('· 2 tasks · ≈$2.00')
})

test('a resumed session counts each task from the figure first seen', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  world.usd = 40
  await $.session.start(START)

  await $.prompt.submit(typed('carry on'))
  await $.turn.start({ text: 'carry on', turnId: 't1' })
  await clock.advance(5_000)
  world.usd = 40.5
  await $.turn.complete(done('t1', 5_000, usage(1, 100, 1_000, 0)))

  await $.prompt.submit(typed('and more'))
  await $.turn.start({ text: 'and more', turnId: 't2' })
  await clock.advance(5_000)
  world.usd = 41.25
  await $.turn.complete(done('t2', 5_000, usage(1, 100, 1_000, 0)))

  expect(byStart(tasks()).map(task => task.usd)).toEqual([0.5, 0.75])
  expect(notices()[3]).toContain('· 2 tasks · ≈$1.25')
})

test('a total that goes down gives a task no figure rather than a negative one, and the next counts from where it stands', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(5_000)
  world.usd = 2
  await $.turn.complete(done('t1', 5_000, usage(1, 100, 1_000, 0)))

  // the total falls while the second task runs
  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  await clock.advance(5_000)
  world.usd = 0.3
  await $.turn.complete(done('t2', 5_000, usage(1, 100, 1_000, 0)))
  expect(notices()[2]).not.toContain('$')

  // and falls again between two tasks
  world.usd = 0.1
  await $.prompt.submit(typed('third'))
  await $.turn.start({ text: 'third', turnId: 't3' })
  await clock.advance(5_000)
  world.usd = 0.6
  await $.turn.complete(done('t3', 5_000, usage(1, 100, 1_000, 0)))

  expect(byStart(tasks()).map(task => task.usd)).toEqual([2, null, 0.5])
  expect(notices()[4]).toContain('· ≈$0.50')
})

test('a task with no tokens that cost under half a cent is not recorded, and hands its cost on to the next', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(5_000)
  world.usd = 1
  await $.turn.complete(done('t1', 5_000, usage(1, 100, 1_000, 0)))

  // stopped before its first response
  await $.prompt.submit(typed('stopped'))
  await $.turn.start({ text: 'stopped', turnId: 't2' })
  await clock.advance(2_000)
  world.usd = 1.004
  await $.turn.complete({ answer: '', durationMs: 2_000, isAborted: true, turnId: 't2', reason: 'aborted' })
  expect(tasks()).toHaveLength(1)

  await $.prompt.submit(typed('third'))
  await $.turn.start({ text: 'third', turnId: 't3' })
  await clock.advance(5_000)
  world.usd = 1.5
  await $.turn.complete(done('t3', 5_000, usage(1, 100, 1_000, 0)))

  expect(byStart(tasks()).map(task => [task.n, task.prompt, task.usd])).toEqual([
    [1, 'first', 1],
    [3, 'third', 0.5],
  ])
  expect(notices()[3]).toContain('· 3 tasks · ≈$1.50')
})

test('a task with no tokens that cost half a cent or more is recorded', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('stopped'))
  await $.turn.start({ text: 'stopped', turnId: 't1' })
  await clock.advance(2_000)
  world.usd = 0.02
  await $.turn.complete({ answer: '', durationMs: 2_000, isAborted: true, turnId: 't1', reason: 'aborted' })

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ prompt: 'stopped', usd: 0.02, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })
})

// ---- A6: a question

test('a question while a subagent works is AI time for the part of the wait the subagent worked', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  world.tool = async () => {
    await clock.sleep(10 * MIN)

    return { result: {} }
  }
  await $.session.start(START)

  await $.prompt.submit(typed('ask me'))
  await $.turn.start({ text: 'ask me', turnId: 't1' })
  await clock.advance(30_000)
  await $.turn.start({ text: 'background job', turnId: 'a1', agentId: 'A' })
  await clock.advance(30_000)
  const asking = $.tool.call(question())
  // the subagent works through the first 4 minutes of a 10-minute wait
  await clock.advance(4 * MIN)
  await $.turn.complete(done('a1', 4 * MIN + 30_000, usage(1, 100, 1_000, 0), 'A'))
  await clock.advance(6 * MIN)
  await asking
  await clock.advance(30_000)
  await $.turn.complete(done('t1', 11 * MIN + 30_000, usage(1, 100, 1_000, 0)))

  // 1 minute before, the subagent's 4 minutes in the wait, 30 s after
  expect(notices()[0]).toContain('Task     5m 30s AI time')
  expect(notices()[1]).toContain('Session  5m 30s AI time')
  expect(tasks()[0]?.aiMs).toBe(5 * MIN + 30_000)
})

test('a subagent\'s own question is not AI time, its spawner waiting on it', async ($, on) => {
  const { clock, world, notices } = host(on)
  world.tool = async () => {
    await clock.sleep(10 * MIN)

    return { result: {} }
  }
  await $.session.start(START)

  await $.prompt.submit(typed('delegate'))
  await $.turn.start({ text: 'delegate', turnId: 't1' })
  await clock.advance(30_000)
  await $.turn.start({ text: 'ask the person', turnId: 'a1', agentId: 'A' })
  await clock.advance(30_000)
  const asking = $.tool.call(question('A'))
  await clock.advance(10 * MIN)
  await asking
  await clock.advance(30_000)
  await $.turn.complete(done('a1', 11 * MIN, usage(1, 100, 1_000, 0), 'A'))
  await clock.advance(30_000)
  await $.turn.complete(done('t1', 12 * MIN, usage(1, 100, 1_000, 0)))

  expect(notices()[0]).toContain('Task     2m 00s AI time')
})

// ---- A7: the code loaded anew mid-session

test('a reload during a main turn counts the time before and after it once', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(2 * MIN)
  await $.session.start(START)
  await clock.advance(3 * MIN)
  await $.turn.complete(done('t1', 5 * MIN, usage(1, 100, 1_000, 0)))
  expect(notices()[0]).toContain('Task     5m 00s AI time')
  expect(tasks()[0]?.aiMs).toBe(5 * MIN)

  await clock.advance(10 * MIN) // nobody is working
  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  await clock.advance(MIN)
  await $.turn.complete(done('t2', MIN, usage(1, 100, 1_000, 0)))

  expect(notices()[2]).toContain('Task     1m 00s AI time')
  expect(notices()[3]).toContain('Session  6m 00s AI time')
  expect(notices()[3]).toContain('· 2 tasks')
})

test('a subagent in flight across a reload is still added to the task it began in', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'A' })
  await clock.advance(50_000)
  await $.turn.complete(done('t1', MIN, usage(10, 100, 1_000, 0)))
  await clock.advance(2 * MIN)
  await $.session.start(START) // reload, the subagent still at work
  await clock.advance(MIN)

  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  await clock.advance(MIN)
  await $.turn.complete(done('t2', MIN, usage(30, 300, 3_000, 0)))
  // the time until the reload is kept: 1 minute of the main loop, 2 of the subagent alone
  expect(notices()[3]).toContain('Session  4m 00s AI time')

  await clock.advance(MIN)
  await $.turn.complete(done('a1', 5 * MIN + 50_000, usage(20, 200, 2_000, 0), 'A'))

  const [first, second] = byStart(tasks())
  expect(first).toMatchObject({ prompt: 'first', agentRuns: 1, tokens: { input: 30, output: 300, cacheRead: 3_000, cacheWrite: 0 } })
  expect(second).toMatchObject({ prompt: 'second', agentRuns: 0, tokens: { input: 30, output: 300, cacheRead: 3_000, cacheWrite: 0 } })

  await $.prompt.submit(typed('third'))
  await $.turn.start({ text: 'third', turnId: 't3' })
  await clock.advance(MIN)
  await $.turn.complete(done('t3', MIN, usage(40, 400, 4_000, 0)))
  expect(notices()[5]).toContain('11.1k tokens (in 100 · out 1.0k · cache read 10.0k · cache write 0) · 1 subagent run · 3 tasks')
})

// ---- the sums

test('over a long mixed session the recorded tasks add up to the session row, in tokens and in cost', async ($, on) => {
  const { clock, world, files, notices, tasks } = host(on)
  world.tool = async () => {
    await clock.sleep(5 * MIN)

    return { result: {} }
  }
  await $.session.start(START)
  // small figures, so the session row spells every count out
  const fed: Counts[] = []
  const used = (n: number, model?: string) => {
    const u = usage(n, 2 * n, 3 * n, n, model)
    fed.push({ input: n, output: 2 * n, cacheRead: 3 * n, cacheWrite: n })

    return u
  }

  // 1: a prompt, another typed over it and handed to it, a subagent that outlives it
  await $.prompt.submit(typed('one'))
  await $.turn.start({ text: 'one', turnId: 't1' })
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'A' })
  await clock.advance(10_000)
  await $.prompt.submit(typed(`also ${link('ABC-12')}`, 'composer', 't1'))
  await $.prompt.attachment(handed(`also ${link('ABC-12')}`))
  world.usd = 0.11
  await $.turn.complete(done('t1', 10_000, used(1)))
  await clock.advance(MIN)
  world.usd = 0.2

  // 2: begins while A works; A ends while the second task's turn runs
  await $.prompt.submit(typed('two'))
  await $.turn.start({ text: 'two', turnId: 't2' })
  await clock.advance(10_000)
  world.usd = 0.27
  await $.turn.complete(done('a1', MIN + 20_000, used(2, 'claude-haiku-5-5'), 'A'))
  await clock.advance(10_000)
  world.usd = 0.35
  await $.turn.complete(done('t2', 20_000, used(3)))

  // 3: a command's fork at idle, and the wake-up it brings
  world.agentId = 'F1'
  await $.agent.spawn(forked('side task'))
  await $.turn.start({ text: 'side task', turnId: 'f1', agentId: 'F1' })
  await clock.advance(10_000)
  world.usd = 0.5
  await $.turn.complete(done('f1', 10_000, used(4), 'F1'))
  await $.prompt.submit(typed('<task-notification>F1</task-notification>', 'task-notification'))
  await $.turn.start({ text: '<task-notification>F1</task-notification>', turnId: 't3' })
  await clock.advance(10_000)
  world.usd = 0.55
  await $.turn.complete(done('t3', 10_000, used(5)))

  // 4: a question, with a subagent beside it, and the subagent's report at idle
  await $.prompt.submit(typed('four'))
  await $.turn.start({ text: 'four', turnId: 't4' })
  await $.turn.start({ text: 'beside', turnId: 'b1', agentId: 'B' })
  const asking = $.tool.call(question())
  await clock.advance(2 * MIN)
  world.usd = 0.6
  await $.turn.complete(done('b1', 2 * MIN, used(6), 'B'))
  await clock.advance(3 * MIN)
  await asking
  world.usd = 0.7
  await $.turn.complete(done('t4', 5 * MIN, used(7)))
  await $.prompt.submit(typed(handBack('B'), 'peer'))
  await $.turn.start({ text: handBack('B'), turnId: 't5' })
  await clock.advance(10_000)
  world.usd = 0.72
  await $.turn.complete(done('t5', 10_000, used(8)))

  // 5: stopped before a response, at a fraction of a cent
  await $.prompt.submit(typed('five'))
  await $.turn.start({ text: 'five', turnId: 't6' })
  await clock.advance(1_000)
  world.usd = 0.723
  await $.turn.complete({ answer: '', durationMs: 1_000, isAborted: true, turnId: 't6', reason: 'aborted' })

  // 6: a last one
  await clock.advance(MIN)
  world.usd = 0.8
  await $.prompt.submit(typed('six'))
  await $.turn.start({ text: 'six', turnId: 't7' })
  await clock.advance(10_000)
  world.usd = 0.9
  await $.turn.complete(done('t7', 10_000, used(9)))

  const all = byStart(tasks())
  expect(all.map(task => task.n)).toEqual([1, 2, 3, 4, 6])
  const whole = sum(fed)
  expect(sum(all.map(task => task.tokens))).toEqual(whole)
  expect(cents(all.reduce((a, task) => a + (task.usd ?? 0), 0))).toBe(0.9)
  expect(all.map(task => task.agentRuns)).toEqual([1, 0, 1, 1, 0])

  const total = whole.input + whole.output + whole.cacheRead + whole.cacheWrite
  const row = notices().at(-1) ?? ''
  expect(row).toContain(
    `${total} tokens (in ${whole.input} · out ${whole.output} · cache read ${whole.cacheRead} · cache write ${whole.cacheWrite}) · 3 subagent runs · 6 tasks · ≈$0.90`,
  )
  const month = files.days(monthFile())[0]
  expect(month?.total.tokens).toEqual(whole)
  expect(month?.total.tasks).toBe(5)
  expect(cents(month?.total.usd ?? 0)).toBe(0.9)
})
