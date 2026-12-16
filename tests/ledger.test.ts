import { expect, test } from 'claude-code/testing'

import { README, blockOf, dayOf, dayRecord, drawDay, drawMonth, isDay, isTask, timeOf } from '../hooks/ledger'
import type { TaskRecord } from '../hooks/ledger'

// The statistics files as text: what is drawn from a set of records, and what is read back.

const AT = 1_795_000_000_000
const DAY = dayOf(AT)

const task = (id: string, change: Partial<TaskRecord> = {}): TaskRecord => ({
  v: 1,
  kind: 'task',
  id: `${id}@${AT}`,
  session: id,
  n: 1,
  start: AT,
  end: AT + 60_000,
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

test('a day and a time are the machine\'s local ones, spelled so that they sort', () => {
  expect(DAY).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  expect(timeOf(AT)).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  const local = new Date(AT)
  expect(DAY).toBe(
    `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`,
  )
})

test('a day adds up by origin, ticket, project and model, and its rows by ticket add up to its total', () => {
  const tasks = [
    task('s1', { jira: ['ABC-1', 'ABC-2', 'DEMO-3'], jiraFrom: 'prompt', usd: 3 }),
    task('s2', {
      origin: 'scheduled · com.example.nightly',
      job: 'com.example.nightly',
      isScheduled: true,
      mode: 'headless',
      jira: ['ABC-1'],
      jiraFrom: 'write',
      project: '~/work/other',
      agentRuns: 2,
      byModel: { 'claude-haiku-5-5': { input: 10, output: 100, cacheRead: 2_000, cacheWrite: 90 } },
    }),
    task('s2', { id: `s2@${AT + 1}`, n: 2, start: AT + 1, usd: null }),
  ]
  const day = dayRecord(DAY, AT, 1, tasks)

  expect(day.sessions).toBe(2)
  expect(day.total).toMatchObject({ tasks: 3, aiMs: 180_000, usd: 4, priced: 2, agentRuns: 2 })
  expect(day.scheduled).toMatchObject({ tasks: 1, usd: 1 })
  expect(Object.keys(day.by.origin).sort()).toEqual(['interactive', 'scheduled · com.example.nightly'])
  expect(day.by.project).toMatchObject({ '~/work/app': { tasks: 2 }, '~/work/other': { tasks: 1 } })
  expect(day.by.jira['ABC-1']?.tasks).toBeGreaterThan(1.33)
  expect(day.by.jira['ABC-1']?.tasks).toBeLessThan(1.34)
  expect(day.by.jira['—']).toMatchObject({ tasks: 1, usd: 0, priced: 0 })
  const split = Object.values(day.by.jira)
  expect(Math.round(split.reduce((sum, s) => sum + s.tasks, 0) * 1e6) / 1e6).toBe(3)
  expect(Math.round(split.reduce((sum, s) => sum + s.usd, 0) * 1e6) / 1e6).toBe(4)
  expect(day.byModel).toEqual({
    'claude-fable-5-2': { input: 20, output: 200, cacheRead: 4_000, cacheWrite: 180 },
    'claude-haiku-5-5': { input: 10, output: 100, cacheRead: 2_000, cacheWrite: 90 },
  })

  const text = drawDay(day, tasks, [], '')
  expect(text).toContain('| 2 | 3 | 3m 00s | 6.6k (in 30 · out 300 · cache read 6.0k · cache write 270) | 2 | ≈$4.00 (partly unknown) | 1 task · 1m 00s · 2.2k tokens · ≈$1.00 |')
  expect(text).toContain('| ABC-1 | 1.33 | 1m 20s | 2.9k (in 13 · out 133 · cache read 2.7k · cache write 120) | 2 | ≈$2.00 |')
  expect(text).toContain('| — | 1 | 1m 00s | 2.2k (in 10 · out 100 · cache read 2.0k · cache write 90) | 0 | — |')
  expect(text).toContain('| claude-fable-5-2 | 4.4k (in 20 · out 200 · cache read 4.0k · cache write 180) |')
  // every line that is not blank is a heading, the note, a table row or the block
  expect(text.endsWith('-->\n')).toBe(true)
  expect(text).not.toContain('\r')
})

test('what a file\'s block holds is read back whole', () => {
  const tasks = [task('s1'), task('s2', { jira: ['ABC-1'], jiraFrom: 'carried' })]
  const text = drawDay(dayRecord(DAY, AT + 5, 7, tasks), tasks, ['{"v":9,"kind":"later"}', 'half a li'], 'kept text\n\nmore of it')
  const read = blockOf(text, isTask)

  expect(read.rows).toEqual(tasks)
  expect(read.kept).toEqual(['{"v":9,"kind":"later"}', 'half a li'])
  expect(read.header).toMatchObject({ at: AT + 5, rev: 7, isFull: false, seen: 0 })
  expect(read.tail).toBe('kept text\n\nmore of it')
  expect(read.isForeign).toBe(false)
  // and drawing it again from what was read changes nothing
  expect(drawDay(dayRecord(DAY, AT + 5, 7, read.rows), read.rows, read.kept, read.tail)).toBe(text)
  expect(text).toContain('| (ABC-1) |')
})

test('a file with no block is foreign, an empty one is not, and a cut block gives what it still holds', () => {
  expect(blockOf('', isTask)).toMatchObject({ rows: [], isForeign: false })
  expect(blockOf('  \n', isTask)).toMatchObject({ rows: [], isForeign: false })
  expect(blockOf('# notes\n', isTask)).toMatchObject({ rows: [], isForeign: true })

  const whole = drawDay(dayRecord(DAY, AT, 1, [task('s1'), task('s2')]), [task('s1'), task('s2')], [], '')
  const cut = whole.slice(0, whole.lastIndexOf('{"v":1,"kind":"task"') + 40)
  const read = blockOf(cut, isTask)
  expect(read.rows).toEqual([task('s1')])
  expect(read.kept).toHaveLength(1)
  expect(read.isForeign).toBe(false)
})

test('a prompt cannot break a table, open a tag in the page or close the block', () => {
  const tasks = [task('s1', { prompt: 'a | b <!-- c --> <script> d', project: '~/work/a|b', branch: 'x<y' })]
  const text = drawDay(dayRecord(DAY, AT, 1, tasks), tasks, [], '')
  const row = text.split('\n').find(line => line.includes('a \\| b')) ?? ''

  expect(row).toContain('a \\| b &lt;!-- c --&gt; &lt;script&gt; d |')
  expect(row).toContain('| ~/work/a\\|b | x&lt;y |')
  expect(text.split('\n').filter(line => line.trim() === '-->')).toHaveLength(1)
  expect(text.split('-->')).toHaveLength(2)
  expect(blockOf(text, isTask).rows).toEqual(tasks)
})

test('a month is its days, the newest first, and adds them up', () => {
  const first = dayRecord('2026-12-15', AT, 3, [task('s1', { jira: ['ABC-1'], jiraFrom: 'prompt' })])
  const second = dayRecord('2026-12-16', AT + 1, 1, [
    task('s2', { jira: ['ABC-1'], jiraFrom: 'prompt', usd: 2 }),
    task('s3', { origin: 'headless', mode: 'headless', project: '~/work/other', usd: 0.25 }),
  ])
  const text = drawMonth('2026-12', AT + 2, [second, first], [], '')

  expect(text).toStartWith('# Claude Code usage · December 2026\n')
  expect(text).toContain('| 2 | 3 | 3m 00s | 6.6k (in 30 · out 300 · cache read 6.0k · cache write 270) | 0 | ≈$3.25 | — |')
  const rows = text.split('\n').filter(line => line.startsWith('| [2026-12-'))
  expect(rows).toHaveLength(2)
  expect(rows[0]).toStartWith('| [2026-12-16](2026-12/2026-12-16.md) Wed | 2 | 2 | 2m 00s |')
  expect(rows[1]).toStartWith('| [2026-12-15](2026-12/2026-12-15.md) Tue | 1 | 1 | 1m 00s |')
  expect(rows[0]).toEndWith('| ABC-1 |')
  expect(text).toContain('| ABC-1 | 2 | 2m 00s | 4.4k (in 20 · out 200 · cache read 4.0k · cache write 180) | 0 | ≈$3.00 |')
  expect(text).toContain('| — | 1 | 1m 00s | 2.2k (in 10 · out 100 · cache read 2.0k · cache write 90) | 0 | ≈$0.25 |')
  expect(text).toContain('| ~/work/app | 2 |')
  expect(text).toContain('| claude-fable-5-2 | 6.6k (in 30 · out 300 · cache read 6.0k · cache write 270) |')

  const read = blockOf(text, isDay)
  expect(read.rows.map(day => day.day)).toEqual(['2026-12-15', '2026-12-16'])
  expect(read.header.at).toBe(AT + 2)
})

test('the README names every setting and nothing of the machine it was written on', () => {
  for (const name of [
    'USAGE_METER_DIR',
    'USAGE_METER_PROMPT_CHARS',
    'USAGE_METER_JIRA_PROJECTS',
    'USAGE_METER_JOB',
    'USAGE_METER_USER',
  ]) {
    expect(README).toContain(`\`${name}\``)
  }
  expect(README).not.toContain('/Users/')
  expect(README).not.toContain('\r')
})
