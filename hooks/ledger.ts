import type { EngineInterface } from 'claude-code'

import type { Counts } from '../types'
import { clock, count, counted, money, tokens, total } from './format'
import type { JiraFrom } from './jira'
import { joined } from './paths'
import type { Separator } from './paths'

// The statistics files usage-meter keeps, by default in `statistics` under Claude Code's
// configuration folder:
//
//   README.md                what the folder holds, written once
//   2026-12.md               the month: its total, a row per day, and the month by origin,
//                            Jira ticket, project and model
//   2026-12/2026-12-16.md    the day: its total, the same breakdowns, its sessions, and a
//                            row per task
//
// A file is drawn whole from the records in the comment block at its end, one JSON object
// per line: the tables are for reading, the block is the ledger, and no table is ever
// parsed back. A task's record is written when the main loop answers and written again,
// under the same id, when later work is counted in the task (a background agent's
// notification, a subagent that outlived the answer). What a subagent used after the
// session had gone on to another task is added to the record of the task it was started
// for (`amend`).
//
// `$.fs` reads and writes whole files of 4 MiB at most. A day with more tasks than one
// file holds (some thousands) goes on in `2026-12-16.2.md`, and the month adds the parts.
//
// Several sessions write the same files (terminals side by side, a scheduled run), so
// every change is stat, read, redraw, then a write that lands only while the file still
// stands at the version read (`ifVersion`), tried again on a miss. `$.fs` makes that
// atomic between Claude Code processes, not against an editor's save. The version is read
// from the file's size and times: on Windows it can repeat after an overwrite that keeps
// the modification time, and a write then lands over another session's. Nothing here
// works around that; the next record of either session draws the file whole again.

export type TaskRecord = {
  v: 1
  kind: 'task'
  id: string // the session's id, '@', when the task began (ms): unique across resumes
  session: string
  n: number // the task's number in its session, as the Session row counts them
  start: number // ms since the epoch: when the task's first turn started
  end: number // when the last turn counted in it ended
  user: string // the account name on this machine; '' where none is set
  platform: string // macos, windows, wsl, linux or unknown
  project: string // the repository's main folder, or else the working directory; ~ for home
  branch: string // '' outside a repository, or on no branch
  mode: 'interactive' | 'headless' // whether a person was at a terminal's prompt
  surfaces: string[] // what drew the session: terminal, desktop, vscode, mobile; none for a plain run
  entry: string // how the engine was started (CLAUDE_CODE_ENTRYPOINT); '' when unset
  originKind: string // the prompt's origin as the engine names it; '' when it was not heard
  origin: string // how the task came about, as the tables name it
  job: string // the scheduled job the session ran for; '' for none
  isScheduled: boolean // begun by a scheduler, not by a person
  jira: string[] // issue keys, the likeliest first
  jiraFrom: JiraFrom // what named them: the prompt, a Jira call, the session's last ticket, the branch
  byModel: Record<string, Counts> // the tokens by the model that answered
  aiMs: number
  tokens: Counts
  agentRuns: number
  usd: number | null // the /cost estimate for the task; null where there was none to read
  prompt: string // how the prompt began, credentials masked; '' when switched off
}

// What a table row adds up. A task that names several tickets is split evenly between
// them, so a ticket's row can hold parts of a task.
export type Sum = {
  tasks: number
  aiMs: number
  tokens: Counts
  agentRuns: number
  usd: number // of the tasks whose cost is known
  priced: number // how many of `tasks` those are
}

export type Breakdown = Record<string, Sum>

// A day as its month's file keeps it.
export type DayRecord = {
  v: 1
  kind: 'day'
  day: string // 2026-12-16
  part?: number // which file of the day, for a day that needed more than one; absent for the first
  at: number // when the day's file was drawn with these figures
  rev: number // which drawing of the day's file it was: of two, the later one stands
  sessions: number
  total: Sum
  scheduled: Sum
  by: { origin: Breakdown; jira: Breakdown; project: Breakdown }
  byModel: Record<string, Counts>
}

// A drawing's own line in its block.
type Header = {
  at: number // when it was drawn
  rev: number // which drawing of the file it was
  lines: number // how many lines it drew above the block, blank ones apart; 0 where it does not say
  isFull: boolean // a day's file that takes no new task any more
  seen: number // a month's file: the latest change among the day files it has taken in, by their own times
}

const OPEN = '<!-- usage-meter:data'
const CLOSE = '-->'
const NONE = '—'
const KEPT_HEAD = '## Text that was in this file before'
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

const two = (n: number) => String(n).padStart(2, '0')

// Days and times are the machine's local ones: a hooks module's `Date` runs in the
// machine's time zone. The instant itself always comes from `$.clock.now()`.

// 2026-12-16
export function dayOf(ms: number): string {
  const d = new Date(ms)

  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

// 11:34:05
export function timeOf(ms: number): string {
  const d = new Date(ms)

  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

function weekdayOf(day: string): string {
  const [y = 1970, m = 1, d = 1] = day.split('-').map(Number)

  return WEEKDAYS[new Date(y, m - 1, d).getDay()] ?? ''
}

// ---- adding up

const ZERO: Counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

function nothing(): Sum {
  return { tasks: 0, aiMs: 0, tokens: ZERO, agentRuns: 0, usd: 0, priced: 0 }
}

function plusCounts(a: Counts, b: Counts, share = 1): Counts {
  return {
    input: a.input + b.input * share,
    output: a.output + b.output * share,
    cacheRead: a.cacheRead + b.cacheRead * share,
    cacheWrite: a.cacheWrite + b.cacheWrite * share,
  }
}

function plus(a: Sum, b: Sum, share = 1): Sum {
  return {
    tasks: a.tasks + b.tasks * share,
    aiMs: a.aiMs + b.aiMs * share,
    tokens: plusCounts(a.tokens, b.tokens, share),
    agentRuns: a.agentRuns + b.agentRuns * share,
    usd: a.usd + b.usd * share,
    priced: a.priced + b.priced * share,
  }
}

function sumOf(r: TaskRecord): Sum {
  return {
    tasks: 1,
    aiMs: r.aiMs,
    tokens: r.tokens,
    agentRuns: r.agentRuns,
    usd: r.usd ?? 0,
    priced: r.usd === null ? 0 : 1,
  }
}

function added(into: Breakdown, key: string, s: Sum, share = 1): void {
  into[key] = plus(into[key] ?? nothing(), s, share)
}

function merged(parts: readonly Breakdown[]): Breakdown {
  const all: Breakdown = {}
  for (const part of parts) for (const [key, s] of Object.entries(part)) added(all, key, s)

  return all
}

function mergedModels(parts: readonly Record<string, Counts>[]): Record<string, Counts> {
  const all: Record<string, Counts> = {}
  for (const part of parts) {
    for (const [model, c] of Object.entries(part)) all[model] = plusCounts(all[model] ?? ZERO, c)
  }

  return all
}

export function dayRecord(day: string, at: number, rev: number, tasks: readonly TaskRecord[], part = 1): DayRecord {
  const by = { origin: {} as Breakdown, jira: {} as Breakdown, project: {} as Breakdown }
  let all = nothing()
  let scheduled = nothing()
  for (const r of tasks) {
    const s = sumOf(r)
    all = plus(all, s)
    if (r.isScheduled) scheduled = plus(scheduled, s)
    added(by.origin, r.origin, s)
    added(by.project, r.project, s)
    // a task on several tickets is shared out evenly: the rows still add up to the total
    const keys = r.jira.length === 0 ? [NONE] : r.jira
    for (const key of keys) added(by.jira, key, s, 1 / keys.length)
  }

  return {
    v: 1,
    kind: 'day',
    day,
    ...(part > 1 ? { part } : {}),
    at,
    rev,
    sessions: new Set(tasks.map(r => r.session)).size,
    total: all,
    scheduled,
    by,
    byModel: mergedModels(tasks.map(r => r.byModel)),
  }
}

// ---- the block at a file's end

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

const isText = (x: unknown): x is string => typeof x === 'string'
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)

function isCounts(x: unknown): x is Counts {
  return isObject(x) && [x['input'], x['output'], x['cacheRead'], x['cacheWrite']].every(isNumber)
}

function isModels(x: unknown): x is Record<string, Counts> {
  return isObject(x) && Object.values(x).every(isCounts)
}

function isSum(x: unknown): x is Sum {
  return (
    isObject(x) &&
    [x['tasks'], x['aiMs'], x['agentRuns'], x['usd'], x['priced']].every(isNumber) &&
    isCounts(x['tokens'])
  )
}

function isBreakdown(x: unknown): x is Breakdown {
  return isObject(x) && Object.values(x).every(isSum)
}

export function isTask(x: unknown): x is TaskRecord {
  return (
    isObject(x) &&
    x['v'] === 1 &&
    x['kind'] === 'task' &&
    [
      x['id'],
      x['session'],
      x['user'],
      x['platform'],
      x['project'],
      x['branch'],
      x['entry'],
      x['originKind'],
      x['origin'],
      x['job'],
      x['jiraFrom'],
      x['prompt'],
    ].every(isText) &&
    [x['n'], x['start'], x['end'], x['aiMs'], x['agentRuns']].every(isNumber) &&
    (x['mode'] === 'interactive' || x['mode'] === 'headless') &&
    (x['usd'] === null || isNumber(x['usd'])) &&
    typeof x['isScheduled'] === 'boolean' &&
    Array.isArray(x['surfaces']) &&
    x['surfaces'].every(isText) &&
    Array.isArray(x['jira']) &&
    x['jira'].every(isText) &&
    isModels(x['byModel']) &&
    isCounts(x['tokens'])
  )
}

export function isDay(x: unknown): x is DayRecord {
  const by = isObject(x) ? x['by'] : undefined

  return (
    isObject(x) &&
    x['v'] === 1 &&
    x['kind'] === 'day' &&
    isText(x['day']) &&
    (x['part'] === undefined || isNumber(x['part'])) &&
    [x['at'], x['rev'], x['sessions']].every(isNumber) &&
    isSum(x['total']) &&
    isSum(x['scheduled']) &&
    isObject(by) &&
    isBreakdown(by['origin']) &&
    isBreakdown(by['jira']) &&
    isBreakdown(by['project']) &&
    isModels(x['byModel'])
  )
}

type Block<T> = {
  rows: T[]
  kept: string[] // lines this version does not read (a newer one's, a cut one): written back
  header: Header // of the drawing read; zeros where there was none
  tail: string // what follows the block: text that was in the file before it was ours
  head: string[] // the lines above the block: our drawing, and whatever a person added to it
  isClosed: boolean // the block has its last line: the file is not one cut short
  isForeign: boolean // text with no block at all: not a file of ours as it stands
  sum: string // the digest of the lines drawn above the block, as its drawing's own line says; '' where none
}

// The records of a file's block. A line that is not one of `is`'s is kept as it is, so an
// older mod never drops what a newer one wrote.
export function blockOf<T>(text: string, is: (x: unknown) => x is T): Block<T> {
  // an editor may have saved the file with a byte order mark, or with CRLF line ends
  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  const at = lines.findIndex(line => line.startsWith(OPEN))
  const header: Header = { at: 0, rev: 0, lines: 0, isFull: false, seen: 0 }
  if (at < 0) {
    return { rows: [], kept: [], header, tail: '', head: [], isClosed: false, isForeign: text.trim() !== '', sum: '' }
  }
  const rows: T[] = []
  const kept: string[] = []
  let end = lines.length
  let isClosed = false
  let sum = ''
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (line.trim() === CLOSE) {
      end = i + 1
      isClosed = true
      break
    }
    if (line.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      value = undefined
    }
    if (isObject(value) && value['kind'] === 'file') {
      // the drawing's own line: read, and written anew with the next drawing
      if (isNumber(value['at'])) header.at = value['at']
      if (isNumber(value['rev'])) header.rev = value['rev']
      if (isNumber(value['lines'])) header.lines = value['lines']
      if (value['isFull'] === true) header.isFull = true
      if (isNumber(value['seen'])) header.seen = value['seen']
      if (isText(value['sum'])) sum = value['sum']
    } else if (is(value)) rows.push(value)
    else kept.push(line)
  }

  return {
    rows,
    kept,
    header,
    tail: lines.slice(end).join('\n').trim(),
    head: lines.slice(0, at),
    isClosed,
    isForeign: false,
    sum,
  }
}

// One record to a line, and no `-->` inside it to end the comment early.
function lineOf(record: unknown): string {
  return JSON.stringify(record).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
}

// A file's text: what is drawn above the block, then the block. The block's first line,
// the drawing's own, says how many lines were drawn: one more is a line a person added.
function paged(
  above: readonly string[],
  file: Readonly<Record<string, unknown>>,
  records: readonly unknown[],
  kept: readonly string[],
  tail: string,
): string {
  const text = above.join('\n')
  const drawn = text.split('\n').filter(line => line.trim() !== '')

  return `${text}\n\n${block([{ ...file, lines: drawn.length, sum: digest(drawn) }, ...records], kept, tail)}`
}

// A short digest (FNV-1a) of the lines that are not table rows: the drawing's own line
// keeps it, so that a heading or a note a person added in the place of a line they
// deleted is told from the drawing without drawing it again. A table row swapped for
// another is an edit of the mod's table, which does not last.
function digest(lines: readonly string[]): string {
  let h = 0x811c9dc5
  for (const line of lines) {
    if (line.startsWith('|')) continue
    for (let i = 0; i < line.length; i++) h = Math.imul(h ^ line.charCodeAt(i), 0x01000193)
    h = Math.imul(h ^ 10, 0x01000193)
  }

  return (h >>> 0).toString(36)
}

function block(records: readonly unknown[], kept: readonly string[], tail: string): string {
  return [
    `${OPEN} v1: the records the tables above are drawn from, one JSON object per line. Change a figure here, not in a table.`,
    ...records.map(lineOf),
    ...kept,
    CLOSE,
    ...(tail === '' ? [] : ['', tail]),
    '',
  ].join('\n')
}

const TITLE = '# Claude Code usage · ' // how every file of the mod's begins

// What a drawing of ours puts above the block: a title, the note, headings and table rows.
const DRAWN =
  /^(\||# Claude Code usage · |Written by the usage-meter mod |## (Day total|Month total|Days|By origin|By Jira ticket|By project|Tokens by model|Sessions|Tasks)$)/

// The lines above the block that a person added. Where the file holds the drawing its block
// makes now (`drawn`, drawn again from what was read), every other line is theirs, a table
// or a heading too; where it does not (drawn by another version, or edited), the lines that
// look like the mod's are taken for its own.
function addedTo(head: readonly string[], drawn: string): string[] {
  const left = new Map<string, number>()
  for (const line of drawn.slice(0, drawn.indexOf(OPEN)).split('\n')) {
    if (line.trim() !== '') left.set(line, (left.get(line) ?? 0) + 1)
  }
  const added: string[] = []
  for (const line of head) {
    if (line.trim() === '') continue
    const n = left.get(line) ?? 0
    if (n > 0) left.set(line, n - 1)
    else added.push(line)
  }
  const isWhole = [...left.values()].every(n => n === 0)

  // A heading or a note that is the drawing's own word for word, once more than the
  // drawing makes it, is a person's; a table's row is taken for the mod's.
  return isWhole ? added : added.filter(line => !DRAWN.test(line) || (left.has(line) && !line.startsWith('|')))
}

// A file that held something else is never drawn over: its text goes on after the block.
// So does a line a person wrote above the block, which the next drawing would not make.
// `drawn` is the file's drawing as its block makes it.
function tailOf<T>(text: string, old: Block<T>, drawn: () => string): string {
  if (old.isForeign) {
    const whole = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    if (!whole.startsWith(TITLE)) return `${KEPT_HEAD}\n\n${text.trim()}`
    // A drawing of the mod's that a failed write cut short above its block: its tables,
    // and the line the cut fell in, are not a person's text.
    const lines = whole.split('\n')
    const theirs = lines
      .slice(0, whole.endsWith('\n') ? lines.length : -1)
      .filter(line => line.trim() !== '' && !DRAWN.test(line))

    return theirs.length === 0 ? '' : `${KEPT_HEAD}\n\n${theirs.join('\n')}`
  }
  const head = old.head.filter(line => line.trim() !== '')
  // The lines as they were drawn: none was added, and the drawing need not be made again
  // to tell.
  if (head.length === old.header.lines && old.sum !== '' && digest(head) === old.sum) return old.tail
  const own = addedTo(head, drawn())
  if (own.length === 0) return old.tail
  const tail = old.tail.includes(KEPT_HEAD) ? old.tail : [old.tail, KEPT_HEAD].filter(part => part !== '').join('\n\n')

  return `${tail}\n\n${own.join('\n')}`
}

// ---- drawing

// What goes in a table cell: one line, no bar that would end the cell, no `<` that would
// open a tag or a comment in the page, and none of the marks that would make a link, an
// image or a code span of someone's text (a prompt's, a branch's).
function cell(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[\\`*[\]|]/g, '\\$&')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim()
}

// The same for a cell shown as code, where a backslash would be read as itself.
function code(text: string): string {
  return `\`${text.replace(/[\s`|<>]+/g, ' ').trim()}\``
}

function table(head: readonly string[], align: string, rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`
  const rule = [...align].map(a => (a === 'r' ? '---:' : ':---'))

  return [line(head), line(rule), ...rows.map(line)].join('\n')
}

function tokensOf(c: Counts): string {
  return Math.round(total(c)) === 0 ? '0' : counted(c)
}

// Cost is an estimate where it is known at all: a dash where no task had one, and a
// mark where only some had.
function costOf(s: Sum): string {
  if (s.tasks > 0 && s.priced === 0) return NONE
  if (s.priced < s.tasks - 1e-9) return `${money(s.usd)} (partly unknown)`

  return money(s.usd)
}

const SUM_HEAD = ['Tasks', 'AI time', 'Tokens', 'Subagent runs', 'Cost'] as const
const SUM_ALIGN = 'rrlrr'

function sumCells(s: Sum): string[] {
  return [count(s.tasks), clock(s.aiMs), tokensOf(s.tokens), count(s.agentRuns), costOf(s)]
}

function scheduledCell(s: Sum): string {
  return s.tasks === 0
    ? NONE
    : `${count(s.tasks)} ${s.tasks === 1 ? 'task' : 'tasks'} · ${clock(s.aiMs)} · ${tokens(total(s.tokens))} tokens · ${costOf(s)}`
}

// The costliest first; work on no ticket last.
function ranked(by: Breakdown): [string, Sum][] {
  return Object.entries(by).sort(
    ([a, x], [b, y]) =>
      Number(a === NONE) - Number(b === NONE) ||
      y.usd - x.usd ||
      total(y.tokens) - total(x.tokens) ||
      a.localeCompare(b),
  )
}

function breakdownTable(title: string, by: Breakdown): string {
  return table(
    [title, ...SUM_HEAD],
    `l${SUM_ALIGN}`,
    ranked(by).map(([key, s]) => [cell(key), ...sumCells(s)]),
  )
}

// Tokens alone: Claude Code gives a mod one cost for the session, not one per model.
function modelTable(byModel: Record<string, Counts>): string {
  return table(
    ['Model', 'Tokens'],
    'll',
    Object.entries(byModel)
      .sort(([a, x], [b, y]) => total(y) - total(x) || a.localeCompare(b))
      .map(([model, c]) => [cell(model), tokensOf(c)]),
  )
}

// A ticket in brackets was not named in the task: it is the one the session was on.
function ticketsOf(r: TaskRecord): string {
  if (r.jira.length === 0) return NONE
  const keys = cell(r.jira.join(', '))

  return r.jiraFrom === 'carried' ? `(${keys})` : keys
}

const short = (session: string) => code(session.slice(0, 8))
const model = (id: string) => id.replace(/^claude-/, '')

type SessionRow = { first: TaskRecord; last: TaskRecord; sum: Sum; jira: string[]; origins: string[] }

function sessionsOf(tasks: readonly TaskRecord[]): SessionRow[] {
  const rows = new Map<string, SessionRow>()
  for (const r of tasks) {
    const row = rows.get(r.session) ?? { first: r, last: r, sum: nothing(), jira: [], origins: [] }
    rows.set(r.session, {
      first: row.first,
      last: r.end >= row.last.end ? r : row.last,
      sum: plus(row.sum, sumOf(r)),
      jira: [...new Set([...row.jira, ...r.jira])],
      origins: [...new Set([...row.origins, r.origin])],
    })
  }

  return [...rows.values()]
}

const NOTE =
  'Written by the usage-meter mod as each task ends; a task is one prompt and everything Claude did for it. AI time is the time a model or a tool was working, not the time a prompt waited for a person. Cost is Claude Code’s own estimate at list prices, the figure `/cost` shows: on a subscription it is not a charge. A ticket in brackets was not named in the task itself: it is the one the session last worked on. The tables are redrawn from the records at the end of this file, so an edit to a table does not last; a note of your own is kept when it is written below that block. `README.md` in the statistics folder explains every column.'

// `isFull`: the file takes no new task any more, and says so in its block.
export function drawDay(
  record: DayRecord,
  tasks: readonly TaskRecord[],
  kept: readonly string[],
  tail: string,
  isFull = false,
): string {
  const { day } = record
  const part = record.part ?? 1
  const sorted = [...tasks].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))

  const above = [
    `${TITLE}${day} (${weekdayOf(day)})${part > 1 ? `, part ${part}` : ''}`,
    '',
    NOTE,
    '',
    '## Day total',
    '',
    table(
      ['Sessions', ...SUM_HEAD, 'Of that scheduled'],
      `r${SUM_ALIGN}l`,
      [[String(record.sessions), ...sumCells(record.total), scheduledCell(record.scheduled)]],
    ),
    '',
    '## By origin',
    '',
    breakdownTable('Origin', record.by.origin),
    '',
    '## By Jira ticket',
    '',
    breakdownTable('Jira ticket', record.by.jira),
    '',
    '## By project',
    '',
    breakdownTable('Project', record.by.project),
    '',
    '## Tokens by model',
    '',
    modelTable(record.byModel),
    '',
    '## Sessions',
    '',
    table(
      ['Session', 'Project', 'Origin', 'Jira', 'First', 'Last', ...SUM_HEAD],
      `llllll${SUM_ALIGN}`,
      sessionsOf(sorted).map(s => [
        short(s.first.session),
        cell(s.last.project),
        cell(s.origins.join(', ')),
        s.jira.length === 0 ? NONE : cell(s.jira.join(', ')),
        timeOf(s.first.start),
        timeOf(s.last.end),
        ...sumCells(s.sum),
      ]),
    ),
    '',
    '## Tasks',
    '',
    table(
      ['Time', 'Session', '#', 'Origin', 'Jira', 'Project', 'Branch', 'Tokens', 'AI time', 'Cost', 'Models', 'Prompt'],
      'llrlllllrrll',
      sorted.map(r => [
        timeOf(r.start),
        short(r.session),
        String(r.n),
        cell(r.origin),
        ticketsOf(r),
        cell(r.project),
        cell(r.branch) || NONE,
        tokensOf(r.tokens),
        clock(r.aiMs),
        r.usd === null ? NONE : money(r.usd),
        cell(Object.keys(r.byModel).map(model).join(', ')) || NONE,
        cell(r.prompt) || NONE,
      ]),
    ),
  ]
  const file = {
    v: 1,
    kind: 'file',
    of: 'day',
    day,
    ...(part > 1 ? { part } : {}),
    at: record.at,
    rev: record.rev,
    ...(isFull ? { isFull: true } : {}),
  }

  return paged(above, file, sorted, kept, tail)
}

function monthName(month: string): string {
  const [y = '', m = '1'] = month.split('-')

  return `${MONTHS[Number(m) - 1] ?? month} ${y}`
}

const partOf = (d: DayRecord) => d.part ?? 1

// What a month keeps a day's file by: the day, and which of its files.
export const keyOf = (d: DayRecord) => `${d.day}#${partOf(d)}`

// A day as its month shows it: its files added up. A session that worked across two
// files of one day is counted in each.
type WholeDay = {
  day: string
  parts: number[]
  sessions: number
  total: Sum
  scheduled: Sum
  jira: Breakdown
}

function wholeDays(sorted: readonly DayRecord[]): WholeDay[] {
  const days = new Map<string, WholeDay>()
  for (const d of sorted) {
    const whole = days.get(d.day)
    days.set(d.day, {
      day: d.day,
      parts: [...(whole?.parts ?? []), partOf(d)],
      sessions: (whole?.sessions ?? 0) + d.sessions,
      total: plus(whole?.total ?? nothing(), d.total),
      scheduled: plus(whole?.scheduled ?? nothing(), d.scheduled),
      jira: merged([whole?.jira ?? {}, d.by.jira]),
    })
  }

  return [...days.values()]
}

// `2026-12/2026-12-16.md`, and `2026-12/2026-12-16.2.md` for a day's second file
export function dayFile(day: string, part: number): string {
  return part > 1 ? `${day}.${part}.md` : `${day}.md`
}

// `seen`: the latest change among the day files taken in, by the files' own times.
export function drawMonth(
  month: string,
  at: number,
  days: readonly DayRecord[],
  kept: readonly string[],
  tail: string,
  seen = 0,
): string {
  const sorted = [...days].sort((a, b) => a.day.localeCompare(b.day) || partOf(a) - partOf(b))
  const whole = wholeDays(sorted)
  const all = sorted.reduce((s, d) => plus(s, d.total), nothing())
  const scheduled = sorted.reduce((s, d) => plus(s, d.scheduled), nothing())
  const ticketList = (d: WholeDay) => {
    const keys = ranked(d.jira)
      .map(([key]) => key)
      .filter(key => key !== NONE)
    const shown = keys.length > 6 ? `${keys.slice(0, 6).join(', ')} +${keys.length - 6}` : keys.join(', ')

    return keys.length === 0 ? NONE : cell(shown)
  }
  const links = (d: WholeDay) =>
    [
      `[${d.day}](${month}/${dayFile(d.day, 1)}) ${weekdayOf(d.day).slice(0, 3)}`,
      ...d.parts.filter(part => part > 1).map(part => `[part ${part}](${month}/${dayFile(d.day, part)})`),
    ].join(' · ')

  const above = [
    `${TITLE}${monthName(month)}`,
    '',
    `${NOTE} Each day’s own file, in the folder \`${month}\`, lists its sessions and tasks.`,
    '',
    '## Month total',
    '',
    table(
      ['Days', ...SUM_HEAD, 'Of that scheduled'],
      `r${SUM_ALIGN}l`,
      [[String(whole.length), ...sumCells(all), scheduledCell(scheduled)]],
    ),
    '',
    '## Days',
    '',
    table(
      ['Day', 'Sessions', ...SUM_HEAD, 'Of that scheduled', 'Jira tickets'],
      `lr${SUM_ALIGN}ll`,
      [...whole].reverse().map(d => [
        links(d),
        String(d.sessions),
        ...sumCells(d.total),
        scheduledCell(d.scheduled),
        ticketList(d),
      ]),
    ),
    '',
    '## By origin',
    '',
    breakdownTable('Origin', merged(sorted.map(d => d.by.origin))),
    '',
    '## By Jira ticket',
    '',
    breakdownTable('Jira ticket', merged(sorted.map(d => d.by.jira))),
    '',
    '## By project',
    '',
    breakdownTable('Project', merged(sorted.map(d => d.by.project))),
    '',
    '## Tokens by model',
    '',
    modelTable(mergedModels(sorted.map(d => d.byModel))),
  ]
  const file = { v: 1, kind: 'file', of: 'month', month, at, ...(seen > 0 ? { seen } : {}) }

  return paged(above, file, sorted, kept, tail)
}

export const README = `# Claude Code usage statistics

Kept by the usage-meter mod, which also prints two usage rows after each answer. Every
Claude Code session on this computer that loads the mod adds to these files: a terminal
session, a session in the desktop app or an editor, and a headless \`claude -p\` run that a
scheduler starts. A session that runs on another machine (in the cloud, over SSH) is not
seen here.

| File | What it holds |
| :--- | :--- |
| \`2026-12.md\` | a month: its total, one row per day, and the month by origin, by Jira ticket, by project and by model |
| \`2026-12/2026-12-16.md\` | a day: its total, the same breakdowns, its sessions, and one row per task |

A task is one prompt and everything Claude did for it, subagents included. It is filed
under the day it began, in this computer's local time. What the person adds while Claude
is still working on a prompt is part of that task.

A subagent that is still working when the next prompt begins belongs to the task that
started it: its tokens are added to that task's row when it ends. Claude Code gives one
running cost for the whole session, so the cost and the AI time of such a subagent from
then on are counted in the task that is current.

A day with more tasks than one file can hold (some thousands) continues in
\`2026-12-16.2.md\`; the month's row for the day adds the files up.

## The columns

- **AI time** is the time a model or a tool was working: not the time a prompt waited for a
  person, nor a question or a plan approval left open.
- **Tokens** are the API's own counts: input, output, and the prompt cache's reads and
  writes.
- **Cost** is Claude Code's own estimate at list prices, the figure \`/cost\` shows. Each
  response is priced at its own model's rate. On a subscription it is not a charge, and
  billing is the authority. A dash means there was no estimate to read.
- **Tokens by model** has no cost column: Claude Code gives one cost for the whole
  session, not one per model.
- **Origin** says how the task came about:
  - \`interactive\`: a person at a terminal's prompt;
  - \`desktop app\`, \`vs code\`, \`mobile app\`: a person in that app;
  - \`remote control\`, \`slack\`, \`channel · <server>\`: a person's message from elsewhere;
  - \`headless\`: a \`claude -p\` or SDK run with nobody attached;
  - \`scheduled · <job>\`: a headless run a scheduler started (see below);
  - \`scheduled · in session\`: a scheduled task or a loop firing inside a session;
  - \`another session\`, \`plugin · <name>\`: a prompt another session or a plugin sent.
- **Jira** lists the issue keys the task was about: named in the prompt, changed or read
  by a Jira tool call, or spelled by the git branch. A key in brackets was not named in
  that task: it is the ticket the session last worked on. A task with several keys is
  split evenly between them in the tables by ticket, so those rows add up to the total
  and a row can hold part of a task.

## Scheduled runs

A run counts as scheduled when its own environment names the job:
\`USAGE_METER_JOB=nightly-review\` in the scheduled task, the cron line or the wrapper
script. On macOS a launchd job is recognised without it, by the label launchd gives it. A
scheduled task that runs in the cloud is not seen here.

## Settings

Environment variables, read when a session starts. Set them in the \`env\` block of Claude
Code's \`settings.json\`, or in the environment of a job.

| Variable | What it does | Default |
| :--- | :--- | :--- |
| \`USAGE_METER_DIR\` | the folder these files are written to: an absolute path, or one that starts with \`~\` | \`statistics\` in Claude Code's configuration folder (\`~/.claude/statistics\`) |
| \`USAGE_METER_PROMPT_CHARS\` | how many characters of each prompt the task row keeps (500 at most), credentials masked; \`0\` keeps none | \`80\` |
| \`USAGE_METER_JIRA_PROJECTS\` | Jira project keys known from the start, comma-separated (\`ABC,DEMO\`): a bare \`ABC-12\` in a prompt or a branch then counts as a ticket, and so does \`abc-12\` in small letters | the projects seen in Jira links and Jira tool calls, whose keys count in a prompt as Jira writes them (\`ABC-12\`) and in a branch in any case |
| \`USAGE_METER_JOB\` | names the scheduled job a run belongs to | on macOS, the label of the launchd job that started the run; else none |
| \`USAGE_METER_USER\` | the name kept in each record | the account name on this computer |

## The records

Each file ends with a comment block holding its records, one JSON object per line. The
tables are redrawn from that block every time a task is recorded, so correct a figure in
the block, not in a table, and keep notes of your own below the block: a line written
above it is moved there. The block is also what to read for other statistics: every
task record carries its session, project, branch, origin, tickets, AI time in
milliseconds, exact token counts in all and per model, cost, and the first characters of
its prompt with credentials masked (none when \`USAGE_METER_PROMPT_CHARS\` is \`0\`). It
also names the account on this computer (or \`USAGE_METER_USER\`), the system, how Claude
Code was started and what drew the session.
`

// ---- writing

const TRIES = 8

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// `$.fs.stat` and `$.fs.read` reject with ` failed: ENOENT` last for a path that is not there.
function isMissing(err: unknown): boolean {
  return /ENOENT/.test(messageOf(err))
}

// Another call holds the file: it is tried again.
function isBusy(err: unknown): boolean {
  return /ELOCKED|EBUSY/.test(messageOf(err))
}

type Redrawn<T> = {
  text: string | null // the file's new text; null to leave it as it stands
  value: T
}

// A write that rejected can leave the file empty or cut short (the API says so). While it
// stands so, what was read before the write goes back; a file another session has drawn
// since is no beginning of ours, and is left alone.
async function restored($: EngineInterface, path: string, before: string, tried: string): Promise<void> {
  try {
    const { version } = await $.fs.stat(path)
    const standing = await $.fs.read(path)
    if (version === undefined || standing === before || standing === tried || !tried.startsWith(standing)) return
    await $.fs.write(path, before, { ifVersion: version })
  } catch {
    // not there, or it cannot be written now either
  }
}

// Redraws one file from its own text: stat, read, `redraw`, and a write that lands only
// while the file stands as read. Resolves what `redraw` made of the text that stood when
// the write landed; rejects when the file kept changing or stayed held.
async function rewrite<T>(
  $: EngineInterface,
  path: string,
  redraw: (text: string, now: number) => Redrawn<T> | Promise<Redrawn<T>>,
): Promise<T> {
  for (let attempt = 0; attempt < TRIES; attempt++) {
    // a second miss: others are writing too, and each waits a different while
    if (attempt > 1) await $.clock.sleep(Math.round(attempt * (10 + Math.random() * 40))).catch(() => undefined)
    try {
      // stat first: a version older than the text read only makes the write miss
      let version: number | undefined = 0
      let text = ''
      try {
        version = (await $.fs.stat(path)).version
        text = await $.fs.read(path)
      } catch (err) {
        if (!isMissing(err)) throw err
        // not there (0: write only while absent), or removed between the two: start over
        if (version !== 0) continue
        text = ''
      }
      const next = await redraw(text, await $.clock.now())
      if (next.text === null) return next.value
      if (version === undefined) {
        // the file tells no version (a hook answered for it): nothing to condition on
        await $.fs.write(path, next.text)

        return next.value
      }
      try {
        if ((await $.fs.write(path, next.text, { ifVersion: version })).isSet) return next.value
      } catch (err) {
        if (!isBusy(err)) await restored($, path, text, next.text)
        throw err
      }
    } catch (err) {
      if (!isBusy(err)) throw err
    }
  }

  throw new Error(`${path} kept changing or stayed held: gave up after ${TRIES} tries`)
}

function isLater(a: Pick<Header, 'at' | 'rev'>, b: Pick<Header, 'at' | 'rev'>): boolean {
  return a.at > b.at || (a.at === b.at && a.rev > b.rev)
}

type Drawn = {
  made: DayRecord // the day's file as it now stands
  isNew: boolean // the file was not there before
  bytes: number // the size of the file as written
}

export type Place = {
  root: string // the statistics folder, absolute
  sep: Separator
}

// A day's file that has grown past this takes no new task: the day goes on in its next
// file. Well under the 4 MiB one `$.fs` call carries, so the tasks it holds can still be
// redrawn as later work is added to them.
const FULL = 3_300_000
const MOST_PARTS = 40

// A text's size as a file, in UTF-8 bytes. The characters that take more than one byte
// are few in these files, and only they are walked.
export function bytesOf(text: string): number {
  let bytes = text.length
  // a pair makes four bytes, two more than its halves count; a lone half is written as
  // U+FFFD, three bytes
  for (const [c] of text.matchAll(/[\ud800-\udbff][\udc00-\udfff]|[^\u0000-\u007f]/g)) bytes += c.length === 2 || c >= '\u0800' ? 2 : 1

  return bytes
}

// Whether a file's text is past FULL.
function isFull(text: string): boolean {
  // a character is three bytes at most
  return text.length * 3 > FULL && bytesOf(text) > FULL
}

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.md$/

// The day files a month's file is behind on, read from the files themselves: one the
// month does not hold (a month file found empty, or removed), one changed since the month
// last took the day files in (a month write that failed, a record a person corrected),
// and the day just drawn when another session has drawn its file again since. `seen` is
// the latest change among the day files the month has taken in, by the files' own
// times: it goes by no clock of this computer's.
async function behind(
  $: EngineInterface,
  place: Place,
  month: string,
  held: readonly DayRecord[],
  seen: number,
  own: { key: string; bytes: number },
): Promise<{ found: DayRecord[]; seen: number }> {
  const took: { found: DayRecord[]; seen: number } = { found: [], seen }
  const entries = await $.fs.list(joined(place.sep, place.root, month)).catch(() => [])
  const known = new Set(held.map(keyOf))
  let due = Number.POSITIVE_INFINITY // the earliest change among the files that could not be read
  for (const entry of entries) {
    const [, day, more] = DAY_FILE.exec(entry.name) ?? []
    if (entry.kind !== 'file' || day === undefined || !day.startsWith(month)) continue
    const part = more === undefined ? 1 : Number(more)
    const key = `${day}#${part}`
    // the day just drawn stands as drawn while its file is the size that was written
    if (key === own.key ? entry.size === own.bytes : entry.mtimeMs <= seen && known.has(key)) continue
    try {
      const read = blockOf(await $.fs.read(joined(place.sep, place.root, month, entry.name)), isTask)
      // a file caught half written is read when it is whole
      if (read.isClosed && read.rows.length > 0) {
        took.found.push(dayRecord(day, read.header.at, read.header.rev, read.rows, part))
        took.seen = Math.max(took.seen, entry.mtimeMs)
      }
    } catch {
      // a file that cannot be read now is read another time; the others are not kept waiting
      due = Math.min(due, entry.mtimeMs)
    }
  }
  // what has been seen stops short of the file that could not be read
  if (due <= took.seen) took.seen = Math.max(seen, due - 1)

  return took
}

// The day's file as just drawn goes into its month's file, with whatever other day files
// the month is behind on.
async function monthly($: EngineInterface, place: Place, month: string, drawn: Drawn): Promise<void> {
  const { root, sep } = place
  // a month that could not be redrawn is told once the README has had its turn
  const failed: { why?: unknown } = {}
  await rewrite<null>($, joined(sep, root, `${month}.md`), async (text, now) => {
    const old = blockOf(text, isDay)
    const days = new Map(old.rows.map(d => [keyOf(d), d] as const))
    const own = { key: keyOf(drawn.made), bytes: drawn.bytes }
    const took = await behind($, place, month, old.rows, old.header.seen, own)
    let isChanged = false
    // two sessions' updates can arrive out of order: the later drawing of a day stands
    for (const d of [...took.found, drawn.made]) {
      const standing = days.get(keyOf(d))
      if (standing !== undefined && isLater(standing, d)) continue
      days.set(keyOf(d), d)
      isChanged = true
    }
    if (!isChanged) return { text: null, value: null }

    const before = () => drawMonth(month, old.header.at, old.rows, old.kept, old.tail, old.header.seen)
    const tail = tailOf(text, old, before)

    return { text: drawMonth(month, now, [...days.values()], old.kept, tail, took.seen), value: null }
  }).catch(err => {
    failed.why = err
  })

  // `ifVersion: 0`: only while there is none, so a README someone edited stays theirs
  if (drawn.isNew) await $.fs.write(joined(sep, root, 'README.md'), README, { ifVersion: 0 })
  if ('why' in failed) throw failed.why
}

// Puts one task's record in the file of the day it began on, then the day in its month's.
// `make` is given the record standing under the id, if any, and answers the record to
// stand there now, or null to leave the files as they are.
async function put(
  $: EngineInterface,
  place: Place,
  start: number,
  id: string,
  make: (standing: TaskRecord | undefined) => TaskRecord | null,
): Promise<void> {
  const { root, sep } = place
  const day = dayOf(start)
  const month = day.slice(0, 7)

  for (let part = 1; part <= MOST_PARTS; part++) {
    const drawn = await rewrite<Drawn | 'full' | null>($, joined(sep, root, month, dayFile(day, part)), async (text, now) => {
      const old = blockOf(text, isTask)
      const standing = old.rows.find(r => r.id === id)
      // A task not in a file that is full is in a later one, or is new and goes there. A
      // file that was full once stays so, though a shorter record has shrunk it since:
      // it would take in a task that has its record in a later file.
      const wasFull = old.header.isFull || isFull(text)
      if (standing === undefined && wasFull) return { text: null, value: 'full' }
      // a file a person removed while the day's next one stands: the task is there, or new there
      const isGone = text === '' && (await $.fs.stat(joined(sep, root, month, dayFile(day, part + 1))).then(() => true, () => false))
      if (standing === undefined && isGone) return { text: null, value: 'full' }
      const task = make(standing)
      if (task === null) return { text: null, value: null }
      const tasks = [...old.rows.filter(r => r.id !== id), task]
      const made = dayRecord(day, now, old.header.rev + 1, tasks, part)
      const before = () =>
        drawDay(dayRecord(day, old.header.at, old.header.rev, old.rows, part), old.rows, old.kept, old.tail)
      const tail = tailOf(text, old, before)
      const open = drawDay(made, tasks, old.kept, tail, wasFull)
      const next = wasFull || !isFull(open) ? open : drawDay(made, tasks, old.kept, tail, true)

      return { text: next, value: { made, isNew: text === '', bytes: bytesOf(next) } }
    })
    if (drawn === 'full') continue
    if (drawn !== null) await monthly($, place, month, drawn)

    return
  }

  throw new Error(`${day} holds ${MOST_PARTS} full files: the task is not recorded`)
}

// Records one task: in its day's file, then the day in its month's.
export async function record($: EngineInterface, place: Place, task: TaskRecord): Promise<void> {
  // the task as a later turn left it is already there: an earlier snapshot adds nothing
  await put($, place, task.start, task.id, standing => (standing !== undefined && standing.end > task.end ? null : task))
}

// Rewrites the record of a task that is there, from itself: work that ended after the
// session had gone on to another task is added to the one it was done for. A task with
// no record is left without one.
export async function amend(
  $: EngineInterface,
  place: Place,
  key: { id: string; start: number },
  change: (standing: TaskRecord) => TaskRecord,
): Promise<void> {
  await put($, place, key.start, key.id, standing => (standing === undefined ? null : change(standing)))
}
