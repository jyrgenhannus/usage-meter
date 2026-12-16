import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, ToolCallResult } from 'claude-code'

import { HEADLESS, HOME, MIN, START, WORK, copyOf, done, host, typed, usage } from './kit'

// What a task is about and where it came from, end to end through the hooks: the Jira
// tickets a record names, the origin it is filed under, and what of the prompt is kept.

const USED = usage(5, 50, 900, 45)

// One prompt and the main turn it begins, answered after five seconds.
async function asked($: Engine, clock: { advance: (ms: number) => Promise<unknown> }, text: string, turnId: string) {
  await $.prompt.submit(typed(text))
  await $.turn.start({ text, turnId })
  await clock.advance(5_000)
  await $.turn.complete(done(turnId, 5_000, USED))
}

// Every value the mod writes to `$.state`, as text, passed on to the kit's own state.
function stateWrites(on: On): string[] {
  const written: string[] = []
  on('state.set', (_, e, next) => {
    written.push(JSON.stringify(e.value))

    return next(e)
  })

  return written
}

// ---- D1: which spelling of a bare key counts

test('a learned project counts as Jira writes it, a project the environment names in any case', async ($, on) => {
  const { clock, tasks } = host(on, { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC' }, store: { 'jira-projects': ['DEMO'] } })
  await $.session.start(START)
  await asked($, clock, 'fix abc-12, demo-7 and DEMO-8', 't1')
  // /clear, so that the next task carries no ticket from this one
  await $.session.end({ reason: 'clear', sessionId: 'x', resume: { id: 'x' } })
  await asked($, clock, 'only demo-9 and Demo-10 here', 't2')

  expect(tasks().map(task => [task.jira, task.jiraFrom])).toEqual([
    [['ABC-12', 'DEMO-8'], 'prompt'],
    [[], ''],
  ])
})

test('a project learned from a Jira link is stored and makes a later prompt\'s bare key a ticket', async ($, on) => {
  const { clock, tasks, stored } = host(on)
  await $.session.start(START)
  await asked($, clock, 'see https://example.atlassian.net/browse/DEMO-7', 't1')
  expect(stored('jira-projects')).toEqual(['DEMO'])

  await $.session.end({ reason: 'clear', sessionId: 'x', resume: { id: 'x' } })
  await asked($, clock, 'and now DEMO-8, not demo-9', 't2')

  expect(tasks().map(task => [task.jira, task.jiraFrom])).toEqual([
    [['DEMO-7'], 'prompt'],
    [['DEMO-8'], 'prompt'],
  ])
})

test('a project learned from a Jira tool call is stored, added to what the store held, and used later', async ($, on) => {
  const { clock, tasks, stored } = host(on, { store: { 'jira-projects': ['OLD'] } })
  await $.session.start(START)
  await $.prompt.submit(typed('look it up'))
  await $.turn.start({ text: 'look it up', turnId: 't1' })
  await $.tool.call({ tool: 'mcp__atlassian__getJiraIssue', cloudId: 'c1', issueIdOrKey: 'QRS-3' } as never)
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))
  expect(stored('jira-projects')).toEqual(['OLD', 'QRS'])

  await $.session.end({ reason: 'clear', sessionId: 'x', resume: { id: 'x' } })
  await asked($, clock, 'carry on with QRS-4', 't2')

  expect(tasks().map(task => [task.jira, task.jiraFrom])).toEqual([
    [['QRS-3'], 'read'],
    [['QRS-4'], 'prompt'],
  ])
})

test('a key-shaped word that is no ticket teaches no project', async ($, on) => {
  const { clock, tasks, stored } = host(on)
  await $.session.start(START)
  await asked($, clock, 'UTF-8 and https://shop.example.com/browse/ITEM-42', 't1')

  expect(stored('jira-projects')).toBeUndefined()
  expect(tasks()[0]).toMatchObject({ jira: [], jiraFrom: '' })
})

test('the real ticket is found after more than 24 key-shaped words that are none', async ($, on) => {
  const { clock, tasks } = host(on, { store: { 'jira-projects': ['ABC'] } })
  await $.session.start(START)
  const noise = Array.from({ length: 40 }, (_, i) => `SHA-${i + 1}`).join(' ')
  await asked($, clock, `${noise} and then fix ABC-12`, 't1')

  expect(tasks()[0]).toMatchObject({ jira: ['ABC-12'], jiraFrom: 'prompt' })
})

test('a branch in small letters names a ticket of a project only learned', async ($, on) => {
  const { clock, world, tasks } = host(on, { store: { 'jira-projects': ['ABC'] } })
  world.copy = copyOf(WORK, 'abc-48-new-checkout')
  await $.session.start(START)
  await asked($, clock, 'carry on', 't1')

  expect(tasks()[0]).toMatchObject({ jira: ['ABC-48'], jiraFrom: 'branch' })
})

test('a branch of a project nobody named or taught names no ticket', async ($, on) => {
  const { clock, world, tasks } = host(on, { store: { 'jira-projects': ['ABC'] } })
  world.copy = copyOf(WORK, 'utf-8-names')
  await $.session.start(START)
  await asked($, clock, 'carry on', 't1')

  expect(tasks()[0]).toMatchObject({ jira: [], jiraFrom: '' })
})

// ---- D2: a Jira call's ticket, read or written

// One task with the given tool calls made by the main loop; its record's ticket.
async function called(
  $: Engine,
  on: On,
  calls: { input: Record<string, unknown> & { tool: string }; answer?: ToolCallResult }[],
) {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('work on the ticket'))
  await $.turn.start({ text: 'work on the ticket', turnId: 't1' })
  for (const call of calls) {
    world.tool = async () => call.answer ?? { result: {} }
    await $.tool.call(call.input as never)
  }
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))
  const task = tasks()[0]

  return [task?.jira, task?.jiraFrom]
}

test('a read by any server\'s name is a read', async ($, on) => {
  expect(
    await called($, on, [
      { input: { tool: 'mcp__atlassian__getJiraIssue', issueIdOrKey: 'ABC-1' } },
      { input: { tool: 'mcp__jira__jira_get_issue', issue_key: 'ABC-2' } },
      { input: { tool: 'mcp__jira__issue_read', issueKey: 'ABC-3' } },
    ]),
  ).toEqual([['ABC-1', 'ABC-2', 'ABC-3'], 'read'])
})

test('a generic read tool names its issue under inputs, as a read', async ($, on) => {
  expect(
    await called($, on, [
      { input: { tool: 'mcp__atlassian__executeRead', cloudId: 'c1', name: 'getIssue', inputs: { issueIdOrKey: 'ABC-5' } } },
    ]),
  ).toEqual([['ABC-5'], 'read'])
})

test('four reads say nothing, though they are four servers\' reads', async ($, on) => {
  expect(
    await called($, on, [
      { input: { tool: 'mcp__atlassian__getJiraIssue', issueIdOrKey: 'ABC-1' } },
      { input: { tool: 'mcp__jira__jira_get_issue', issue_key: 'ABC-2' } },
      { input: { tool: 'mcp__jira__issue_read', issueKey: 'ABC-3' } },
      { input: { tool: 'mcp__atlassian__executeRead', inputs: { issueIdOrKey: 'ABC-4' } } },
    ]),
  ).toEqual([[], ''])
})

test('a write by any server\'s name is a write, and wins over the reads', async ($, on) => {
  expect(
    await called($, on, [
      { input: { tool: 'mcp__atlassian__getJiraIssue', issueIdOrKey: 'ABC-1' } },
      { input: { tool: 'mcp__atlassian__editJiraIssue', issueIdOrKey: 'ABC-7' } },
      { input: { tool: 'mcp__jira__jira_update_issue', issue_key: 'ABC-8' } },
    ]),
  ).toEqual([['ABC-7', 'ABC-8'], 'write'])
})

test('a call the server says only looked is a read, whatever its name', async ($, on) => {
  expect(
    await called($, on, [
      { input: { tool: 'mcp__atlassian__editJiraIssue', issueIdOrKey: 'ABC-7' }, answer: { result: {}, isReadOnly: true } },
      { input: { tool: 'mcp__jira__jira_update_issue', issue_key: 'ABC-8' }, answer: { result: {}, isReadOnly: true } },
    ]),
  ).toEqual([['ABC-7', 'ABC-8'], 'read'])
})

test('a denied call and a call that failed name nothing', async ($, on) => {
  expect(
    await called($, on, [
      { input: { tool: 'mcp__atlassian__editJiraIssue', issueIdOrKey: 'ABC-7' }, answer: { deny: 'not allowed' } },
      { input: { tool: 'mcp__jira__jira_update_issue', issue_key: 'ABC-8' }, answer: { isError: true, result: 'no such issue', text: 'no such issue' } },
      { input: { tool: 'mcp__atlassian__getJiraIssue', issueIdOrKey: 'ABC-9' }, answer: { isError: true, result: undefined } },
    ]),
  ).toEqual([[], ''])
})

test('a denied call teaches no project', async ($, on) => {
  const { clock, world, stored } = host(on)
  world.tool = async () => ({ deny: 'not allowed' })
  await $.session.start(START)
  await $.prompt.submit(typed('try it'))
  await $.turn.start({ text: 'try it', turnId: 't1' })
  await $.tool.call({ tool: 'mcp__atlassian__editJiraIssue', issueIdOrKey: 'ZZZ-1' } as never)
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))

  expect(stored('jira-projects')).toBeUndefined()
})

test('a subagent\'s Jira call teaches the project and names no ticket', async ($, on) => {
  const { clock, tasks, stored } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('have a look'))
  await $.turn.start({ text: 'have a look', turnId: 't1' })
  await $.turn.start({ text: 'look', turnId: 'a1', agentId: 'A' })
  await $.tool.call({ tool: 'mcp__atlassian__editJiraIssue', issueIdOrKey: 'ABC-3', agentId: 'A' } as never)
  await $.tool.call({ tool: 'mcp__jira__jira_get_issue', issue_key: 'ABC-4', agentId: 'A' } as never)
  await $.turn.complete(done('a1', 1_000, USED, 'A'))
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))

  expect(tasks()[0]).toMatchObject({ jira: [], jiraFrom: '' })
  expect(stored('jira-projects')).toEqual(['ABC'])
})

// ---- D3: Jira links

test('every form of a Jira link names its ticket, on a Jira host alone', async ($, on) => {
  const { clock, tasks, stored } = host(on)
  await $.session.start(START)
  await asked(
    $,
    clock,
    [
      'https://example.atlassian.net/browse/ABC-1',
      'https://example.atlassian.net/jira/software/projects/BCD/issues/BCD-2',
      'https://example.atlassian.net/jira/software/c/projects/CDE/boards/3?selectedIssue=CDE-3',
      'https://jira.example.com/browse/def-4',
      'https://tracker.example.com/issues/?filter=1&selectedIssue=XYZ-5',
      'https://shop.example.com/browse/ITEM-6',
      'https://example.com/jira/browse/PATH-7',
    ].join(' and '),
    't1',
  )

  expect(tasks()[0]).toMatchObject({ jira: ['ABC-1', 'BCD-2', 'CDE-3', 'DEF-4'], jiraFrom: 'prompt' })
  expect(stored('jira-projects')).toEqual(['ABC', 'BCD', 'CDE', 'DEF'])
})

test('a tool\'s issue argument may be the issue\'s link', async ($, on) => {
  const { clock, tasks, stored } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('update it'))
  await $.turn.start({ text: 'update it', turnId: 't1' })
  await $.tool.call({ tool: 'mcp__atlassian__editJiraIssue', issueIdOrKey: 'https://example.atlassian.net/browse/abc-12' } as never)
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))

  expect(tasks()[0]).toMatchObject({ jira: ['ABC-12'], jiraFrom: 'write' })
  expect(stored('jira-projects')).toEqual(['ABC'])
})

test('a key followed by an underscore or a dot is still the key, in a link and bare', async ($, on) => {
  const { clock, tasks } = host(on, { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  await $.session.start(START)
  await asked($, clock, 'see https://example.atlassian.net/browse/DEMO-7. then abc-12_fix and ABC-13. but not ABC-14x', 't1')

  expect(tasks()[0]).toMatchObject({ jira: ['DEMO-7', 'ABC-12', 'ABC-13'], jiraFrom: 'prompt' })
})

// ---- D4: the origin

test('a task begun in a terminal that an app draws later keeps both surfaces, in every record of it', async ($, on) => {
  const { clock, world, tasks } = host(on)
  world.surfaces = ['terminal']
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.start({ text: 'in the background', turnId: 'a1', agentId: 'A' })
  world.surfaces = ['desktop'] // the terminal is closed and the app takes over
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))
  expect(tasks()[0]?.surfaces).toEqual(['terminal', 'desktop'])

  world.surfaces = [] // nothing draws the session when the subagent ends
  await clock.advance(MIN)
  await $.turn.complete(done('a1', MIN, USED, 'A'))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ surfaces: ['terminal', 'desktop'], origin: 'interactive', agentRuns: 1 })
})

test('a launchd job\'s run that an app drew at the task\'s start is not scheduled, though the app has gone', async ($, on) => {
  const { clock, world, tasks } = host(on, { env: { HOME, XPC_SERVICE_NAME: 'com.example.nightly' } })
  world.surfaces = ['desktop']
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('the nightly prompt', 'sdk'))
  await $.turn.start({ text: 'the nightly prompt', turnId: 't1' })
  world.surfaces = []
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))

  expect(tasks()[0]).toMatchObject({ origin: 'desktop app', job: '', isScheduled: false, surfaces: ['desktop'] })
})

test('a launchd label makes a task scheduled only when its prompt came from the host, or was not heard', async ($, on) => {
  const { clock, tasks } = host(on, { env: { HOME, XPC_SERVICE_NAME: 'com.example.nightly' } })
  await $.session.start(HEADLESS)
  // no prompt heard: the first turn begins a task of an unknown prompt
  await $.turn.start({ text: 'unheard', turnId: 't0' })
  await clock.advance(5_000)
  await $.turn.complete(done('t0', 5_000, USED))
  const prompts = [
    typed('nightly', 'sdk'),
    typed('from the phone', 'bridge'),
    { text: 'from the chat', wait: false, origin: { kind: 'channel', server: 'team-chat' } } as const,
    typed('typed at a terminal', 'composer'),
  ]
  for (const [i, prompt] of prompts.entries()) {
    await $.prompt.submit(prompt)
    await $.turn.start({ text: prompt.text, turnId: `t${i + 1}` })
    await clock.advance(5_000)
    await $.turn.complete(done(`t${i + 1}`, 5_000, USED))
  }

  expect(tasks().map(task => [task.originKind, task.origin, task.job, task.isScheduled])).toEqual([
    ['', 'scheduled · com.example.nightly', 'com.example.nightly', true],
    ['sdk', 'scheduled · com.example.nightly', 'com.example.nightly', true],
    ['bridge', 'remote control', '', false],
    ['channel', 'channel · team-chat', '', false],
    ['composer', 'interactive', '', false],
  ])
})

test('USAGE_METER_JOB wins over the prompt\'s kind, a person at the terminal and launchd\'s label', async ($, on) => {
  const { clock, world, tasks } = host(on, {
    env: { HOME, USAGE_METER_JOB: 'weekly-report', XPC_SERVICE_NAME: 'com.example.nightly' },
  })
  world.surfaces = ['terminal']
  await $.session.start(START)
  await asked($, clock, 'by hand', 't1')

  expect(tasks()[0]).toMatchObject({ origin: 'scheduled · weekly-report', job: 'weekly-report', isScheduled: true })
})

// ---- D5: what of the prompt is kept

const SECRET = 'secret-4b7f19aa'
const LATE = 'zebra-crossing-paragraph' // a phrase well past the excerpt

test('the session\'s state holds the masked excerpt alone: no credential and nothing past the excerpt', async ($, on) => {
  const written = stateWrites(on)
  const { clock, tasks } = host(on)
  await $.session.start(START)
  const text = `deploy with ${SECRET} now ${'word '.repeat(40)} ${LATE}`
  await $.prompt.submit(typed(text))
  const armed = written.join('\n')
  expect(armed).toContain('deploy with [REDACTED] now word')
  expect(armed).not.toContain(SECRET)
  expect(armed).not.toContain(LATE)

  await $.turn.start({ text, turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))
  const all = written.join('\n')
  expect(all).not.toContain(SECRET)
  expect(all).not.toContain(LATE)
  expect(tasks()[0]?.prompt).toStartWith('deploy with [REDACTED] now')
})

test('a credential shaped like a key is not kept in the session\'s state either', async ($, on) => {
  const written = stateWrites(on)
  const { clock } = host(on)
  await $.session.start(START)
  // a credential the mask hides, which a key-shaped word's pattern also matches
  const text = 'log in with secret-20261216 please'
  await $.prompt.submit(typed(text))
  await $.turn.start({ text, turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))

  expect(written.join('\n')).not.toContain('secret-20261216')
})

test('the mask is asked for the first 20,000 characters of a prompt, all that is read for keys, and no more', async ($, on) => {
  const { world } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed(`${'a'.repeat(7_990)} ${SECRET} ${'b'.repeat(12_000)}`))

  expect(world.redacted).toHaveLength(1)
  expect(world.redacted[0]).toHaveLength(20_000)
  expect(world.redacted[0]).toStartWith('a'.repeat(7_990))
})

test('a mask that is refused keeps no excerpt, and the task is still recorded', async ($, on) => {
  const written = stateWrites(on)
  const { clock, world, tasks } = host(on, { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  world.refused.add('session.redact')
  await $.session.start(START)
  const text = `use ${SECRET} to fix ABC-12`
  await $.prompt.submit(typed(text))
  await $.turn.start({ text, turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))

  expect(world.redacted).toHaveLength(1)
  expect(written.join('\n')).not.toContain(SECRET)
  expect(written.join('\n')).not.toContain('to fix')
  expect(tasks()).toHaveLength(1)
  // the ticket still comes from the prompt: its keys are no excerpt
  expect(tasks()[0]).toMatchObject({ prompt: '', jira: ['ABC-12'], jiraFrom: 'prompt' })
})

test('USAGE_METER_PROMPT_CHARS=0 keeps nothing of a prompt that names no key, and asks for no mask', async ($, on) => {
  const written = stateWrites(on)
  const { clock, world, tasks } = host(on, { env: { HOME, USAGE_METER_PROMPT_CHARS: '0' } })
  await $.session.start(START)
  await asked($, clock, 'nothing of this is kept', 't1')

  expect(world.redacted).toEqual([])
  expect(written.join('\n')).not.toContain('nothing of this')
  expect(tasks()[0]?.prompt).toBe('')
})

test('USAGE_METER_PROMPT_CHARS that cannot be read keeps no excerpt and asks for no mask', async ($, on) => {
  const written = stateWrites(on)
  const { clock, world, tasks } = host(on)
  world.refusedEnv.add('USAGE_METER_PROMPT_CHARS')
  await $.session.start(START)
  await asked($, clock, 'nothing of this is kept either', 't1')

  expect(world.redacted).toEqual([])
  expect(written.join('\n')).not.toContain('nothing of this')
  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]?.prompt).toBe('')
})

test('a command\'s fork keeps only the masked excerpt of its prompt', async ($, on) => {
  const written = stateWrites(on)
  const { world } = host(on)
  await $.session.start(START)
  await $.agent.spawn({
    tool_use_id: '',
    prompt: `check ${SECRET} then ${'word '.repeat(40)} ${LATE}`,
    description: 'a fork',
    subagentType: 'fork',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-fable-5-2',
    background: true,
    fork: true,
  })

  expect(world.redacted).toHaveLength(1)
  expect(written.join('\n')).toContain('check [REDACTED] then')
  expect(written.join('\n')).not.toContain(SECRET)
  expect(written.join('\n')).not.toContain(LATE)
})

// ---- L2: where a subagent's later record says the task ran

test('a subagent that outlives the answer in another directory leaves the project, branch and ticket as the main loop found them', async ($, on) => {
  const { clock, world, tasks } = host(on, { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  world.copy = copyOf(WORK, 'abc-7-fix')
  await $.session.start(START)
  await $.prompt.submit(typed('fix it and test it in the background'))
  await $.turn.start({ text: 'fix it and test it in the background', turnId: 't1' })
  await $.turn.start({ text: 'test it', turnId: 'a1', agentId: 'A' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, USED))
  expect(tasks()[0]).toMatchObject({ project: '~/work/app', branch: 'abc-7-fix', jira: ['ABC-7'], jiraFrom: 'branch' })

  // the subagent's hook runs in its own worktree of another repository, on another branch
  world.cwd = '/Users/dev/work/other-wt'
  world.copy = copyOf('/Users/dev/work/other-wt', 'abc-99-elsewhere', '/Users/dev/work/other')
  await clock.advance(MIN)
  await $.turn.complete(done('a1', MIN, USED, 'A'))

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({
    project: '~/work/app',
    branch: 'abc-7-fix',
    jira: ['ABC-7'],
    jiraFrom: 'branch',
    agentRuns: 1,
  })
})
