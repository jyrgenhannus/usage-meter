import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { EMPTY } from '../hooks/meter'
import {
  HEADLESS,
  HOME,
  MIN,
  NOW,
  SESSION,
  START,
  WORK,
  copyOf,
  dayFile,
  done,
  forked,
  handed,
  host,
  spawned,
  standing,
  typed,
  usage,
} from './kit'
import type { HostOptions } from './kit'

// The mod's contract with the engine beneath it: what it keeps in `$.state` across
// versions, how long an answer waits for the statistics, what it caches, how its writes
// queue, and that nothing failing beneath it changes what a caller is answered.

const LABEL = 'usage-meter statistics'

// Whether a promise has settled yet, read after the clock has moved.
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

// The variables the mod reads, every one of them: a test that refuses them all, or counts
// how often each is read.
const NAMES = [
  'USAGE_METER_DIR',
  'CLAUDE_CONFIG_DIR',
  'HOME',
  'USERPROFILE',
  'USAGE_METER_PROMPT_CHARS',
  'USAGE_METER_JIRA_PROJECTS',
  'USAGE_METER_JOB',
  'XPC_SERVICE_NAME',
  'CLAUDE_CODE_ENTRYPOINT',
  'USAGE_METER_USER',
  'USER',
  'USERNAME',
]

// A refusal list that also counts the reads it is asked about: the kit asks it once for
// every `$.env.get`.
class Counted extends Set<string> {
  readonly reads = new Map<string, number>()

  override has(name: string): boolean {
    this.reads.set(name, (this.reads.get(name) ?? 0) + 1)

    return super.has(name)
  }
}

// ---- C1: what an earlier version kept in `$.state`

// 0.1.0's meter, as its own tests stored it.
const METER_1 = { shape: 'meter-1', value: { tasks: 7, isArmed: true, busyMs: 9 * MIN } }

// 0.2.0's meter: a session seven tasks in, nine minutes busy, a turn of its own still open.
// It has none of the fields 0.3.0 added (sideSince, adrift, home, strays, agents, fork) and
// keeps where a task ran under `began.at`.
const METER_2 = {
  shape: 'meter-2',
  value: {
    tasks: 7,
    armed: null,
    isInteractive: true,
    session: {
      counts: { input: 70, output: 700, cacheRead: 7_000, cacheWrite: 0 },
      agentRuns: 2,
      waitMs: 0,
      busyAtStart: 0,
      usdAtStart: 0,
    },
    task: {
      counts: { input: 10, output: 100, cacheRead: 1_000, cacheWrite: 0 },
      agentRuns: 0,
      waitMs: 0,
      busyAtStart: 8 * MIN,
      usdAtStart: 0,
    },
    began: {
      session: SESSION,
      start: NOW - 10 * MIN,
      prompt: null,
      at: { project: '~/work/app', branch: 'main' },
    },
    byModel: {},
    writeKeys: [],
    readKeys: [],
    projects: [],
    carry: null,
    open: { old: NOW - MIN },
    mainOpen: ['old'],
    busySince: NOW - MIN,
    busyMs: 9 * MIN,
  },
}

// One task of five seconds, from the session's start.
async function oneTask($: Engine, clock: ReturnType<typeof host>['clock']) {
  await $.session.start(START)
  await $.prompt.submit(typed('after the update'))
  await $.turn.start({ text: 'after the update', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
}

const FRESH_ROW = 'Session  5s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45) · 1 task · ≈$0.00'

for (const [what, old] of [
  ['0.1.0 left', METER_1],
  ['0.2.0 left', METER_2],
  ['with no shape tag', METER_2.value],
] as const) {
  test(`a meter ${what} standing in the session is not read as this version's: the session counts from zero`, async ($, on) => {
    const { clock, notices, tasks } = host(on)
    // the value really stands at its version, so the mod's first write is conditioned on it
    const held = standing(on, old)
    await oneTask($, clock)

    expect(notices()[1]).toBe(FRESH_ROW)
    expect(tasks()).toHaveLength(1)
    expect(tasks()[0]).toMatchObject({ n: 1, aiMs: 5_000, agentRuns: 0 })
    // and what stands now is this version's own
    expect((held.value as { shape: string }).shape).toBe('meter-3')
  })
}

test('a meter of this version left standing in the session is counted on', async ($, on) => {
  const { clock, notices, tasks } = host(on)
  standing(on, { shape: 'meter-3', value: { ...EMPTY, tasks: 7, busyMs: 9 * MIN } })
  await oneTask($, clock)

  expect(notices()[1]).toContain('Session  9m 05s AI time')
  expect(notices()[1]).toContain('· 8 tasks')
  expect(tasks()[0]).toMatchObject({ n: 8, aiMs: 5_000 })
})

// ---- C2: the hold on an answer, and a headless run's exit

for (const [mode, start, kind] of [
  ['headless', HEADLESS, 'sdk'],
  ['interactive', START, 'composer'],
] as const) {
  test(`${mode}: an answer waits 3 s for a slow disk at most, the exit is held for the write, and the record lands when the disk answers`, async ($, on) => {
    const { clock, world, files, tasks } = host(on)
    // the disk's first answer takes ten seconds
    let isFirst = true
    files.state.before = async () => {
      if (!isFirst) return
      isFirst = false
      await clock.sleep(10_000)
    }
    await $.session.start(start)
    await $.prompt.submit(typed('go', kind))
    await $.turn.start({ text: 'go', turnId: 't1' })
    await clock.advance(5_000)
    const answering = $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
    const answer = watched(answering)

    await clock.advance(2_999)
    expect(answer.isDone).toBe(false)
    // the exit is held for the write before the answer is let go, not after
    expect(world.waitLabels).toEqual([LABEL])

    await clock.advance(1)
    expect(answer.isDone).toBe(true)
    expect(await answering).toEqual({ text: 'ok' })
    expect(tasks()).toEqual([])

    await clock.advance(7_000)
    expect(tasks()).toHaveLength(1)
    expect(tasks()[0]).toMatchObject({ mode, aiMs: 5_000, prompt: 'go' })
    expect(world.waitLabels).toEqual([LABEL])
  })
}

test('an answer waits 3 s at most though finding the working copy is what is slow', async ($, on) => {
  const { clock, world, tasks } = host(on)
  // the kit answers `$.vcs.detect` with `world.copy`: a promise there answers late (a large repository, a slow mount)
  world.copy = clock.sleep(10_000).then(() => copyOf(WORK, 'feature/slow')) as never
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('go', 'sdk'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  const answering = $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
  const answer = watched(answering)

  await clock.advance(3_000)
  expect(answer.isDone).toBe(true)
  expect(world.waitLabels).toEqual([LABEL])
  expect(tasks()).toEqual([])

  await clock.advance(7_000)
  expect(tasks()).toMatchObject([{ branch: 'feature/slow', prompt: 'go' }])
})

test('an answer whose write is quick is let go with the record written', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('go', 'sdk'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()).toHaveLength(1)
  expect(world.waits).toBe(1)
})

test('headless: as the next task begins with a subagent of the last still at work, the exit is held for the last task\'s closing record', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('first', 'sdk'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await $.agent.spawn(spawned('long job', { background: true }))
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'agent-1' })
  await clock.advance(5_000)
  world.usd = 0.25
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
  expect(world.waitLabels).toEqual([LABEL])

  await clock.advance(MIN)
  world.usd = 0.5
  await $.prompt.submit(typed('second', 'sdk'))
  await $.turn.start({ text: 'second', turnId: 't2' })

  // the first task's snapshot as the second begins, held for like any other write
  expect(world.waitLabels).toEqual([LABEL, LABEL])
  // the turn is not held for it: it lands as the disk answers
  await clock.advance(0)
  expect(tasks()).toMatchObject([{ prompt: 'first', usd: 0.5, end: NOW + 5_000 + MIN }])
})

test('headless: a subagent\'s end after its task has given way waits 3 s at most for its record, and holds the exit until it is amended', async ($, on) => {
  const { clock, world, files, tasks } = host(on)
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('first', 'sdk'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await $.agent.spawn(spawned('long job', { background: true }))
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'agent-1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
  await $.prompt.submit(typed('second', 'sdk'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  await clock.advance(5_000)
  await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))
  const waits = world.waits

  // the disk's next answer takes ten seconds
  let isFirst = true
  files.state.before = async () => {
    if (!isFirst) return
    isFirst = false
    await clock.sleep(10_000)
  }
  const ending = $.turn.complete(done('a1', 10_000, usage(100, 1_000, 10_000, 0), 'agent-1'))
  const ended = watched(ending)
  await clock.advance(2_999)
  expect(ended.isDone).toBe(false)
  expect(world.waits).toBeGreaterThan(waits)
  await clock.advance(1)
  expect(ended.isDone).toBe(true)
  expect(await ending).toEqual({ text: 'ok' })

  await clock.advance(7_000)
  const first = tasks().find(t => t.prompt === 'first')
  expect(first).toMatchObject({ agentRuns: 1, tokens: { input: 105, output: 1_050, cacheRead: 10_900, cacheWrite: 45 } })
})

// ---- C3: settings cached only when every read went through

test('a variable whose read was refused at the first task is read again at the next', async ($, on) => {
  const { clock, world, files } = host(on, {
    env: { HOME, USAGE_METER_DIR: '/Users/dev/stats', USAGE_METER_PROMPT_CHARS: '40' },
  })
  world.refusedEnv.add('USAGE_METER_DIR')
  world.refusedEnv.add('USAGE_METER_PROMPT_CHARS')
  await $.session.start(START)
  await $.prompt.submit(typed('first'))
  await $.turn.start({ text: 'first', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  // unread, the folder is the default one and no excerpt is kept
  expect(files.tasks(dayFile())).toMatchObject([{ prompt: '' }])

  world.refusedEnv.clear()
  await $.prompt.submit(typed('second'))
  await $.turn.start({ text: 'second', turnId: 't2' })
  await clock.advance(5_000)
  await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))

  expect(files.tasks(dayFile(NOW, '/Users/dev/stats'))).toMatchObject([{ prompt: 'second' }])
  expect(files.tasks(dayFile())).toHaveLength(1)
})

test('with every read answered, the environment is read once for the whole session', async ($, on) => {
  const { clock, world } = host(on, { env: { HOME, USAGE_METER_DIR: '/Users/dev/stats' } })
  const counted = new Counted()
  world.refusedEnv = counted
  await $.session.start(START)
  for (const turnId of ['t1', 't2', 't3']) {
    await $.prompt.submit(typed(`go ${turnId}`))
    await $.turn.start({ text: `go ${turnId}`, turnId })
    await clock.advance(5_000)
    await $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
  }

  expect(Object.fromEntries(counted.reads)).toEqual(Object.fromEntries(NAMES.map(name => [name, 1])))
})

test('a refused read is not cached: each task reads again until every read goes through', async ($, on) => {
  const { clock, world } = host(on)
  const counted = new Counted()
  counted.add('USAGE_METER_JOB')
  world.refusedEnv = counted
  await $.session.start(START)
  for (const turnId of ['t1', 't2']) {
    await $.prompt.submit(typed(`go ${turnId}`))
    await $.turn.start({ text: `go ${turnId}`, turnId })
    await clock.advance(5_000)
    await $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
  }
  const refusedReads = counted.reads.get('USAGE_METER_JOB') ?? 0
  // at least one read for each prompt and each record
  expect(refusedReads).toBeGreaterThanOrEqual(4)

  counted.delete('USAGE_METER_JOB')
  for (const turnId of ['t3', 't4']) {
    await $.prompt.submit(typed(`go ${turnId}`))
    await $.turn.start({ text: `go ${turnId}`, turnId })
    await clock.advance(5_000)
    await $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
  }
  // read once more, then kept
  expect(counted.reads.get('USAGE_METER_JOB')).toBe(refusedReads + 1)
})

// ---- C4: one write at a time, and none stuck for good

async function task(
  $: Engine,
  clock: ReturnType<typeof host>['clock'],
  turnId: string,
): Promise<{ isDone: boolean; answering: Promise<unknown> }> {
  await $.prompt.submit(typed(`go ${turnId}`))
  await $.turn.start({ text: `go ${turnId}`, turnId })
  await clock.advance(5_000)
  const answering = $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
  const seen = watched(answering)
  // let what needs no clock settle
  await clock.advance(0)

  return {
    get isDone() {
      return seen.isDone
    },
    answering,
  }
}

test('a write that never settles stops the later records for 30 s at most, and no later answer waits for it', async ($, on) => {
  const { clock, files, tasks } = host(on)
  // the disk's first call never answers
  let isFirst = true
  files.state.before = async () => {
    if (!isFirst) return
    isFirst = false
    await new Promise<void>(() => undefined)
  }
  await $.session.start(START)

  const first = await task($, clock, 't1')
  expect(first.isDone).toBe(false)
  await clock.advance(3_000)
  expect(first.isDone).toBe(true) // the hold, and no more

  // the first write is still out: the next answers are not held at all
  const second = await task($, clock, 't2')
  expect(second.isDone).toBe(true)
  const third = await task($, clock, 't3')
  expect(third.isDone).toBe(true)
  expect(tasks()).toEqual([])

  await clock.advance(30_000)
  expect(tasks().map(t => t.prompt)).toEqual(['go t2', 'go t3'])
})

test('while an earlier write is out, an answer whose record is slow to gather waits 3 s at most', async ($, on) => {
  const { clock, world, files, tasks } = host(on)
  let isFirst = true
  files.state.before = async () => {
    if (!isFirst) return
    isFirst = false
    await new Promise<void>(() => undefined)
  }
  await $.session.start(START)
  const first = await task($, clock, 't1')
  await clock.advance(3_000)
  expect(first.isDone).toBe(true)

  // the working copy takes ten seconds to find from now on
  world.copy = clock.sleep(10_000).then(() => copyOf(WORK, 'feature/slow')) as never
  const second = await task($, clock, 't2')
  await clock.advance(2_999)
  expect(second.isDone).toBe(false)
  await clock.advance(1)
  expect(second.isDone).toBe(true)

  // queued once the working copy is found, and let past the stuck write 30 s after that
  await clock.advance(37_000)
  expect(tasks()).toMatchObject([{ prompt: 'go t2', branch: 'feature/slow' }])
})

test('writes go one at a time: a slow first write keeps the next one waiting until it lands', async ($, on) => {
  const { clock, files, tasks } = host(on)
  const order: string[] = []
  let isFirst = true
  files.state.before = async (op, path) => {
    if (op === 'fs.write' && path === dayFile()) order.push(String(files.tasks(dayFile()).length))
    if (!isFirst) return
    isFirst = false
    await clock.sleep(10_000)
  }
  await $.session.start(START)
  const first = await task($, clock, 't1')
  await clock.advance(3_000)
  expect(first.isDone).toBe(true)
  await task($, clock, 't2')
  expect(tasks()).toEqual([])

  await clock.advance(10_000)
  expect(tasks().map(t => t.prompt)).toEqual(['go t1', 'go t2'])
  // the second task's write began only once the first had landed
  expect(order).toEqual(['0', '1'])
})

// ---- C5: whatever fails beneath the mod, every caller is answered as the engine answered

type Failure = {
  name: string
  options?: HostOptions
  // switches the failure on, once the host stands
  arm: (kit: ReturnType<typeof host>, on: On) => void
  // what the record says where the disk still works; null where nothing can be written
  record: Record<string, unknown> | null
}

const ENV = { HOME, USER: 'dev', USAGE_METER_JIRA_PROJECTS: 'ABC' }

const FAILURES: Failure[] = [
  {
    name: 'nothing',
    arm: () => undefined,
    record: {
      usd: 0.5,
      project: '~/work/app',
      branch: 'feature/ABC-12',
      surfaces: ['terminal'],
      // the prompt's key, and the one typed over the turn and handed to it
      jira: ['ABC-12', 'ABC-13'],
      prompt: 'fix ABC-12 with [REDACTED]',
    },
  },
  {
    name: 'the disk',
    arm: kit => {
      kit.files.state.failure = 'EIO'
    },
    record: null,
  },
  { name: 'the store', options: { isStoreRefusing: true }, arm: () => undefined, record: { jira: ['ABC-12', 'ABC-13'] } },
  { name: 'session.usage', arm: kit => kit.world.refused.add('session.usage'), record: { usd: null } },
  {
    name: 'session.id',
    arm: kit => kit.world.refused.add('session.id'),
    // with no id there is no record to add the late subagent to: it is counted where it ended
    record: { session: '', id: `@${NOW}`, tokens: { input: 6, output: 60, cacheRead: 1_000, cacheWrite: 45 }, agentRuns: 1 },
  },
  {
    name: 'session.cwd',
    arm: kit => kit.world.refused.add('session.cwd'),
    record: { project: '(unknown)', branch: '' },
  },
  { name: 'session.redact', arm: kit => kit.world.refused.add('session.redact'), record: { prompt: '' } },
  { name: 'session.surfaces', arm: kit => kit.world.refused.add('session.surfaces'), record: { surfaces: [] } },
  { name: 'session.info', arm: kit => kit.world.refused.add('session.info'), record: { platform: 'unknown' } },
  { name: 'vcs.detect', arm: kit => kit.world.refused.add('vcs.detect'), record: { project: '~/work/app', branch: '' } },
  {
    name: 'every environment read but HOME',
    arm: kit => {
      for (const name of NAMES) if (name !== 'HOME') kit.world.refusedEnv.add(name)
    },
    // the excerpt's switch unread keeps no excerpt; the project, unnamed, is learned from the Jira call
    record: { prompt: '', user: '', jira: ['ABC-12', 'ABC-13'] },
  },
  {
    name: 'every environment read',
    arm: kit => {
      for (const name of NAMES) kit.world.refusedEnv.add(name)
    },
    // no home folder to put the statistics in
    record: null,
  },
  {
    name: '$.state',
    arm: (_, on) => {
      on('state.set', () => ({ deny: 'state.set refused' }) as never)
    },
    // the meter cannot be kept, so no task is ever begun to record
    record: null,
  },
]

const question = {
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
}

for (const failure of FAILURES) {
  test(`with ${failure.name} failing, every prompt, attachment, turn, tool call and spawn is answered as beneath the mod`, async ($, on) => {
    const kit = host(on, { env: ENV, ...failure.options })
    const { clock, world, files } = kit
    world.surfaces = ['terminal']
    world.copy = copyOf(WORK, 'feature/ABC-12')
    world.tool = async () => ({ result: { key: 'ABC-12', isDone: true } })
    failure.arm(kit, on)

    expect(await $.session.start(START)).toEqual({ cwd: WORK })
    // on two lines: a text passed on rewritten in any way would show
    const prompt = 'fix ABC-12\n  with secret-abc123'
    expect(await $.prompt.submit(typed(prompt))).toEqual({ text: prompt })
    expect(await $.turn.start({ text: prompt, turnId: 't1' })).toEqual({ turnId: 't1' })
    await clock.advance(10_000)

    // typed over the turn, and handed to it
    expect(await $.prompt.submit(typed('and ABC-13', 'composer', 't1'))).toEqual({ text: 'and ABC-13' })
    const attachment = handed('and ABC-13')
    expect(await $.prompt.attachment(attachment)).toEqual({ text: attachment.text })

    // a Jira call that changes the issue, and a question to the person
    expect(
      await $.tool.call({ tool: 'mcp__atlassian__editJiraIssue', issueIdOrKey: 'ABC-12' } as never),
    ).toEqual({ result: { key: 'ABC-12', isDone: true } })
    const asking = $.tool.call(question)
    await clock.advance(MIN)
    expect(await asking).toEqual({ result: { key: 'ABC-12', isDone: true } })

    // a subagent that ends inside the turn, and one that outlives the task
    expect(await $.agent.spawn(spawned('look around'))).toEqual({ model: 'claude-haiku-5-5', agentId: 'agent-1' })
    expect(await $.turn.start({ text: 'look around', turnId: 'a1', agentId: 'agent-1' })).toEqual({ turnId: 'a1' })
    world.agentId = 'agent-2'
    expect(await $.agent.spawn(spawned('long job', { background: true }))).toEqual({
      model: 'claude-haiku-5-5',
      agentId: 'agent-2',
    })
    expect(await $.turn.start({ text: 'long job', turnId: 'a2', agentId: 'agent-2' })).toEqual({ turnId: 'a2' })
    await clock.advance(10_000)
    expect(await $.turn.complete(done('a1', 10_000, usage(1, 10, 100, 0), 'agent-1'))).toEqual({ text: 'ok' })
    world.usd = 0.5
    expect(await $.turn.complete(done('t1', 20_000 + MIN, usage(5, 50, 900, 45)))).toEqual({ text: 'ok' })

    // the next prompt, its own command's fork, and the late subagent's end
    expect(await $.prompt.submit(typed('next one'))).toEqual({ text: 'next one' })
    expect(await $.turn.start({ text: 'next one', turnId: 't2' })).toEqual({ turnId: 't2' })
    await clock.advance(5_000)
    expect(await $.turn.complete(done('a2', 15_000, usage(2, 20, 200, 0), 'agent-2'))).toEqual({ text: 'ok' })
    world.usd = 0.75
    expect(await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))).toEqual({ text: 'ok' })
    world.agentId = 'agent-3'
    expect(await $.agent.spawn(forked('a side job'))).toEqual({ model: 'claude-haiku-5-5', agentId: 'agent-3' })
    expect(await $.turn.start({ text: 'a side job', turnId: 'f1', agentId: 'agent-3' })).toEqual({ turnId: 'f1' })
    await clock.advance(5_000)
    expect(await $.turn.complete(done('f1', 5_000, usage(1, 10, 100, 0), 'agent-3'))).toEqual({ text: 'ok' })

    // the rows are printed after each answer wherever the meter can be kept
    expect(kit.notices()).toHaveLength(failure.name === '$.state' ? 0 : 4)
    const day = files.tasks(dayFile())
    if (failure.name === 'the disk') expect(world.debug.some(row => row.startsWith('statistics not written: '))).toBe(true)
    if (failure.record === null) {
      expect(day).toEqual([])

      return
    }
    // the first task, as far as it could be known; the late subagent's run added to it
    const first = day.find(t => t.start === NOW)
    expect(first).toMatchObject({
      tokens: { input: 8, output: 80, cacheRead: 1_200, cacheWrite: 45 },
      agentRuns: 2,
      ...failure.record,
    })
    // the second, and the fork's own
    expect(day).toHaveLength(3)
  })
}
