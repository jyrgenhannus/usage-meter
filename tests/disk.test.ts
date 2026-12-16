import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { amend, blockOf, bytesOf, dayOf, dayRecord, drawDay, drawMonth, isDay, isTask, record } from '../hooks/ledger'
import type { TaskRecord } from '../hooks/ledger'
import { NOW, ROOT, dayFile, monthFile } from './kit'

// The statistics files on a disk that behaves as real ones do: sizes in the bytes UTF-8
// writes, modification times as coarse as some file systems keep them, several sessions
// at once, files a person edits, deletes, restores or that a crash cuts short.

const DAY_MS = 86_400_000
const KEPT = '## Text that was in this file before'
const place = { root: ROOT, sep: '/' as const }
const day = dayOf(NOW)
const month = day.slice(0, 7)
// days of the same month that are not this one, all on one side of it
const side = new Date(NOW).getDate() > 15 ? -1 : 1
const OTHER = NOW + side * 2 * DAY_MS
const THIRD = NOW + side * 3 * DAY_MS
const partPath = (n: number, ms = NOW) => {
  const d = dayOf(ms)

  return `${ROOT}/${d.slice(0, 7)}/${n > 1 ? `${d}.${n}.md` : `${d}.md`}`
}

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
const at = (id: string, ms: number, change: Partial<TaskRecord> = {}) =>
  task(id, { id: `${id}@${ms}`, start: ms, end: ms + 1, ...change })

const utf8 = new TextEncoder()
const fromUtf8 = new TextDecoder()

type Gate = {
  before?: (who: string, op: string, path: string) => Promise<void> | void
  failWrite?: (who: string, path: string, text: string) => string | undefined
}

// One disk that several sessions write, each through an engine of its own. Unlike the
// kit's, a file holds what UTF-8 makes of the text (a lone half of a pair becomes U+FFFD),
// its size is that many bytes, and its modification time is kept to `grain` ms.
function realDisk(seed: Record<string, string> = {}, options: { grain?: number; isCut?: boolean } = {}) {
  const grain = options.grain ?? 1
  const held = new Map<string, { text: string; version: number; mtimeMs: number; size: number }>()
  let minted = 0
  let now = NOW
  // each write a millisecond after the one before
  const put = (path: string, text: string, mtimeMs?: number) => {
    const bytes = utf8.encode(text)
    minted += 1
    held.set(path, {
      text: fromUtf8.decode(bytes),
      version: minted,
      mtimeMs: mtimeMs ?? Math.floor((NOW + minted) / grain) * grain,
      size: bytes.length,
    })
  }
  for (const [path, text] of Object.entries(seed)) put(path, text)
  const gate: Gate = {}
  const reads: string[] = []
  const missing = (call: string, path: string) => new Error(`${call} ${path} failed: ENOENT`)
  // a folder the listing shows, though nothing in it is a file
  const folders = new Set<string>()
  const make = (who: string): EngineInterface =>
    ({
      clock: { now: async () => ++now, sleep: async () => undefined },
      fs: {
        stat: async (path: string) => {
          await gate.before?.(who, 'stat', path)
          const file = held.get(path)
          if (file === undefined) throw missing('fs.stat', path)

          return { kind: 'file', size: file.size, mtimeMs: file.mtimeMs, isLink: false, version: file.version }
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
              size: file.size,
              mtimeMs: file.mtimeMs,
              isLink: false,
            }))
          for (const folder of folders) {
            if (folder.startsWith(`${path}/`)) entries.push({ name: folder.slice(path.length + 1), kind: 'directory', size: 0, mtimeMs: now, isLink: false })
          }
          if (entries.length === 0) throw missing('fs.list', path)

          return entries
        },
        write: async (path: string, text: string, opts?: { ifVersion: number }) => {
          await gate.before?.(who, 'write', path)
          const why = gate.failWrite?.(who, path, text)
          if (why !== undefined) {
            if (options.isCut === true) put(path, text.slice(0, Math.floor(text.length / 2)))
            throw new Error(`fs.write ${path} failed: ${why}`)
          }
          const standing = held.get(path)?.version ?? 0
          if (opts !== undefined && standing !== opts.ifVersion) return { isSet: false, version: standing }
          put(path, text)

          return opts === undefined ? undefined : { isSet: true, version: minted }
        },
      },
    }) as unknown as EngineInterface

  return {
    make,
    gate,
    put,
    reads,
    folders,
    text: (path: string) => held.get(path)?.text ?? '',
    remove: (path: string) => void held.delete(path),
    has: (path: string) => held.has(path),
    mtime: (path: string) => held.get(path)?.mtimeMs ?? 0,
    tasks: (path: string) => blockOf(held.get(path)?.text ?? '', isTask).rows,
    days: (path: string) => blockOf(held.get(path)?.text ?? '', isDay).rows,
  }
}

type RealDisk = ReturnType<typeof realDisk>

// How many tasks the month holds for a day, over the day's files.
const inMonth = (disk: RealDisk, ms = NOW) =>
  disk
    .days(monthFile(ms))
    .filter(d => d.day === dayOf(ms))
    .reduce((n, d) => n + d.total.tasks, 0)

// The ids of a day's tasks over all its files, each as often as it stands.
const idsOver = (disk: RealDisk, parts: number) =>
  Array.from({ length: parts }, (_, i) => disk.tasks(partPath(i + 1)).map(r => r.id)).flat()

const times = (text: string, part: string) => text.split(part).length - 1
const drawn = (tasks: TaskRecord[], part = 1, kept: string[] = []) =>
  drawDay(dayRecord(dayOf(tasks[0]?.start ?? NOW), NOW, 1, tasks, part), tasks, kept, '')
const above = (text: string) => text.slice(0, text.indexOf('<!-- usage-meter:data'))
const below = (text: string) => text.slice(text.indexOf('\n-->\n') + 5)

// ---- N11: a person's lines above the block

test('a heading a person adds above the block is kept, though they deleted as many of the mod’s lines', async () => {
  const lines = drawn([task('s1')]).split('\n')
  // the title and the long note go; a to-do list of the person's comes in their place
  const kept = lines.filter(line => !line.startsWith('# Claude Code usage · ') && !line.startsWith('Written by the usage-meter mod '))
  kept.splice(kept.findIndex(line => line.startsWith('<!-- usage-meter:data')), 0, '## Tasks', '- [ ] check ABC-1 with the team', '')
  const disk = realDisk({ [dayFile()]: kept.join('\n') })
  await record(disk.make('A'), place, at('s2', NOW + 1))
  const text = disk.text(dayFile())
  expect(below(text)).toBe(`\n${KEPT}\n\n## Tasks\n- [ ] check ABC-1 with the team\n`)
})

test('a person’s lines move below the block once and stay put, in a day file and a month file, written again and again', async () => {
  const t = task('s1')
  const rec = dayRecord(day, NOW, 1, [t])
  const note = (drawing: string, words: string) => {
    const lines = drawing.split('\n')
    lines.splice(1, 0, '', words, '| my | table |', '## Tasks')
    return lines.join('\n')
  }
  const disk = realDisk({
    [dayFile()]: note(drawn([t]), 'day note'),
    [monthFile()]: note(drawMonth(month, NOW, [rec], [], ''), 'month note'),
  })
  for (let i = 1; i <= 4; i++) await record(disk.make('A'), place, at(`s${i + 1}`, NOW + i))
  for (const [path, words] of [
    [dayFile(), 'day note'],
    [monthFile(), 'month note'],
  ] as const) {
    const text = disk.text(path)
    expect(below(text), path).toBe(`\n${KEPT}\n\n${words}\n| my | table |\n## Tasks\n`)
    expect(times(text, KEPT)).toBe(1)
    expect(times(text, words)).toBe(1)
    expect(above(text)).not.toContain(words)
  }
})

test('a file of the earlier build, whose block does not count its lines, keeps a person’s table and heading once', async () => {
  const t = task('s1')
  // the earlier build's header: no `lines`
  const old = drawn([t]).replace(/,"lines":\d+/, '')
  expect(old).not.toContain('"lines"')
  const lines = old.split('\n')
  lines.splice(2, 0, '## Tasks', '| Budget | $100 |', '')
  const disk = realDisk({ [dayFile()]: lines.join('\n') })
  for (let i = 1; i <= 3; i++) await record(disk.make('A'), place, at(`s${i + 1}`, NOW + i))
  const text = disk.text(dayFile())
  // the redraw matches the person's heading with the mod's own, which comes later: their
  // lines are all kept, though their heading now follows their table
  expect(below(text)).toBe(`\n${KEPT}\n\n| Budget | $100 |\n## Tasks\n`)
  expect(blockOf(text, isTask).header.lines).toBe(above(text).split('\n').filter(line => line.trim() !== '').length)
})

test('a header whose line count is wrong, a blank line added or a line equal to the mod’s, lose nothing and add nothing of the mod’s', async () => {
  const t = task('s1')
  const plain = drawn([t])
  const count = blockOf(plain, isTask).header.lines
  const cases: [string, string, string][] = [
    // the count says more lines than were drawn, and a person added one
    ['wrong count', plain.replace(`"lines":${count}`, `"lines":${count + 5}`).replace('## By origin', 'my own line\n\n## By origin'), `\n${KEPT}\n\nmy own line\n`],
    ['blank line', plain.replace('## By origin', '\n\n## By origin'), ''],
    ['equal to the mod’s', plain.replace('## By origin', '## Sessions\n\n## By origin'), `\n${KEPT}\n\n## Sessions\n`],
  ]
  for (const [name, seeded, tail] of cases) {
    const disk = realDisk({ [dayFile()]: seeded })
    await record(disk.make('A'), place, at('s2', NOW + 1))
    await record(disk.make('A'), place, at('s3', NOW + 2))
    expect(below(disk.text(dayFile())), name).toBe(tail)
    expect(disk.tasks(dayFile()), name).toHaveLength(3)
  }
})

test('a table’s rule drawn once more than this version draws it, in a drawing that is not this version’s, is not kept as a person’s text', async () => {
  const lines = drawn([task('s1')]).split('\n')
  const rule = lines.findIndex(line => /^\|[\s:|-]+\|$/.test(line))
  expect(rule).toBeGreaterThan(0)
  // as another version drew it: a note of this version's is not there, and a table's rule is there twice
  const old = lines.filter(line => !line.startsWith('Written by the usage-meter mod '))
  expect(old.length).toBe(lines.length - 1)
  old.splice(rule, 0, lines[rule] ?? '')
  const disk = realDisk({ [dayFile()]: old.join('\n') })
  await record(disk.make('A'), place, at('s2', NOW + 1))
  const text = disk.text(dayFile())
  expect(below(text)).toBe('')
  expect(disk.tasks(dayFile())).toHaveLength(2)
})

// ---- N12: a day in several files

// A first file of the day over the size, with a line of the block this version does not
// read to make it so.
const pad = (chars: number) => `{"v":9,"kind":"pad","text":"${'x'.repeat(chars)}"}`
const FULL = 3_300_000
const fullPart = (tasks: TaskRecord[], part = 1) => drawn(tasks, part, [pad(FULL)])

test('a task whose record is in the day’s second file is not recorded again in a first file a person deleted', async () => {
  const x = at('xxxxxxxx', NOW + 10)
  const y = at('yyyyyyyy', NOW + 20)
  const disk = realDisk({ [partPath(1)]: fullPart([x]), [partPath(2)]: drawn([y], 2) })
  // the first file is large and old: a person deletes it
  disk.remove(partPath(1))
  await record(disk.make('A'), place, { ...y, end: y.end + 5 })
  await amend(disk.make('A'), place, { id: y.id, start: y.start }, r => ({ ...r, agentRuns: r.agentRuns + 1 }))
  expect(disk.has(partPath(1))).toBe(false)
  expect(disk.tasks(partPath(2)).map(r => [r.id, r.end, r.agentRuns])).toEqual([[y.id, y.end + 5, 1]])
  expect(inMonth(disk)).toBe(1)
})

test('a sticky full flag sends new tasks on to the third file, and updates and amend() find each task where it is', async () => {
  const one = at('one11111', NOW + 1)
  const two = at('two22222', NOW + 2)
  const disk = realDisk({ [partPath(1)]: fullPart([one]), [partPath(2)]: fullPart([two], 2) })
  // no flag in either: full by their size alone, as when first read by this build
  for (const n of [1, 2]) expect(blockOf(disk.text(partPath(n)), isTask).header.isFull).toBe(false)
  await record(disk.make('A'), place, at('new33333', NOW + 3))
  // a person trims the second file by hand: its flag keeps it full
  await record(disk.make('A'), place, { ...two, end: two.end + 1 })
  expect(blockOf(disk.text(partPath(2)), isTask).header.isFull).toBe(true)
  const trimmed = disk.text(partPath(2)).replace(pad(FULL), '')
  disk.put(partPath(2), trimmed)
  await record(disk.make('B'), place, at('new44444', NOW + 4))
  await record(disk.make('B'), place, { ...one, end: one.end + 1 })
  await amend(disk.make('B'), place, { id: two.id, start: two.start }, r => ({ ...r, agentRuns: 7 }))
  await amend(disk.make('B'), place, { id: `new33333@${NOW + 3}`, start: NOW + 3 }, r => ({ ...r, agentRuns: 9 }))
  await amend(disk.make('B'), place, { id: `none@${NOW + 5}`, start: NOW + 5 }, r => ({ ...r, agentRuns: 1 }))
  expect(disk.tasks(partPath(1)).map(r => [r.id, r.end])).toEqual([[one.id, one.end + 1]])
  expect(disk.tasks(partPath(2)).map(r => [r.id, r.agentRuns])).toEqual([[two.id, 7]])
  expect(disk.tasks(partPath(3)).map(r => [r.id, r.agentRuns])).toEqual([
    [`new33333@${NOW + 3}`, 9],
    [`new44444@${NOW + 4}`, 0],
  ])
  const ids = idsOver(disk, 4)
  expect(new Set(ids).size).toBe(ids.length)
  expect(inMonth(disk)).toBe(4)
  const row = disk.text(monthFile()).split('\n').find(line => line.startsWith(`| [${day}]`)) ?? ''
  expect(row).toContain(`· [part 2](${month}/${day}.2.md) · [part 3](${month}/${day}.3.md)`)
})

test('two sessions that both read the first file just under the size put their tasks in it and the next file, once each', async () => {
  // a first file a few hundred bytes under the size: the next task takes it over
  const x = at('xxxxxxxx', NOW + 1)
  const base = bytesOf(drawn([x], 1, [pad(0)]))
  const seeded = drawn([x], 1, [pad(FULL - base - 300)])
  expect(bytesOf(seeded)).toBeLessThan(FULL)
  const disk = realDisk({ [partPath(1)]: seeded })
  let stalled = 0
  const both = new Promise<void>(resolve => {
    disk.gate.before = async (who, op, path) => {
      // each has read the first file before either writes it
      if (op === 'write' && path === partPath(1) && stalled < 2) {
        stalled += 1
        if (stalled === 2) resolve()
        await both
      }
    }
  })
  await Promise.all([record(disk.make('A'), place, at('aaaaaaaa', NOW + 2)), record(disk.make('B'), place, at('bbbbbbbb', NOW + 3))])
  expect(blockOf(disk.text(partPath(1)), isTask).header.isFull).toBe(true)
  const ids = idsOver(disk, 3)
  expect(ids.sort()).toEqual([`aaaaaaaa@${NOW + 2}`, `bbbbbbbb@${NOW + 3}`, x.id].sort())
  expect(disk.tasks(partPath(2))).toHaveLength(1)
  expect(inMonth(disk)).toBe(3)
})

// ---- N13: the month caught up from its days

test('a day file whose read failed once is taken in later, though a newer day file was taken in meanwhile', async () => {
  const disk = realDisk()
  await record(disk.make('A'), place, at('s0', OTHER))
  await record(disk.make('A'), place, at('s1', NOW))
  // B adds to the other day, then to a third, and neither month write lands
  disk.gate.failWrite = (who, path) => (who === 'B' && path === monthFile() ? 'EIO' : undefined)
  await record(disk.make('B'), place, at('s2', OTHER + 1)).catch(() => undefined)
  await record(disk.make('B'), place, at('s3', THIRD)).catch(() => undefined)
  disk.gate.failWrite = undefined
  // C's read of the other day fails once, while the third day's read goes through
  let isFirst = true
  disk.gate.before = (who, op, path) => {
    if (who === 'C' && op === 'read' && path === partPath(1, OTHER) && isFirst) {
      isFirst = false
      throw new Error(`fs.read ${path} failed: EIO`)
    }
  }
  await record(disk.make('C'), place, at('s4', NOW + 1))
  expect(isFirst).toBe(false)
  await record(disk.make('C'), place, at('s5', NOW + 2))
  await record(disk.make('C'), place, at('s6', NOW + 3))
  expect(disk.tasks(partPath(1, OTHER))).toHaveLength(2)
  expect(inMonth(disk, OTHER)).toBe(2)
  expect(inMonth(disk, THIRD)).toBe(1)
})

test('two sessions whose drawings of one day have the same size, each skipping its own read, leave the month at the later drawing', async () => {
  const disk = realDisk()
  const x = at('xxxxxxxx', NOW + 1)
  await record(disk.make('A'), place, x)
  // A redraws the day, then B redraws it with a record of the same length, before either month write
  const reached = { a: () => undefined as void, b: () => undefined as void }
  const aAtMonth = new Promise<void>(resolve => (reached.a = resolve))
  const bAtMonth = new Promise<void>(resolve => (reached.b = resolve))
  disk.gate.before = async (who, op, path) => {
    if (op !== 'stat' || path !== monthFile()) return
    if (who === 'A') {
      reached.a()
      await bAtMonth
    }
    if (who === 'B') reached.b()
  }
  const a = record(disk.make('A'), place, { ...x, end: x.end + 1, aiMs: 61_000 })
  await aAtMonth
  const b = record(disk.make('B'), place, { ...x, end: x.end + 2, aiMs: 62_000 })
  await Promise.all([a, b])
  const rows = disk.days(monthFile())
  expect(rows).toHaveLength(1)
  expect(rows[0]?.total.aiMs).toBe(62_000)
  expect(disk.tasks(dayFile())[0]?.aiMs).toBe(62_000)
})

test('a month file deleted, or emptied, is rebuilt whole from the day files and their parts, whatever else the folder holds', async () => {
  for (const gone of ['deleted', 'emptied'] as const) {
    const disk = realDisk({
      [partPath(1, OTHER)]: drawn([at('o1', OTHER)]),
      [partPath(1)]: fullPart([at('d1', NOW + 1)]),
      [partPath(2)]: drawn([at('d2', NOW + 2)], 2),
      // what else a folder holds: a Finder file, a note, a backup copy, another month's day
      [`${ROOT}/${month}/.DS_Store`]: 'binary',
      [`${ROOT}/${month}/notes.md`]: '# my notes\n',
      [`${ROOT}/${month}/${day}.md.bak`]: drawn([at('bak', NOW + 9)]),
      [`${ROOT}/${month}/2001-01-01.md`]: drawn([at('old', Date.UTC(2001, 0, 1, 12))]),
    })
    disk.folders.add(`${ROOT}/${month}/${day}.9.md`)
    if (gone === 'emptied') disk.put(monthFile(), '')
    await record(disk.make('A'), place, at('o2', OTHER + 1))
    expect(inMonth(disk, OTHER), gone).toBe(2)
    expect(inMonth(disk), gone).toBe(2)
    expect(disk.days(monthFile()).map(d => d.day).sort(), gone).toEqual([dayOf(OTHER), day, day].sort())
  }
})

test('a listing that fails leaves the month at what it holds and its own day, and the next listing catches it up', async () => {
  const disk = realDisk()
  await record(disk.make('A'), place, at('s0', NOW))
  disk.gate.failWrite = (who, path) => (who === 'B' && path === monthFile() ? 'EIO' : undefined)
  await record(disk.make('B'), place, at('s1', OTHER)).catch(() => undefined)
  disk.gate.failWrite = undefined
  disk.gate.before = (who, op, path) => {
    if (op === 'list') throw new Error(`fs.list ${path} failed: EACCES`)
  }
  await record(disk.make('A'), place, at('s2', NOW + 1))
  expect(inMonth(disk)).toBe(2)
  expect(inMonth(disk, OTHER)).toBe(0)
  disk.gate.before = undefined
  await record(disk.make('A'), place, at('s3', NOW + 2))
  expect(inMonth(disk, OTHER)).toBe(1)
})

test('a month write that always misses changes no seen time, and the next one that lands takes every day in', async () => {
  const disk = realDisk()
  await record(disk.make('A'), place, at('s0', NOW))
  const seen = blockOf(disk.text(monthFile()), isDay).header.seen
  let misses = 0
  disk.gate.before = (who, op, path) => {
    // another session lands a write first, every time
    if (op === 'write' && path === monthFile() && who === 'B') {
      misses += 1
      disk.put(monthFile(), disk.text(monthFile()))
    }
  }
  const why = await record(disk.make('B'), place, at('s1', OTHER)).then(
    () => '',
    err => String(err),
  )
  expect(why).toContain('gave up after 8 tries')
  expect(misses).toBe(8)
  expect(blockOf(disk.text(monthFile()), isDay).header.seen).toBe(seen)
  disk.gate.before = undefined
  await record(disk.make('A'), place, at('s2', NOW + 1))
  expect(inMonth(disk, OTHER)).toBe(1)
  expect(inMonth(disk)).toBe(2)
})

test('a day file restored from a backup with an old time is taken in when the month does not hold it', async () => {
  const disk = realDisk()
  // the month takes in another day's file first, so there is a time it has seen
  disk.put(partPath(1, THIRD), drawn([at('t1', THIRD)]), NOW)
  await record(disk.make('A'), place, at('s0', NOW))
  await record(disk.make('A'), place, at('s1', NOW + 1))
  expect(inMonth(disk, THIRD)).toBe(1)
  expect(blockOf(disk.text(monthFile()), isDay).header.seen).toBe(NOW)
  // restored as it was, with the time it had then: older than what the month has seen
  disk.put(partPath(1, OTHER), drawn([at('o1', OTHER), at('o2', OTHER + 1)]), NOW - DAY_MS)
  await record(disk.make('A'), place, at('s2', NOW + 2))
  expect(inMonth(disk, OTHER)).toBe(2)
})

test('a day file a person deletes keeps its row in the month', async () => {
  // the month is caught up from the files there are; it is never told a file went
  const disk = realDisk()
  await record(disk.make('A'), place, at('s0', OTHER))
  disk.remove(partPath(1, OTHER))
  await record(disk.make('A'), place, at('s1', NOW))
  expect(inMonth(disk, OTHER)).toBe(1)
})

// ---- N14: sizes and what a disk does to text

// Text of every kind these files can hold: ASCII, two- and three-byte characters, pairs,
// lone halves of pairs, combining marks.
function generated(seed: number, length: number): string {
  let state = seed
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state
  }
  const pools = [
    () => String.fromCharCode(32 + (next() % 95)),
    () => String.fromCharCode(0x80 + (next() % 0x780)),
    () => String.fromCharCode(0x800 + (next() % 0xd000)),
    () => String.fromCodePoint(0x1f300 + (next() % 0x300)),
    () => '中文字'.charAt(next() % 3),
    () => 'é',
    () => String.fromCharCode(0xd800 + (next() % 0x400)), // a lone high half
    () => String.fromCharCode(0xdc00 + (next() % 0x400)), // a lone low half
    () => '﻿\r\n\u0000',
  ]
  let text = ''
  while (text.length < length) text += pools[next() % pools.length]?.() ?? ''

  return text
}

test('bytesOf is the UTF-8 length of text without lone halves of pairs', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const text = generated(seed, 300).replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    expect(bytesOf(text), `seed ${seed}`).toBe(utf8.encode(text).length)
  }
})

test('bytesOf counts a lone half of a pair as the three bytes UTF-8 writes for it', () => {
  for (const text of ['\ud83d', 'a\ude00b', '\ud83d…', generated(7, 500)]) {
    expect(bytesOf(text), JSON.stringify(text)).toBe(utf8.encode(text).length)
  }
})

test('a record reads the day’s own file once, though a cell holds half of an emoji', async () => {
  // half of an emoji, as a text cut in the middle of one holds it
  const prompt = `${'a'.repeat(79)}\ud83d…`
  const disk = realDisk()
  await record(disk.make('A'), place, at('s1', NOW, { prompt }))
  disk.reads.length = 0
  await record(disk.make('A'), place, at('s2', NOW + 1))
  expect(disk.reads.filter(line => line.endsWith(`${day}.md`))).toHaveLength(1)
})

test('a file with NULs after its block, or cut inside a record line, gives what it holds and keeps what follows', async () => {
  const t1 = task('s1')
  const t2 = task('s2', { id: `s2@${NOW + 1}`, start: NOW + 1 })
  const whole = drawn([t1, t2])
  const disk = realDisk({ [dayFile()]: `${whole}\u0000\u0000\u0000` })
  await record(disk.make('A'), place, at('s3', NOW + 2))
  expect(disk.tasks(dayFile())).toHaveLength(3)
  expect(disk.text(dayFile())).not.toContain(KEPT)

  // cut inside the second record's line: the first is read, the half line is kept as is
  const cut = whole.slice(0, whole.indexOf('"session":"s2"') + 5)
  const read = blockOf(cut, isTask)
  expect(read.rows.map(r => r.id)).toEqual([t1.id])
  expect(read.isClosed).toBe(false)
  const second = realDisk({ [dayFile()]: cut })
  await record(second.make('A'), place, at('s3', NOW + 2))
  const text = second.text(dayFile())
  expect(blockOf(text, isTask).rows.map(r => r.session)).toEqual(['s1', 's3'])
  expect(blockOf(text, isTask).kept).toEqual([read.kept[0]])
  expect(text).not.toContain(KEPT)
})

test('CRLF, a byte order mark and mixed line ends in a month file read as drawn', async () => {
  const t = task('s1')
  const month1 = drawMonth(month, NOW, [dayRecord(day, NOW, 1, [t])], [], '', NOW)
  const mixed = month1
    .split('\n')
    .map((line, i) => (i % 3 === 0 ? `${line}\r` : line))
    .join('\n')
  for (const saved of [`﻿${month1.replace(/\n/g, '\r\n')}`, mixed]) {
    const disk = realDisk({ [dayFile()]: drawn([t]), [monthFile()]: saved })
    await record(disk.make('A'), place, at('s2', NOW + 1))
    const text = disk.text(monthFile())
    expect(text).not.toContain(KEPT)
    expect(text).not.toContain('\r')
    expect(inMonth(disk)).toBe(2)
  }
})

test('a day file a crash cut short above its block keeps none of the mod’s tables as a person’s text', async () => {
  // disk full: the write is cut short half way, and putting back what was read fails too
  const t1 = task('s1')
  const disk = realDisk({ [dayFile()]: drawn([t1]) }, { isCut: true })
  disk.gate.failWrite = (_, path) => (path === dayFile() ? 'ENOSPC' : undefined)
  const why = await record(disk.make('A'), place, at('s2', NOW + 1)).then(
    () => '',
    err => String(err),
  )
  expect(why).toContain('ENOSPC')
  expect(disk.text(dayFile())).not.toContain('<!-- usage-meter:data')
  disk.gate.failWrite = undefined
  // space again: the next task is recorded
  await record(disk.make('A'), place, at('s3', NOW + 2))
  const text = disk.text(dayFile())
  expect(disk.tasks(dayFile()).map(r => r.session)).toEqual(['s3'])
  expect(times(text, '## Day total')).toBe(1)
  expect(times(text, '# Claude Code usage · ')).toBe(1)
  expect(text).not.toContain(KEPT)
})

// ---- speed

// Measured on the base build: some 4.5 ms a write over the burst (1 ms at its start, 7 ms
// at 300 tasks: each write redraws the whole file), and some 65 ms a write at 2,400 tasks
// (2.5 MB), two thirds of it drawing the day. The bounds leave room for a slower machine.
test('a burst of 300 tasks in one day file, and writes to a day file of 2,400 tasks, stay fast', async () => {
  const disk = realDisk()
  const started = performance.now()
  for (let i = 0; i < 300; i++) await record(disk.make('A'), place, at(`s${String(i).padStart(4, '0')}`, NOW + i, { prompt: 'p'.repeat(80) }))
  const burst = (performance.now() - started) / 300
  expect(disk.tasks(dayFile())).toHaveLength(300)

  const many = Array.from({ length: 2_400 }, (_, i) => at(`m${String(i).padStart(5, '0')}`, NOW + 1_000 + i, { jira: ['ABC-12'], jiraFrom: 'prompt', prompt: 'p'.repeat(80) }))
  const big = realDisk({ [dayFile()]: drawn(many) })
  const bigStarted = performance.now()
  for (let i = 0; i < 5; i++) await record(big.make('A'), place, at(`b${i}`, NOW + i))
  const near = (performance.now() - bigStarted) / 5
  expect(big.tasks(dayFile())).toHaveLength(2_405)
  expect(burst).toBeLessThan(30)
  expect(near).toBeLessThan(400)
})
