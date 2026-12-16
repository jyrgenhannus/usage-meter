import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { amend, blockOf, bytesOf, dayOf, dayRecord, drawDay, drawMonth, isDay, isTask, record } from '../hooks/ledger'
import type { TaskRecord } from '../hooks/ledger'
import { HOME, MIN, NOW, ROOT, SESSION, START, WORK, copyOf, dayFile, done, host, monthFile, typed, usage } from './kit'

// The statistics files under strain: notes a person wrote in them, a month file behind
// its days, writes that fail, days too big for one file, and text that tries to break a
// table.

const DAY_MS = 24 * 60 * MIN
const MONTH = dayOf(NOW).slice(0, 7)
const KEPT_HEAD = '## Text that was in this file before'

// A task as another session would have recorded it.
const other = (id: string, start: number, change: Partial<TaskRecord> = {}): TaskRecord => ({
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
  ...change,
})

const THEIRS = 'bbbb2222-0000-4000-8000-000000000002'

// A day's file as a session drew it, holding `tasks`.
const dayText = (start: number, tasks: TaskRecord[], rev = 1, kept: string[] = [], part = 1) =>
  drawDay(dayRecord(dayOf(start), start + 2_000, rev, tasks, part), tasks, kept, '')

// One prompt answered: a task of 5 s.
async function oneTask($: Engine, clock: { advance: (ms: number) => Promise<void> }, turnId: string, text = 'go', kind: Parameters<typeof typed>[1] = 'composer') {
  await $.prompt.submit(typed(text, kind))
  await $.turn.start({ text, turnId })
  await clock.advance(5_000)

  return $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
}

// Lines a person typed above the block of a file the mod drew: under the title, and just
// above the block.
function withNotes(drawn: string, top: string, above: string): string {
  const lines = drawn.split('\n')
  lines.splice(1, 0, '', top)
  const at = lines.findIndex(line => line.startsWith('<!-- usage-meter:data'))
  lines.splice(at, 0, above, '')

  return lines.join('\n')
}

// How often `part` stands in `text`.
const times = (text: string, part: string) => text.split(part).length - 1

// The cells of a table row, read as Markdown reads them: a backslash escapes the mark after it.
function cellsOf(row: string): string[] {
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < row.length; i++) {
    const c = row.charAt(i)
    if (c === '\\') {
      current += row.slice(i, i + 2)
      i += 1
    } else if (c === '|') {
      cells.push(current.trim())
      current = ''
    } else current += c
  }
  cells.push(current.trim())

  return cells.slice(1, -1)
}

// `record` and `amend` called directly need the `$` a hooks module is handed, which the
// test's engine is not (it has no `fs` of its own to call). This stands in for it: a disk
// with versions, as the kit's, and a clock whose pauses end at once.
function bench(seeded: Record<string, string> = {}) {
  const held = new Map<string, { text: string; version: number }>()
  let minted = 0
  const put = (path: string, text: string) => void held.set(path, { text, version: ++minted })
  for (const [path, text] of Object.entries(seeded)) put(path, text)
  const missing = (op: string, path: string) => new Error(`${op} ${path} failed: ENOENT`)
  const mod = {
    fs: {
      stat: async (path: string) => {
        const file = held.get(path)
        if (file === undefined) throw missing('fs.stat', path)

        return { kind: 'file', size: bytesOf(file.text), mtimeMs: NOW + file.version, isLink: false, version: file.version }
      },
      read: async (path: string) => {
        const file = held.get(path)
        if (file === undefined) throw missing('fs.read', path)

        return file.text
      },
      write: async (path: string, text: string, options?: { ifVersion?: number }) => {
        const standing = held.get(path)?.version ?? 0
        if (options?.ifVersion !== undefined && options.ifVersion !== standing) return { isSet: false, version: standing }
        put(path, text)

        return options?.ifVersion === undefined ? undefined : { isSet: true, version: minted }
      },
      list: async (path: string) => {
        const entries = [...held.entries()]
          .filter(([name]) => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes('/'))
          .map(([name, file]) => ({ name: name.slice(path.length + 1), kind: 'file', size: bytesOf(file.text), mtimeMs: NOW + file.version, isLink: false }))
        if (entries.length === 0) throw missing('fs.list', path)

        return entries
      },
    },
    clock: { now: async () => NOW + minted, sleep: async () => undefined },
  }

  return {
    $: mod as unknown as EngineInterface,
    paths: () => [...held.keys()].sort(),
    tasks: (path: string) => blockOf(held.get(path)?.text ?? '', isTask).rows,
    days: (path: string) => blockOf(held.get(path)?.text ?? '', isDay).rows,
  }
}

const PLACE = { root: ROOT, sep: '/' } as const

// ---- L1: a person's lines above the block

test('notes a person wrote above the block move below it, once, and the mod\'s own lines never join them', async ($, on) => {
  const earlier = other(`${THEIRS}@1`, NOW - MIN)
  const rec = dayRecord(dayOf(NOW), NOW - MIN, 1, [earlier])
  const { clock, world, files } = host(on, {
    env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC' },
    files: {
      [dayFile()]: withNotes(drawDay(rec, [earlier], [], ''), 'day note under the title', 'day note above the block'),
      [monthFile()]: withNotes(drawMonth(MONTH, NOW - MIN, [rec], [], ''), 'month note under the title', 'month note above the block'),
    },
  })
  world.copy = copyOf(WORK, 'feature/abc-48')
  await $.session.start(START)
  // tickets, a carried one, a scheduled row, and a second day: every table the mod draws
  await oneTask($, clock, 't1', 'fix ABC-12 and https://example.atlassian.net/browse/DEMO-7')
  await oneTask($, clock, 't2', 'and the tests')
  await oneTask($, clock, 't3', 'check the build', 'scheduled-trigger')
  await clock.advance(DAY_MS)
  await oneTask($, clock, 't4', 'next day, ABC-13')
  await oneTask($, clock, 't5', 'and more')
  expect(dayOf(NOW + DAY_MS).slice(0, 7), 'the second day is in the same month').toBe(MONTH)

  const day = files.read(dayFile()) ?? ''
  expect(files.tasks(dayFile())).toHaveLength(4)
  expect(day).toEndWith(`-->\n\n${KEPT_HEAD}\n\nday note under the title\nday note above the block\n`)
  expect(times(day, KEPT_HEAD)).toBe(1)
  expect(times(day, 'day note under the title')).toBe(1)
  expect(times(day, 'day note above the block')).toBe(1)

  const month = files.read(monthFile()) ?? ''
  expect(files.days(monthFile()).map(d => d.day)).toEqual([dayOf(NOW), dayOf(NOW + DAY_MS)])
  expect(month).toEndWith(`-->\n\n${KEPT_HEAD}\n\nmonth note under the title\nmonth note above the block\n`)
  expect(times(month, KEPT_HEAD)).toBe(1)
  expect(times(month, 'month note under the title')).toBe(1)

  // the next day's file had no note: nothing is kept there
  expect(files.read(dayFile(NOW + DAY_MS))).not.toContain(KEPT_HEAD)
  expect((files.read(dayFile(NOW + DAY_MS)) ?? '').trimEnd()).toEndWith('-->')
})

test('a table or a heading a person wrote above the block is kept, though the mod draws lines like them', async ($, on) => {
  const earlier = other(`${THEIRS}@1`, NOW - MIN)
  const drawn = drawDay(dayRecord(dayOf(NOW), NOW - MIN, 1, [earlier]), [earlier], [], '')
  const mine = ['## Tasks', '', '| Budget | Spent |', '| :--- | ---: |', '| $100 | $12 |', '']
  const lines = drawn.split('\n')
  lines.splice(lines.findIndex(line => line.startsWith('<!-- usage-meter:data')), 0, ...mine)
  const monthLines = drawMonth(MONTH, NOW - MIN, [dayRecord(dayOf(NOW), NOW - MIN, 1, [earlier])], [], '').split('\n')
  monthLines.splice(monthLines.findIndex(line => line.startsWith('<!-- usage-meter:data')), 0, '## Days', '', '| Goal | 20 tasks |', '')
  const { clock, files, tasks } = host(on, { files: { [dayFile()]: lines.join('\n'), [monthFile()]: monthLines.join('\n') } })
  await $.session.start(START)
  await oneTask($, clock, 't1')
  await oneTask($, clock, 't2')
  expect(files.read(monthFile())).toEndWith(`-->\n\n${KEPT_HEAD}\n\n## Days\n| Goal | 20 tasks |\n`)

  const day = files.read(dayFile()) ?? ''
  expect(tasks()).toHaveLength(3)
  expect(day).toEndWith(`-->\n\n${KEPT_HEAD}\n\n## Tasks\n| Budget | Spent |\n| :--- | ---: |\n| $100 | $12 |\n`)
  expect(times(day, '| $100 | $12 |')).toBe(1)
  // the mod's own heading is drawn once above the block, as always
  expect(times(day.split('<!-- usage-meter:data')[0] ?? '', '## Tasks')).toBe(1)
})

test('an edit to one of the mod\'s tables does not last, and is not kept as a person\'s note', async ($, on) => {
  const earlier = other(`${THEIRS}@1`, NOW - MIN)
  const drawn = drawDay(dayRecord(dayOf(NOW), NOW - MIN, 1, [earlier]), [earlier], [], '')
  const edited = drawn.replace('| another session |', '| corrected by hand |')
  expect(edited).not.toBe(drawn)
  const { clock, files } = host(on, { files: { [dayFile()]: edited } })
  await $.session.start(START)
  await oneTask($, clock, 't1')

  const day = files.read(dayFile()) ?? ''
  expect(day).not.toContain('corrected by hand')
  expect(day).not.toContain(KEPT_HEAD)
  expect(day).toContain('| another session |')
})

test('a note kept below the block stays there as written, with the block still read whole', async ($, on) => {
  const earlier = other(`${THEIRS}@1`, NOW - MIN)
  const seeded = `${drawDay(dayRecord(dayOf(NOW), NOW - MIN, 1, [earlier]), [earlier], [], '')}\nmy note below\n\n- a list of mine\n`
  const { clock, files, tasks } = host(on, { files: { [dayFile()]: seeded } })
  await $.session.start(START)
  await oneTask($, clock, 't1')
  await oneTask($, clock, 't2')

  const day = files.read(dayFile()) ?? ''
  expect(tasks()).toHaveLength(3)
  expect(day).toEndWith('-->\n\nmy note below\n\n- a list of mine\n')
  expect(day).not.toContain(KEPT_HEAD)
})

// ---- L3: the month caught up from its days

// Two earlier days of the month, each with a task of another session's.
function earlierDays(): { start: number; task: TaskRecord }[] {
  return [1, 2].map(k => {
    const start = NOW - k * DAY_MS

    return { start, task: other(`${THEIRS}@${k}`, start, { usd: k }) }
  })
}

for (const [how, month] of [
  ['removed', undefined],
  ['emptied', ''],
] as const) {
  test(`a month file ${how} is rebuilt from every day file of the month at the next record`, async ($, on) => {
    const days = earlierDays()
    for (const d of days) expect(dayOf(d.start).slice(0, 7), 'the earlier days are in this month').toBe(MONTH)
    const seeded: Record<string, string> = {}
    for (const d of days) seeded[dayFile(d.start)] = dayText(d.start, [d.task])
    if (month !== undefined) seeded[monthFile()] = month
    const { clock, files } = host(on, { files: seeded })
    await $.session.start(START)
    await oneTask($, clock, 't1')

    const rows = files.days(monthFile())
    expect(rows.map(d => d.day).sort()).toEqual([dayOf(NOW - 2 * DAY_MS), dayOf(NOW - DAY_MS), dayOf(NOW)])
    expect(rows.find(d => d.day === dayOf(NOW - 2 * DAY_MS))?.total).toMatchObject({ tasks: 1, usd: 2 })
    expect(files.read(monthFile())).toContain('| 3 | 3 |') // three days, three tasks
  })
}

test('a day file written after the month file is merged into it at the next record', async ($, on) => {
  const start = NOW - DAY_MS
  const first = other(`${THEIRS}@1`, start)
  const rec = dayRecord(dayOf(start), start + 2_000, 1, [first])
  const { clock, files } = host(on, {
    files: { [dayFile(start)]: dayText(start, [first]), [monthFile()]: drawMonth(MONTH, start + 2_000, [rec], [], '') },
  })
  // another session adds a task to yesterday's file and its month write never lands
  const second = other('cccc3333-0000-4000-8000-000000000003@1', start + MIN)
  files.put(dayFile(start), dayText(start + MIN, [first, second], 2))

  await $.session.start(START)
  await oneTask($, clock, 't1')

  const yesterday = files.days(monthFile()).find(d => d.day === dayOf(start))
  expect(yesterday).toMatchObject({ rev: 2, sessions: 2, total: { tasks: 2 } })
  expect(files.days(monthFile()).find(d => d.day === dayOf(NOW))).toMatchObject({ total: { tasks: 1 } })
})

test('a normal record reads no other day\'s file', async ($, on) => {
  const days = earlierDays()
  const seeded: Record<string, string> = {}
  for (const d of days) seeded[dayFile(d.start)] = dayText(d.start, [d.task])
  const { clock, files } = host(on, { files: seeded })
  await $.session.start(START)
  await oneTask($, clock, 't1') // builds the month from the days, reading them
  expect(files.days(monthFile())).toHaveLength(3)

  const reads = files.state.reads
  const lists = files.state.lists
  await oneTask($, clock, 't2')

  // the day's own file and the month's, and one look at the month's folder
  expect(files.state.reads - reads).toBe(2)
  expect(files.state.lists - lists).toBe(1)
  expect(files.days(monthFile()).find(d => d.day === dayOf(NOW))).toMatchObject({ total: { tasks: 2 } })
})

test('a day file caught half written is not merged into the month', async ($, on) => {
  const [whole, cut] = earlierDays()
  if (whole === undefined || cut === undefined) throw new Error('two days')
  const drawn = dayText(cut.start, [cut.task])
  const { clock, files } = host(on, {
    files: {
      [dayFile(whole.start)]: dayText(whole.start, [whole.task]),
      // the block has its record, but not its last line
      [dayFile(cut.start)]: drawn.slice(0, drawn.lastIndexOf('-->')),
    },
  })
  expect(blockOf(files.read(dayFile(cut.start)) ?? '', isTask).rows).toHaveLength(1)
  await $.session.start(START)
  await oneTask($, clock, 't1')

  expect(files.days(monthFile()).map(d => d.day).sort()).toEqual([dayOf(whole.start), dayOf(NOW)])
})

// ---- L4: a write that fails half way

test('a write that rejects leaving the file cut short puts back what was read', async ($, on) => {
  const seeded = dayText(NOW - MIN, [other(`${THEIRS}@1`, NOW - MIN), other(`${THEIRS}@2`, NOW - 2 * MIN)])
  const { clock, world, files, notices } = host(on, { files: { [dayFile()]: seeded } })
  let isFirst = true
  files.state.isCut = true
  files.state.failWrite = path => {
    if (path !== dayFile() || !isFirst) return undefined
    isFirst = false

    return 'EIO'
  }
  await $.session.start(START)
  const answered = await oneTask($, clock, 't1')

  expect(files.read(dayFile())).toBe(seeded)
  expect(answered).toEqual({ text: 'ok' })
  expect(notices()).toHaveLength(2)
  expect(world.debug.filter(line => line.startsWith('statistics not written:'))).toHaveLength(1)

  // the next record finds the file whole and adds to it
  await oneTask($, clock, 't2')
  expect(files.tasks(dayFile()).map(task => task.id.slice(0, 4))).toEqual(['bbbb', 'bbbb', 'aaaa'])
})

test('a file cut short that another session has drawn anew meanwhile is left as they wrote it', async ($, on) => {
  const seeded = dayText(NOW - MIN, [other(`${THEIRS}@1`, NOW - MIN)])
  const theirs = dayText(NOW - MIN, [other(`${THEIRS}@1`, NOW - MIN), other(`${THEIRS}@2`, NOW + 1)], 2)
  const { clock, files } = host(on, { files: { [dayFile()]: seeded } })
  let isCut = false
  let hasRaced = false
  files.state.isCut = true
  files.state.failWrite = path => {
    if (path !== dayFile() || isCut) return undefined
    isCut = true

    return 'EIO'
  }
  // the other session's drawing lands just after ours was cut short
  files.state.before = (op, path) => {
    if (isCut && !hasRaced && op === 'fs.stat' && path === dayFile()) {
      hasRaced = true
      files.put(dayFile(), theirs)
    }
  }
  await $.session.start(START)
  await oneTask($, clock, 't1')

  expect(hasRaced).toBe(true)
  expect(files.read(dayFile())).toBe(theirs)
})

// ---- L5: a day in several files

const FULL = 3_300_000

// A line of the block this version does not read, long enough to make a file full.
const pad = (chars: number) => `{"v":9,"kind":"pad","text":"${'x'.repeat(chars)}"}`

test('a full day file takes no new task: the day goes on in a second file, and the month adds both', async ($, on) => {
  // this session's first task is already in the full file, at an earlier snapshot
  const mine = { ...other(`${SESSION}@${NOW}`, NOW), session: SESSION, end: NOW + 1, prompt: 'an earlier snapshot' }
  const full = dayText(NOW, [mine], 1, [pad(FULL)])
  const { clock, files } = host(on, { files: { [dayFile()]: full } })
  const second = `${ROOT}/${MONTH}/${dayOf(NOW)}.2.md`
  await $.session.start(START)

  // the task already in the full file is updated there
  await oneTask($, clock, 't1', 'first')
  expect(files.tasks(dayFile())).toHaveLength(1)
  expect(files.tasks(dayFile())[0]).toMatchObject({ id: `${SESSION}@${NOW}`, end: NOW + 5_000, prompt: 'first' })
  expect(files.read(second)).toBeUndefined()

  // a new one goes to the second file
  await oneTask($, clock, 't2', 'second')
  await oneTask($, clock, 't3', 'third')
  expect(files.tasks(dayFile())).toHaveLength(1)
  expect(files.tasks(second).map(task => task.prompt)).toEqual(['second', 'third'])
  expect(files.read(second)).toStartWith(`# Claude Code usage · ${dayOf(NOW)} (`)
  expect(files.read(second)?.split('\n')[0]).toEndWith(', part 2')
  expect(files.read(dayFile())).toContain(pad(FULL)) // what the first file kept, it keeps

  // the month: a row per file in its block, one row per day in its table, totals added
  const rows = files.days(monthFile())
  expect(rows.map(d => [d.day, d.part ?? 1, d.total.tasks])).toEqual([
    [dayOf(NOW), 1, 1],
    [dayOf(NOW), 2, 2],
  ])
  const month = files.read(monthFile()) ?? ''
  const dayRows = month.split('\n').filter(line => line.startsWith(`| [${dayOf(NOW)}]`))
  expect(dayRows).toHaveLength(1)
  expect(dayRows[0]).toContain(`[${dayOf(NOW)}](${MONTH}/${dayOf(NOW)}.md)`)
  expect(dayRows[0]).toContain(`· [part 2](${MONTH}/${dayOf(NOW)}.2.md)`)
  expect(cellsOf(dayRows[0] ?? '').slice(1, 3)).toEqual(['2', '3']) // sessions in each file, tasks
  expect(month).toContain('\n| 1 | 3 | 15s |') // one day, three tasks, their AI time
})

test('amend() finds a task in a day\'s second file and adds to it there', async () => {
  const inFirst = other(`${THEIRS}@1`, NOW)
  const inSecond = other(`${THEIRS}@2`, NOW + 1)
  const second = `${ROOT}/${MONTH}/${dayOf(NOW)}.2.md`
  const disk = bench({ [dayFile()]: dayText(NOW, [inFirst], 1, [pad(FULL)]), [second]: dayText(NOW + 1, [inSecond], 1, [], 2) })

  await amend(disk.$, PLACE, { id: inSecond.id, start: inSecond.start }, task => ({ ...task, agentRuns: task.agentRuns + 1 }))

  expect(disk.tasks(second)).toEqual([{ ...inSecond, agentRuns: 1 }])
  expect(disk.tasks(dayFile())).toEqual([inFirst])
  expect(disk.days(monthFile()).map(d => [d.part ?? 1, d.total.tasks, d.total.agentRuns])).toEqual([
    [1, 1, 0],
    [2, 1, 1],
  ])
})

test('a day file near the limit takes one more task and stays under the 4 MiB a write carries', async ($, on) => {
  const earlier = other(`${THEIRS}@1`, NOW - MIN)
  const base = dayText(NOW - MIN, [earlier], 1, [pad(0)]).length
  const nearly = dayText(NOW - MIN, [earlier], 1, [pad(FULL - 500 - base)])
  expect(nearly.length).toBeLessThan(FULL)
  const { clock, world, files } = host(on, { files: { [dayFile()]: nearly } })
  files.state.maxChars = 4 * 1024 * 1024
  await $.session.start(START)
  await oneTask($, clock, 't1')
  await oneTask($, clock, 't2')

  expect(world.debug).toEqual([])
  expect(files.tasks(dayFile()).map(task => task.id.slice(0, 4))).toEqual(['bbbb', 'aaaa'])
  expect((files.read(dayFile()) ?? '').length).toBeGreaterThan(FULL)
  expect(files.tasks(`${ROOT}/${MONTH}/${dayOf(NOW)}.2.md`)).toHaveLength(1)
  expect(files.days(monthFile()).reduce((sum, d) => sum + d.total.tasks, 0)).toBe(3)
})

// ---- L6: a file that keeps changing or stays held

test('a file that always changes under the write is tried 8 times, with pauses from the second miss, then told', async ($, on) => {
  const { clock, world, files, notices } = host(on)
  files.state.alwaysMiss = `${dayOf(NOW)}.md`
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  const answering = $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
  await clock.settle()
  // the second try follows the first miss at once; the third waits for the clock
  expect(files.state.conditional).toBe(2)
  for (let i = 0; i < 20; i++) await clock.advance(100)
  const answered = await answering

  expect(files.state.conditional).toBe(8)
  expect(answered).toEqual({ text: 'ok' })
  expect(notices()).toHaveLength(2)
  expect(world.debug).toHaveLength(1)
  expect(world.debug[0]).toStartWith('statistics not written: ')
  expect(world.debug[0]).toContain('gave up after 8 tries')
  expect(files.read(monthFile())).toBeUndefined()
})

test('a write refused because the file is held (ELOCKED, EBUSY) is tried again and lands', async ($, on) => {
  const { clock, world, files, tasks } = host(on)
  await $.session.start(START)
  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  files.state.writeErrors = ['ELOCKED', 'EBUSY']
  const answering = $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
  for (let i = 0; i < 10; i++) await clock.advance(100)
  await answering

  expect(files.state.writeErrors).toEqual([])
  expect(tasks()).toHaveLength(1)
  expect(files.days(monthFile())).toHaveLength(1)
  expect(world.debug).toEqual([])
})

test('a write refused for another reason is not tried again, and is told', async ($, on) => {
  const { clock, world, files, tasks } = host(on)
  await $.session.start(START)
  files.state.writeErrors = ['EACCES']
  await oneTask($, clock, 't1')

  expect(tasks()).toEqual([])
  expect(files.state.conditional).toBe(0)
  expect(world.debug).toHaveLength(1)
  expect(world.debug[0]).toContain('EACCES')
})

test('a month that cannot be written still lets the README be written, and is told', async ($, on) => {
  const { clock, world, files, tasks } = host(on)
  files.state.failWrite = path => (path === monthFile() ? 'EACCES' : undefined)
  await $.session.start(START)
  const answered = await oneTask($, clock, 't1')

  expect(answered).toEqual({ text: 'ok' })
  expect(tasks()).toHaveLength(1)
  expect(files.read(monthFile())).toBeUndefined()
  expect(files.read(`${ROOT}/README.md`)).toContain('# Claude Code usage statistics')
  expect(world.debug).toHaveLength(1)
  expect(world.debug[0]).toContain(monthFile())
})

// ---- L7: a folder spelled for the other system

test('USAGE_METER_DIR spelled for Windows is passed over on macOS, and the default folder is used', async ($, on) => {
  const { clock, files, tasks } = host(on, { env: { HOME, USAGE_METER_DIR: 'C:\\Users\\dev\\usage' } })
  await $.session.start(START)
  await oneTask($, clock, 't1')

  expect(tasks()).toHaveLength(1)
  expect(files.paths().every(path => path.startsWith(`${ROOT}/`))).toBe(true)
})

test('USAGE_METER_DIR spelled for macOS or Linux is passed over on Windows, and the default folder is used', async ($, on) => {
  const { clock, files } = host(on, {
    env: { USERPROFILE: 'C:\\Users\\dev', USAGE_METER_DIR: '/Users/dev/usage' },
    platform: 'windows',
  })
  await $.session.start(START)
  await oneTask($, clock, 't1')

  const root = 'C:\\Users\\dev\\.claude\\statistics'
  expect(files.tasks(files.ending(dayFile(NOW, root, '\\')))).toHaveLength(1)
  expect(files.paths().every(path => path.includes(`${root}\\`))).toBe(true)
  expect(files.paths().some(path => path.includes('/Users/dev/usage'))).toBe(false)
})

// ---- L8: text that tries to break a table

test('Markdown, a bar, backticks, a link, a tag and the block\'s end in a prompt or a branch break nothing', async ($, on) => {
  const prompt = 'see [the docs](https://example.com) *now* a|b `x` <b>bold</b> --> \\| end'
  const branch = 'fix/a|b-`c`-[d](e)-<i>-->'
  const { clock, world, files, tasks } = host(on)
  world.copy = copyOf(WORK, branch)
  await $.session.start(START)
  await oneTask($, clock, 't1', prompt)

  // the record holds the text as it was
  expect(tasks()[0]).toMatchObject({ prompt, branch })
  const day = files.read(dayFile()) ?? ''
  // the block ends where the mod ends it, and is read back whole
  expect(day.split('\n').filter(line => line.trim() === '-->')).toHaveLength(1)
  expect(times(day, '-->')).toBe(1)
  expect(blockOf(day, isTask)).toMatchObject({ isClosed: true, kept: [], tail: '' })

  const header = day.split('\n').find(line => line.startsWith('| Time | Session |')) ?? ''
  const row = day.split('\n').find(line => line.includes('the docs')) ?? ''
  const cells = cellsOf(row)
  expect(cells).toHaveLength(cellsOf(header).length)
  expect(cells[1]).toBe(`\`${SESSION.slice(0, 8)}\``)
  // no mark is left bare: what is not escaped is no link, emphasis, code or tag
  for (const cell of [cells[6] ?? '', cells[11] ?? '']) {
    expect(cell.replace(/\\./g, '')).not.toMatch(/[[\]*`<>|]/)
  }
  expect(cells[11]).toContain('\\[the docs\\](https://example.com)')
  expect(cells[11]).toContain('&lt;b&gt;bold&lt;/b&gt; --&gt;')
  expect(cells[6]).toContain('fix/a\\|b-\\`c\\`')
})

// ---- record() and amend(), directly

test('record() never replaces a newer snapshot of a task with an older one, and takes a newer one', async () => {
  const disk = bench()
  const id = `${THEIRS}@${NOW}`
  await record(disk.$, PLACE, other(id, NOW, { end: NOW + 10_000, prompt: 'newer' }))
  await record(disk.$, PLACE, other(id, NOW, { end: NOW + 5_000, prompt: 'older' }))
  expect(disk.tasks(dayFile()).map(task => task.prompt)).toEqual(['newer'])

  await record(disk.$, PLACE, other(id, NOW, { end: NOW + 20_000, prompt: 'newest' }))
  expect(disk.tasks(dayFile()).map(task => task.prompt)).toEqual(['newest'])
  expect(disk.days(monthFile())[0]).toMatchObject({ total: { tasks: 1 } })
})

test('amend() adds to a task that stands and never creates one', async () => {
  const disk = bench()
  const id = `${THEIRS}@${NOW}`
  const grow = (task: TaskRecord): TaskRecord => ({ ...task, agentRuns: task.agentRuns + 1 })

  await amend(disk.$, PLACE, { id, start: NOW }, grow)
  expect(disk.paths()).toEqual([])

  await record(disk.$, PLACE, other(id, NOW))
  await amend(disk.$, PLACE, { id, start: NOW }, grow)
  await amend(disk.$, PLACE, { id: `${THEIRS}@${NOW + 1}`, start: NOW + 1 }, grow)
  expect(disk.tasks(dayFile())).toEqual([other(id, NOW, { agentRuns: 1 })])
  expect(disk.days(monthFile())[0]).toMatchObject({ total: { tasks: 1, agentRuns: 1 } })
})

// ---- amend through the hooks: a subagent that outlived its task

// t1 starts subagent A and answers; t2 begins and answers; A ends after that.
async function outlived($: Engine, clock: { advance: (ms: number) => Promise<void> }, between?: () => void) {
  await $.prompt.submit(typed('start the long job'))
  await $.turn.start({ text: 'start the long job', turnId: 't1' })
  await $.turn.start({ text: 'long job', turnId: 'a1', agentId: 'A' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 5_000, usage(5, 50, 900, 45)))
  await clock.advance(MIN)
  await oneTask($, clock, 't2', 'something else')
  between?.()
  await clock.advance(MIN)
  await $.turn.complete(done('a1', 2 * MIN, usage(1, 10, 100, 0, 'claude-haiku-5-5'), 'A'))
}

test('a subagent that outlived its task adds its tokens to that task\'s record, ending it later', async ($, on) => {
  const { clock, tasks } = host(on)
  await $.session.start(START)
  await outlived($, clock)

  const [first, second] = tasks()
  expect(tasks()).toHaveLength(2)
  expect(first).toMatchObject({
    id: `${SESSION}@${NOW}`,
    agentRuns: 1,
    end: NOW + 5_000 + MIN + 5_000 + MIN,
    tokens: { input: 6, output: 60, cacheRead: 1_000, cacheWrite: 45 },
  })
  expect(first?.byModel['claude-haiku-5-5']).toEqual({ input: 1, output: 10, cacheRead: 100, cacheWrite: 0 })
  expect(second).toMatchObject({ agentRuns: 0, tokens: { input: 5, output: 50, cacheRead: 900, cacheWrite: 45 } })
})

test('a later end already in the record is kept when the subagent\'s work is added', async ($, on) => {
  const { clock, files, tasks } = host(on)
  const later = NOW + DAY_MS / 2
  await $.session.start(START)
  await outlived($, clock, () => {
    // the task's record was corrected meanwhile to end later than the subagent will
    const standing = files.tasks(dayFile())
    const changed = standing.map(task => (task.id === `${SESSION}@${NOW}` ? { ...task, end: later } : task))
    files.put(dayFile(), drawDay(dayRecord(dayOf(NOW), NOW + 3 * MIN, 9, changed), changed, [], ''))
  })

  expect(tasks()[0]).toMatchObject({ id: `${SESSION}@${NOW}`, agentRuns: 1, end: later })
})

test('a subagent whose task has no record left creates none', async ($, on) => {
  const { clock, files, tasks } = host(on)
  await $.session.start(START)
  await outlived($, clock, () => {
    const rest = files.tasks(dayFile()).filter(task => task.id !== `${SESSION}@${NOW}`)
    files.put(dayFile(), drawDay(dayRecord(dayOf(NOW), NOW + 3 * MIN, 9, rest), rest, [], ''))
  })

  expect(tasks().map(task => task.id)).not.toContain(`${SESSION}@${NOW}`)
  expect(tasks()).toHaveLength(1)
  expect(files.days(monthFile())[0]).toMatchObject({ total: { tasks: 1 } })
})
