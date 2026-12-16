import { expect, test } from 'claude-code/testing'

import { HEADLESS, MIN, NOW, START, dayFile, done, host, typed, usage } from './kit'

// The two rows the mod prints after an answer.

test('the notice counts the task: the main loop and its subagent, tokens, AI time and cost', async ($, on) => {
  const { clock, world, notices } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('build it'))
  await $.turn.start({ text: 'build it', turnId: 't1' })
  await clock.advance(MIN)
  await $.turn.start({ text: 'look around', turnId: 'a1', agentId: 'A' })
  await clock.advance(MIN)
  await $.turn.complete(done('a1', MIN, usage(100, 400, 20_000, 1_500), 'A'))
  expect(notices()).toEqual([]) // a subagent's end writes nothing
  await clock.advance(2 * MIN + 12_000)
  world.usd = 2.314
  await $.turn.complete(done('t1', 4 * MIN + 12_000, usage(3_000, 12_000, 1_170_000, 36_700)))

  expect(notices()).toEqual([
    'Task     4m 12s AI time · 1.24M tokens (in 3.1k · out 12.4k · cache read 1.19M · cache write 38.2k) · 1 subagent run · ≈$2.31',
    'Session  4m 12s AI time · 1.24M tokens (in 3.1k · out 12.4k · cache read 1.19M · cache write 38.2k) · 1 subagent run · 1 task · ≈$2.31',
  ])
})

test('each prompt starts the task from zero; the session adds up, without the time spent waiting for the prompt', async ($, on) => {
  const { clock, world, notices } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(30_000)
  world.usd = 0.5
  await $.turn.complete(done('t1', 30_000, usage(10, 200, 5_000, 300)))

  await clock.advance(45 * MIN) // the person is away

  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  await clock.advance(90_000)
  world.usd = 0.75
  await $.turn.complete(done('t2', 90_000, usage(20, 800, 9_000, 0)))

  expect(notices().slice(2)).toEqual([
    'Task     1m 30s AI time · 9.8k tokens (in 20 · out 800 · cache read 9.0k · cache write 0) · ≈$0.25',
    'Session  2m 00s AI time · 15.3k tokens (in 30 · out 1.0k · cache read 14.0k · cache write 300) · 2 tasks · ≈$0.75',
  ])
})

test('a turn a background task\'s notification wakes adds to the task the prompt began', async ($, on) => {
  const { clock, notices } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('run the agents'))
  await $.turn.start({ text: 'run the agents', turnId: 't1' })
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))
  await clock.advance(5 * MIN)
  await $.prompt.submit(typed('<task-notification>agent A is done</task-notification>', 'task-notification'))
  await $.turn.start({ text: '<task-notification>agent A is done</task-notification>', turnId: 't2' })
  await clock.advance(20_000)
  await $.turn.complete(done('t2', 20_000, usage(1, 100, 2_000, 0)))

  expect(notices()[2]).toContain('Task     30s AI time · 3.2k tokens')
  expect(notices()[3]).toContain('Session  30s AI time · 3.2k tokens')
  expect(notices()[3]).toContain('· 1 task')
})

test('a subagent still working after the main loop answered is AI time, counted once', async ($, on) => {
  const { clock, notices } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('start it in the background'))
  await $.turn.start({ text: 'start it in the background', turnId: 't1' })
  await clock.advance(10_000)
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'A' })
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))
  await clock.advance(3 * MIN) // main is idle, the subagent is not
  await $.turn.complete(done('a1', 3 * MIN + 10_000, usage(1, 100, 1_000, 0), 'A'))
  await clock.advance(10 * MIN) // nobody is working

  await $.turn.start({ text: '', turnId: 't2' })
  await clock.advance(5_000)
  await $.turn.complete(done('t2', 5_000, usage(1, 100, 1_000, 0)))

  // 20 s with main, 3 min of the subagent alone, 5 s of the continuation
  expect(notices()[2]).toContain('Task     3m 25s AI time')
  expect(notices()[3]).toContain('Session  3m 25s AI time')
})

const question = () => ({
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
})

test('a question waiting for the person is not AI time', async ($, on) => {
  const { clock, world, notices } = host(on)
  world.tool = async () => {
    await clock.sleep(20 * MIN)

    return { result: {} }
  }
  await $.session.start(START)

  await $.prompt.submit(typed('ask me'))
  await $.turn.start({ text: 'ask me', turnId: 't1' })
  await clock.advance(30_000)
  const asking = $.tool.call(question())
  await clock.advance(20 * MIN)
  await asking
  await clock.advance(30_000)
  await $.turn.complete(done('t1', 21 * MIN, usage(1, 100, 1_000, 0)))

  expect(notices()[0]).toContain('Task     1m 00s AI time')
  expect(notices()[1]).toContain('Session  1m 00s AI time')
})

test('a question put up while no turn runs takes no AI time back', async ($, on) => {
  const { clock, world, notices } = host(on)
  world.tool = async () => {
    await clock.sleep(20 * MIN)

    return { result: {} }
  }
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(30_000)
  await $.turn.complete(done('t1', 30_000, usage(1, 100, 1_000, 0)))

  // a mod asks the person something between two prompts: nothing was working
  const asking = $.tool.call(question())
  await clock.advance(20 * MIN)
  await asking

  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  await clock.advance(30_000)
  await $.turn.complete(done('t2', 30_000, usage(1, 100, 1_000, 0)))

  expect(notices()[2]).toContain('Task     30s AI time')
  expect(notices()[3]).toContain('Session  1m 00s AI time')
})

test('/clear starts the session from zero', async ($, on) => {
  const { clock, world, notices } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('before'))
  await $.turn.start({ text: 'before', turnId: 't1' })
  await clock.advance(MIN)
  world.usd = 3
  await $.turn.complete(done('t1', MIN, usage(500, 5_000, 90_000, 4_000)))

  await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
  world.usd = 0 // the engine starts its own total over too

  await $.prompt.submit(typed('after'))
  await $.turn.start({ text: 'after', turnId: 't2' })
  await clock.advance(5_000)
  world.usd = 0.04
  await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))

  expect(notices().slice(2)).toEqual([
    'Task     5s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45) · ≈$0.04',
    'Session  5s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45) · 1 task · ≈$0.04',
  ])
})

test('a resumed session, whose /cost carries its earlier total, still counts from zero', async ($, on) => {
  const { clock, world, notices } = host(on)
  world.usd = 40
  await $.session.start(START)

  await $.prompt.submit(typed('carry on'))
  await $.turn.start({ text: 'carry on', turnId: 't1' })
  await clock.advance(5_000)
  world.usd = 40.5
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(notices()[0]).toContain('· ≈$0.50')
  expect(notices()[1]).toContain('· 1 task · ≈$0.50')
})

test('a prompt refused on the way in begins no task', async ($, on) => {
  const { clock, notices } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))
  await $.prompt.submit(typed('refuse me'))
  await $.turn.start({ text: '', turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(notices()[2]).toContain('Task     20s AI time · 2.2k tokens')
  expect(notices()[3]).toContain('· 1 task')
})

test('a prompt refused on the way in leaves an earlier queued prompt armed', async ($, on) => {
  const { clock, notices } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  // typed while the first turn runs: it waits for a turn of its own
  await $.prompt.submit(typed('second, queued', 'composer', 't1'))
  await $.prompt.submit(typed('refuse me', 'composer', 't1'))
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))

  await $.turn.start({ text: 'second, queued', turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(notices()[2]).toContain('Task     10s AI time · 1.1k tokens')
  expect(notices()[3]).toContain('· 2 tasks')
})

test('another session\'s message delivered into a running turn begins no task', async ($, on) => {
  const { clock, notices } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(10_000)
  await $.prompt.submit(typed('a note from another session', 'peer', 't1'))
  await $.turn.complete(done('t1', 10_000, usage(1, 100, 1_000, 0)))

  await $.prompt.submit(typed('<task-notification>done</task-notification>', 'task-notification'))
  await $.turn.start({ text: '', turnId: 't2' })
  await clock.advance(10_000)
  await $.turn.complete(done('t2', 10_000, usage(1, 100, 1_000, 0)))

  expect(notices()[2]).toContain('Task     20s AI time · 2.2k tokens')
  expect(notices()[3]).toContain('· 1 task')
})

test('a turn whose start was not heard takes the engine\'s duration', async ($, on) => {
  const { notices, tasks } = host(on)

  // the mod loaded while the turn ran: no session.start, no turn.start
  await $.turn.complete(done('t0', 42_000, usage(5, 50, 900, 45)))

  expect(notices()).toEqual([
    'Task     42s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45)',
    'Session  42s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45) · 1 task',
  ])
  // and it is recorded as begun when the engine says the turn began
  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ start: NOW - 42_000, end: NOW, aiMs: 42_000, originKind: '', usd: null })
})

test('a turn that spent nothing writes nothing, and a run nobody reads prints nothing', async ($, on) => {
  const { clock, files, notices, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('stopped at once'))
  await $.turn.start({ text: 'stopped at once', turnId: 't1' })
  await clock.advance(2_000)
  await $.turn.complete({ answer: '', durationMs: 2_000, isAborted: true, turnId: 't1', reason: 'aborted' })
  expect(notices()).toEqual([])
  expect(files.paths()).toEqual([])

  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('headless', 'sdk'))
  await $.turn.start({ text: 'headless', turnId: 't2' })
  await clock.advance(2_000)
  await $.turn.complete(done('t2', 2_000, usage(5, 50, 900, 45)))
  expect(notices()).toEqual([])
  // it is counted in the statistics all the same
  expect(tasks().map(task => task.origin)).toEqual(['headless'])
})

test('a session an app draws prints the rows, though nobody is at a terminal', async ($, on) => {
  const { clock, world, notices, tasks } = host(on)
  world.surfaces = ['desktop']
  await $.session.start(HEADLESS)

  await $.prompt.submit(typed('from the app', 'sdk'))
  await $.turn.start({ text: 'from the app', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(notices()).toEqual([
    'Task     5s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45) · ≈$0.00',
    'Session  5s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45) · 1 task · ≈$0.00',
  ])
  expect(tasks()[0]).toMatchObject({ origin: 'desktop app', mode: 'headless', surfaces: ['desktop'] })
})

test('where the host keeps no cost, the rows and the record go without one', async ($, on) => {
  const { clock, world, files, notices, tasks } = host(on)
  world.usd = null
  await $.session.start(START)

  await $.prompt.submit(typed('no ledger'))
  await $.turn.start({ text: 'no ledger', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(notices()[0]).toBe('Task     5s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45)')
  expect(tasks()[0]?.usd).toBeNull()
  expect(files.read(dayFile())).toContain('| 5s | — |')
})
