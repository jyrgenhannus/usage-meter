import { expect, test } from 'claude-code/testing'

import { blockOf, dayOf, dayRecord, drawDay, isTask } from '../hooks/ledger'
import type { TaskRecord } from '../hooks/ledger'
import { HEADLESS, HOME, MIN, NOW, ROOT, SESSION, START, WORK, copyOf, dayFile, done, host, monthFile, typed, usage } from './kit'

// What the mod writes down: one record per task, in the day's file, and the day in the
// month's.

test('a task is written to its day\'s file, the month\'s file and, once, the README', async ($, on) => {
  const { clock, world, files, tasks } = host(on, { env: { HOME, USER: 'dev', CLAUDE_CODE_ENTRYPOINT: 'cli' } })
  world.surfaces = ['terminal']
  await $.session.start(START)

  await $.prompt.submit(typed('build the thing'))
  await $.turn.start({ text: 'build the thing', turnId: 't1' })
  await clock.advance(MIN)
  world.usd = 2.314
  await $.turn.complete(done('t1', MIN, usage(3_000, 12_000, 1_170_000, 36_700)))

  expect(files.paths()).toEqual([monthFile(), dayFile(), `${ROOT}/README.md`].sort())
  expect(tasks()).toEqual([
    {
      v: 1,
      kind: 'task',
      id: `${SESSION}@${NOW}`,
      session: SESSION,
      n: 1,
      start: NOW,
      end: NOW + MIN,
      user: 'dev',
      platform: 'macos',
      project: '~/work/app',
      branch: '',
      mode: 'interactive',
      surfaces: ['terminal'],
      entry: 'cli',
      originKind: 'composer',
      origin: 'interactive',
      job: '',
      isScheduled: false,
      jira: [],
      jiraFrom: '',
      byModel: { 'claude-fable-5-2': { input: 3_000, output: 12_000, cacheRead: 1_170_000, cacheWrite: 36_700 } },
      aiMs: MIN,
      tokens: { input: 3_000, output: 12_000, cacheRead: 1_170_000, cacheWrite: 36_700 },
      agentRuns: 0,
      usd: 2.314,
      prompt: 'build the thing',
    },
  ])

  const day = files.read(dayFile()) ?? ''
  expect(day).toStartWith(`# Claude Code usage · ${dayOf(NOW)} (`)
  expect(day).toContain(
    '| 1 | interactive | — | ~/work/app | — | 1.22M (in 3.0k · out 12.0k · cache read 1.17M · cache write 36.7k) | 1m 00s | ≈$2.31 | fable-5-2 | build the thing |',
  )
  // the name kept in the records is for the records alone
  expect(day.split('<!-- usage-meter:data')[0]).not.toContain('dev')

  expect(files.days(monthFile())).toHaveLength(1)
  expect(files.days(monthFile())[0]).toMatchObject({
    day: dayOf(NOW),
    sessions: 1,
    total: { tasks: 1, aiMs: MIN, usd: 2.314, priced: 1, agentRuns: 0 },
    scheduled: { tasks: 0 },
  })
  expect(files.read(monthFile())).toContain(`| [${dayOf(NOW)}](${dayOf(NOW).slice(0, 7)}/${dayOf(NOW)}.md) `)
  expect(files.read(`${ROOT}/README.md`)).toContain('USAGE_METER_DIR')
  expect(world.waits).toBe(1) // a headless run's exit is told to wait for the write
})

test('a README that is already there is left as it is', async ($, on) => {
  const { clock, files } = host(on, { files: { [`${ROOT}/README.md`]: 'my own notes\n' } })
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(files.read(`${ROOT}/README.md`)).toBe('my own notes\n')
})

test('later work in the same task rewrites its record: a wake-up turn, and a subagent that outlived the answer', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('run it in the background'))
  await $.turn.start({ text: 'run it in the background', turnId: 't1' })
  await clock.advance(10_000)
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'A' })
  await clock.advance(10_000)
  world.usd = 0.1
  await $.turn.complete(done('t1', 20_000, usage(1, 100, 1_000, 0)))
  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({ end: NOW + 20_000, aiMs: 20_000, agentRuns: 0, usd: 0.1 })

  // the subagent ends while the main loop is idle: nothing is printed, the record grows
  await clock.advance(3 * MIN)
  world.usd = 0.4
  await $.turn.complete(done('a1', 3 * MIN + 10_000, usage(1, 100, 2_000, 0, 'claude-haiku-5-5'), 'A'))
  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({
    id: `${SESSION}@${NOW}`,
    end: NOW + 20_000 + 3 * MIN,
    aiMs: 20_000 + 3 * MIN,
    agentRuns: 1,
    usd: 0.4,
    tokens: { input: 2, output: 200, cacheRead: 3_000, cacheWrite: 0 },
  })

  // its notification wakes the main loop: still the same task
  await clock.advance(MIN)
  await $.prompt.submit(typed('<task-notification>done</task-notification>', 'task-notification'))
  await $.turn.start({ text: '', turnId: 't2' })
  await clock.advance(5_000)
  world.usd = 0.5
  await $.turn.complete(done('t2', 5_000, usage(1, 100, 4_000, 0)))
  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]).toMatchObject({
    n: 1,
    aiMs: 25_000 + 3 * MIN,
    usd: 0.5,
    tokens: { input: 3, output: 300, cacheRead: 7_000, cacheWrite: 0 },
    byModel: {
      'claude-fable-5-2': { input: 2, output: 200, cacheRead: 5_000, cacheWrite: 0 },
      'claude-haiku-5-5': { input: 1, output: 100, cacheRead: 2_000, cacheWrite: 0 },
    },
  })
})

test('a subagent that ends while the main loop works is told by the main loop\'s own end', async ($, on) => {
  const { clock, files } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.start({ text: 'look', turnId: 'a1', agentId: 'A' })
  await clock.advance(5_000)
  await $.turn.complete(done('a1', 5_000, usage(1, 100, 1_000, 0), 'A'))

  expect(files.paths()).toEqual([])
})

// A task as another session would have recorded it.
const other = (id: string, start: number): TaskRecord => ({
  v: 1,
  kind: 'task',
  id,
  session: id.split('@')[0] ?? '',
  n: 1,
  start,
  end: start + 1_000,
  user: '',
  platform: 'macos',
  project: '~/work/other',
  branch: '',
  mode: 'headless',
  surfaces: [],
  entry: 'sdk-cli',
  originKind: 'sdk',
  origin: 'headless',
  job: '',
  isScheduled: false,
  jira: [],
  jiraFrom: '',
  byModel: { 'claude-haiku-5-5': { input: 7, output: 70, cacheRead: 700, cacheWrite: 0 } },
  aiMs: 1_000,
  tokens: { input: 7, output: 70, cacheRead: 700, cacheWrite: 0 },
  agentRuns: 0,
  usd: 0.01,
  prompt: 'another session',
})

test('two sessions writing one day\'s file both keep their rows', async ($, on) => {
  const { clock, files, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('mine'))
  await $.turn.start({ text: 'mine', turnId: 't1' })
  await clock.advance(5_000)

  // another session records a task after this one has read the file and before its write
  // is judged: the write misses, and the file is read again
  const theirs = other('bbbb2222-0000-4000-8000-000000000002@1', NOW + 1_000)
  files.raceOnce(() => {
    const standing = files.tasks(dayFile())
    const all = [...standing, theirs]
    files.put(dayFile(), drawDay(dayRecord(dayOf(NOW), NOW + 4_000, 1, all), all, [], ''))
  })
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks().map(task => task.id).sort()).toEqual([`${SESSION}@${NOW}`, theirs.id].sort())
  // the day's file missed once and then landed, and the month's file followed. The README
  // is left to the session that made the day's file.
  expect(files.state.conditional).toBe(3)
  expect(files.read(dayFile())).toContain('| ~/work/other |')
  expect(files.read(dayFile())).toContain('| ~/work/app |')
  // the month's file has the day as its file now stands: both tasks
  expect(files.days(monthFile())[0]).toMatchObject({ sessions: 2, total: { tasks: 2 }, rev: 2 })
})

test('text that was in a file before is kept, under its own heading, and only once', async ($, on) => {
  const { clock, files, tasks } = host(on, {
    files: { [dayFile()]: '# My notes\n\nremember the milk\n', [monthFile()]: 'month notes\n' },
  })
  await $.session.start(START)
  for (const turnId of ['t1', 't2']) {
    await $.prompt.submit(typed(`prompt ${turnId}`))
    await $.turn.start({ text: 'go', turnId })
    await clock.advance(5_000)
    await $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
  }

  const day = files.read(dayFile()) ?? ''
  expect(tasks()).toHaveLength(2)
  expect(day.split('remember the milk')).toHaveLength(2)
  expect(day).toContain('-->\n\n## Text that was in this file before\n\n# My notes\n\nremember the milk\n')
  expect((files.read(monthFile()) ?? '').split('month notes')).toHaveLength(2)
  expect(files.days(monthFile())).toHaveLength(1)
})

test('a line in the block that this version does not read is written back as it stood', async ($, on) => {
  const seeded = drawDay(dayRecord(dayOf(NOW), NOW - 1, 4, []), [], ['{"v":2,"kind":"note","text":"from a later version"}'], '')
  const { clock, files, tasks } = host(on, { files: { [dayFile()]: seeded } })
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()).toHaveLength(1)
  expect(files.read(dayFile())).toContain('\n{"v":2,"kind":"note","text":"from a later version"}\n-->')
  expect(blockOf(files.read(dayFile()) ?? '', isTask).header.rev).toBe(5)
})

test('an older snapshot of a task never replaces a newer one', async ($, on) => {
  const newer = { ...other(`${SESSION}@${NOW}`, NOW), end: NOW + 10 * MIN, prompt: 'the newer snapshot' }
  const seeded = drawDay(dayRecord(dayOf(NOW), NOW + 10 * MIN, 1, [newer]), [newer], [], '')
  const { clock, files, tasks } = host(on, { files: { [dayFile()]: seeded } })
  await $.session.start(START)
  await $.prompt.submit(typed('mine'))
  await $.turn.start({ text: 'mine', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()).toEqual([newer])
  expect(files.read(dayFile())).toBe(seeded)
})

test('a disk that refuses every call leaves the rows printed and the answer as it was', async ($, on) => {
  const { clock, files, notices } = host(on)
  files.state.failure = 'EACCES'
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  const answered = await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(answered).toEqual({ text: 'ok' })
  expect(notices()).toEqual([
    'Task     5s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45) · ≈$0.00',
    'Session  5s AI time · 1.0k tokens (in 5 · out 50 · cache read 900 · cache write 45) · 1 task · ≈$0.00',
  ])
  expect(files.paths()).toEqual([])
})

test('a file whose version is not told is written plainly', async ($, on) => {
  const { clock, files, tasks } = host(on)
  files.state.isVersionless = true
  await $.session.start(START)
  for (const turnId of ['t1', 't2']) {
    await $.prompt.submit(typed('go'))
    await $.turn.start({ text: 'go', turnId })
    await clock.advance(5_000)
    await $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
  }

  expect(tasks()).toHaveLength(2)
  // the first write of each file found none there (`ifVersion: 0`); the second found one
  // with no version to condition on
  expect(files.state.plain).toBe(2)
})

// ---- where the files go

const WINDOWS_ROOT = 'C:\\Users\\dev\\.claude\\statistics'

test('on Windows the folder is under USERPROFILE, spelled with backslashes', async ($, on) => {
  const { clock, files } = host(on, { env: { USERPROFILE: 'C:\\Users\\dev', USERNAME: 'dev' }, platform: 'windows' })
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  const day = dayOf(NOW)
  // on a system that is not Windows the engine reads such a path as a relative one
  expect(files.paths().map(path => path.slice(path.indexOf('C:\\')))).toEqual(
    [
      'C:\\Users\\dev\\.claude\\statistics\\README.md',
      `C:\\Users\\dev\\.claude\\statistics\\${day.slice(0, 7)}.md`,
      `C:\\Users\\dev\\.claude\\statistics\\${day.slice(0, 7)}\\${day}.md`,
    ].sort(),
  )
  const written = files.ending(dayFile(NOW, WINDOWS_ROOT, '\\'))
  expect(files.tasks(written)[0]).toMatchObject({ user: 'dev', platform: 'windows' })
  // the lines of a file end the same way on every system
  expect(files.read(written)).not.toContain('\r')
})

test('the folder follows CLAUDE_CONFIG_DIR, and USAGE_METER_DIR names another', async ($, on) => {
  const { clock, files } = host(on, { env: { HOME, CLAUDE_CONFIG_DIR: '/Users/dev/.config/claude' } })
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(files.paths()).toContain(dayFile(NOW, '/Users/dev/.config/claude/statistics'))
})

test('USAGE_METER_DIR names the folder, with ~ for home', async ($, on) => {
  const { clock, files } = host(on, { env: { HOME, CLAUDE_CONFIG_DIR: '/Users/dev/.config/claude', USAGE_METER_DIR: '~/Documents/usage/' } })
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(files.paths()).toContain(dayFile(NOW, '/Users/dev/Documents/usage'))
})

test('with no home folder to be found, nothing is written and the rows are still printed', async ($, on) => {
  const { clock, files, notices } = host(on, { env: {} })
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(files.paths()).toEqual([])
  expect(notices()).toHaveLength(2)
})

// ---- where a task came from

test('a headless run a launchd job started is scheduled, under the job\'s label', async ($, on) => {
  const { clock, tasks, files, notices } = host(on, { env: { HOME, XPC_SERVICE_NAME: 'com.example.nightly' } })
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('the nightly prompt', 'sdk'))
  await $.turn.start({ text: 'the nightly prompt', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(notices()).toEqual([])
  expect(tasks()[0]).toMatchObject({
    origin: 'scheduled · com.example.nightly',
    job: 'com.example.nightly',
    isScheduled: true,
    mode: 'headless',
    originKind: 'sdk',
  })
  expect(files.read(dayFile())).toContain('| 1 task · 5s · 1.0k tokens · ≈$0.00 |')
  expect(files.days(monthFile())[0]).toMatchObject({ scheduled: { tasks: 1 } })
})

test('a person\'s own session is not scheduled, whatever launchd says of its shell', async ($, on) => {
  const { clock, tasks } = host(on, { env: { HOME, XPC_SERVICE_NAME: 'com.example.terminal-helper' } })
  await $.session.start(START)
  await $.prompt.submit(typed('by hand'))
  await $.turn.start({ text: 'by hand', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()[0]).toMatchObject({ origin: 'interactive', job: '', isScheduled: false })
})

test('a job that names itself in USAGE_METER_JOB is scheduled on any system', async ($, on) => {
  const { clock, files, tasks } = host(on, {
    env: { USERPROFILE: 'C:\\Users\\dev', USAGE_METER_JOB: 'weekly-report', XPC_SERVICE_NAME: 'com.example.nightly' },
    platform: 'windows',
  })
  await $.session.start(HEADLESS)
  await $.prompt.submit(typed('the weekly prompt', 'sdk'))
  await $.turn.start({ text: 'the weekly prompt', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()).toEqual([]) // nothing under the other system's folder
  expect(files.tasks(files.ending(dayFile(NOW, WINDOWS_ROOT, '\\')))[0]).toMatchObject({
    origin: 'scheduled · weekly-report',
    job: 'weekly-report',
    isScheduled: true,
  })
})

test('a scheduled task firing inside a session is scheduled; the person\'s next prompt is not', async ($, on) => {
  const { clock, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('check the build', 'scheduled-trigger'))
  await $.turn.start({ text: 'check the build', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
  await $.prompt.submit(typed('thanks'))
  await $.turn.start({ text: 'thanks', turnId: 't2' })
  await clock.advance(5_000)
  await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))

  expect(tasks().map(task => [task.origin, task.isScheduled])).toEqual([
    ['scheduled · in session', true],
    ['interactive', false],
  ])
})

// ---- the project, the branch, the prompt

test('the project is the repository\'s main folder, a worktree\'s too, and the branch is kept', async ($, on) => {
  const { clock, world, tasks } = host(on)
  world.cwd = `${WORK}-worktree`
  world.copy = copyOf(`${WORK}-worktree`, 'feature/new-checkout', WORK)
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()[0]).toMatchObject({ project: '~/work/app', branch: 'feature/new-checkout' })
})

test('the prompt is kept as an excerpt on one line, credentials masked before the cut', async ($, on) => {
  const { clock, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(
    typed(`use the key secret-abc123def456\nand then   deploy | carefully ${'word '.repeat(40)}`),
  )
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  const kept = tasks()[0]?.prompt ?? ''
  expect(kept).toStartWith('use the key [REDACTED] and then deploy | carefully word word')
  expect(kept).toEndWith('…')
  expect(kept.length).toBeLessThanOrEqual(81)
})

test('USAGE_METER_PROMPT_CHARS=0 keeps nothing of the prompt', async ($, on) => {
  const { clock, files, tasks } = host(on, { env: { HOME, USAGE_METER_PROMPT_CHARS: '0' } })
  await $.session.start(START)
  await $.prompt.submit(typed('nobody needs to read this later'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()[0]?.prompt).toBe('')
  expect(files.read(dayFile())).not.toContain('nobody needs')
})

// ---- Jira tickets

const EDIT = { tool: 'mcp__atlassian__editJiraIssue', cloudId: 'c1', issueIdOrKey: 'ABC-12' } as const
const READ = { tool: 'mcp__atlassian__getJiraIssue', cloudId: 'c1' } as const

test('a ticket named by a Jira link in the prompt', async ($, on) => {
  const { clock, files, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('please do https://example.atlassian.net/browse/DEMO-7 today, see UTF-8 and SHA-256'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.tool.call(EDIT as never) // what the prompt names wins over what a call changes
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()[0]).toMatchObject({ jira: ['DEMO-7'], jiraFrom: 'prompt' })
  expect(files.read(dayFile())).toContain('| DEMO-7 | 1 | 5s |')
})

test('a bare key in the prompt is a ticket only where the project is known', async ($, on) => {
  const { clock, tasks } = host(on, { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'abc, OTHER' }, store: { 'jira-projects': ['DEMO'] } })
  await $.session.start(START)
  for (const [turnId, text] of [
    ['t1', 'fix abc-12 and look at XYZ-9'],
    ['t2', 'now DEMO-7, which another session taught'],
    // a project the mod has only seen counts as Jira writes it: `demo-8` may be anything
    ['t3', 'then try the demo-8 build'],
  ] as const) {
    await $.prompt.submit(typed(text))
    await $.turn.start({ text, turnId })
    await clock.advance(5_000)
    await $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
  }

  expect(tasks().map(task => [task.jira, task.jiraFrom])).toEqual([
    [['ABC-12'], 'prompt'],
    [['DEMO-7'], 'prompt'],
    [['DEMO-7'], 'carried'],
  ])
})

test('the issue a Jira call changes is the task\'s ticket; a later prompt that names none is filed under it', async ($, on) => {
  const { clock, files, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('pick up the next ticket'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ ...READ, issueIdOrKey: 'ABC-11' } as never)
  await $.tool.call({ ...READ, issueIdOrKey: 'ABC-12' } as never)
  await $.tool.call({ tool: 'mcp__atlassian__searchJiraIssuesUsingJql', cloudId: 'c1', jql: 'key = ABC-99' } as never)
  await $.tool.call({ ...EDIT, fields: { description: 'see ABC-50' } } as never)
  await $.tool.call({ tool: 'mcp__atlassian__executeWrite', cloudId: 'c1', name: 'uploadAttachment', inputs: { issueIdOrKey: 'abc-12' } } as never)
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  await $.prompt.submit(typed('and add a test for it'))
  await $.turn.start({ text: 'go', turnId: 't2' })
  await clock.advance(5_000)
  await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))

  expect(tasks().map(task => [task.jira, task.jiraFrom])).toEqual([
    [['ABC-12'], 'write'],
    [['ABC-12'], 'carried'],
  ])
  // a carried ticket is shown in brackets, and counts under the ticket
  expect(files.read(dayFile())).toContain('| 2 | interactive | (ABC-12) |')
  expect(files.read(dayFile())).toContain('| ABC-12 | 2 | 10s |')
})

test('issues a task only reads are its tickets when they are three or fewer', async ($, on) => {
  const { clock, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('what do these two say'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ ...READ, issueIdOrKey: 'ABC-1' } as never)
  await $.tool.call({ tool: 'mcp__atlassian__executeRead', cloudId: 'c1', name: 'listTransitions', inputs: { issueIdOrKey: 'ABC-2' } } as never)
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })
  await $.prompt.submit(typed('skim the whole board'))
  await $.turn.start({ text: 'go', turnId: 't2' })
  for (const n of [1, 2, 3, 4]) await $.tool.call({ ...READ, issueIdOrKey: `ABC-${n}` } as never)
  await clock.advance(5_000)
  await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))

  expect(tasks().map(task => [task.jira, task.jiraFrom])).toEqual([
    [['ABC-1', 'ABC-2'], 'read'],
    // four issues read is a search fanning out, and /clear dropped the ticket carried
    [[], ''],
  ])
})

test('a subagent\'s Jira calls and a refused call name no ticket, but a call teaches the project', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)

  await $.prompt.submit(typed('look into it'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ ...READ, issueIdOrKey: 'ABC-3', agentId: 'A' } as never)
  world.tool = async () => ({ deny: 'not allowed' })
  await $.tool.call({ ...EDIT, issueIdOrKey: 'ZZZ-1' } as never)
  world.tool = async () => ({ result: {} })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  await $.prompt.submit(typed('carry on with ABC-4, not ZZZ-2 and not abc-5'))
  await $.turn.start({ text: 'go', turnId: 't2' })
  await clock.advance(5_000)
  await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))

  expect(tasks().map(task => [task.jira, task.jiraFrom])).toEqual([
    [[], ''],
    [['ABC-4'], 'prompt'],
  ])
})

test('the ticket carried from task to task ends with the conversation', async ($, on) => {
  const { clock, world, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('do https://example.atlassian.net/browse/ABC-12'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  // the process goes on under another conversation
  world.session = 'cccc3333-0000-4000-8000-000000000003'
  await $.prompt.submit(typed('something else entirely'))
  await $.turn.start({ text: 'go', turnId: 't2' })
  await clock.advance(5_000)
  await $.turn.complete(done('t2', 5_000, usage(5, 50, 900, 45)))

  expect(tasks().map(task => [task.session.slice(0, 4), task.jira, task.jiraFrom])).toEqual([
    ['aaaa', ['ABC-12'], 'prompt'],
    ['cccc', [], ''],
  ])
})

test('the branch names the ticket when nothing else does', async ($, on) => {
  const { clock, world, tasks } = host(on, { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  world.copy = copyOf(WORK, 'abc-51-55-two-fixes')
  await $.session.start(START)
  await $.prompt.submit(typed('carry on'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))

  expect(tasks()[0]).toMatchObject({ jira: ['ABC-51'], jiraFrom: 'branch', branch: 'abc-51-55-two-fixes' })
})

test('a task on two tickets is split evenly between them', async ($, on) => {
  const { clock, world, files, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('do example.atlassian.net/browse/ABC-1 and https://jira.example.com/browse/DEMO-2 together'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(10_000)
  world.usd = 1
  await $.turn.complete(done('t1', 10_000, usage(10, 100, 2_000, 90)))

  expect(tasks()[0]?.jira).toEqual(['ABC-1', 'DEMO-2'])
  const half = { tasks: 0.5, aiMs: 5_000, usd: 0.5, priced: 0.5, tokens: { input: 5, output: 50, cacheRead: 1_000, cacheWrite: 45 } }
  expect(files.days(monthFile())[0]?.by.jira).toMatchObject({ 'ABC-1': half, 'DEMO-2': half })
  expect(files.read(dayFile())).toContain('| ABC-1 | 0.5 | 5s | 1.1k (in 5 · out 50 · cache read 1.0k · cache write 45) | 0 | ≈$0.50 |')
  // the day's total counts the task once
  expect(files.days(monthFile())[0]?.total).toMatchObject({ tasks: 1, usd: 1 })
})

test('a file the mod drew is redrawn with none of its own lines kept as a person\'s', async ($, on) => {
  const { clock, world, files } = host(on, {
    env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC', USAGE_METER_JOB: 'nightly' },
  })
  world.copy = copyOf(WORK, 'feature/abc-48')
  await $.session.start(HEADLESS)
  for (const [turnId, text, model] of [
    ['t1', 'fix ABC-12 and ABC-13', 'claude-fable-5-2'],
    ['t2', 'now https://example.atlassian.net/browse/DEMO-7', 'claude-haiku-5-5'],
    ['t3', 'and the rest', 'claude-opus-5-5'],
  ] as const) {
    await $.prompt.submit(typed(text, 'sdk'))
    await $.turn.start({ text, turnId })
    await clock.advance(5_000)
    world.usd = (world.usd ?? 0) + 0.25
    await $.turn.complete(done(`${turnId}a`, 2_000, usage(1, 10, 100, 5, 'claude-haiku-5-5'), 'A'))
    await $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45, model)))
  }

  for (const path of [dayFile(), monthFile()]) {
    const text = files.read(path) ?? ''
    expect(text, path).not.toContain('Text that was in this file before')
    expect(text.trimEnd().endsWith('-->'), path).toBe(true)
  }
})
