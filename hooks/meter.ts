import type { TurnUsage } from 'claude-code'

import type { Armed, Counts, Home, LeftOver, Meter, Span } from '../types'
import { breakdown, clock, money, tokens, total } from './format'
import { MOST_WORDS, SCANNED, projectOf, promptKeys } from './jira'
import type { ToolKeys } from './jira'

// What the meter does with each event, as functions of its value alone. Pure: no `$` here.

export const ZERO: Counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

function span(busyAtStart: number, usdAtStart: number | null): Span {
  return { counts: ZERO, agentRuns: 0, waitMs: 0, busyAtStart, usdAtStart }
}

export const EMPTY: Meter = {
  tasks: 0,
  armed: null,
  isInteractive: true,
  session: span(0, null),
  task: span(0, null),
  began: null,
  byModel: {},
  writeKeys: [],
  readKeys: [],
  projects: [],
  carry: null,
  open: {},
  mainOpen: [],
  busySince: null,
  busyMs: 0,
  sideSince: null,
  sideMs: 0,
  adrift: null,
  home: {},
  strays: {},
  agents: [],
  fork: null,
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function without<T>(all: Readonly<Record<string, T>>, id: string): Record<string, T> {
  return Object.fromEntries(Object.entries(all).filter(([key]) => key !== id))
}

// ---- prompts

// Where a prompt comes from when it is the engine following up on work under way, not a
// new task: read from `prompt.submit`'s origin, a closed set.
const FOLLOW_UPS: readonly string[] = [
  'task-notification',
  'auto-continuation',
  'peer-send-message',
  'observer',
  'observer-activity',
  'unclassified',
]

// What a person sends while a turn runs is theirs: the engine hands it to the running
// turn at its next step, or gives it a turn of its own when the turn ends first. Anything
// else that arrives then (another session's message, a channel's) begins nothing.
const OWN_TURN: readonly string[] = ['composer', 'bridge', 'sdk']

export function arms(kind: string, isMidTurn: boolean): boolean {
  if (FOLLOW_UPS.includes(kind)) return false

  return !isMidTurn || OWN_TURN.includes(kind)
}

// A background agent's report to the loop that started it arrives as a prompt of kind
// `peer`, the kind another session's message has too. The origin does not tell the two
// apart; the report does, by naming an agent of this session.
const HAND_BACK = /^\s*<agent-message from="([^"]{1,120})"/
const HAND_BACK_MARK = '[Subagent hand-back]'

export type HandBack = {
  agentId: string
  isMarked: boolean // the engine's own words for a subagent's report are in it
}

export function handBackOf(kind: string, text: string): HandBack | null {
  if (kind !== 'peer') return null
  const head = text.slice(0, 400)
  const agentId = HAND_BACK.exec(head)?.[1]

  return agentId === undefined ? null : { agentId, isMarked: head.includes(HAND_BACK_MARK) }
}

// Whether a prompt is the report of one of this session's own agents: a follow-up.
export function isOwnAgents(m: Meter, back: HandBack | null): boolean {
  return back !== null && (back.isMarked || m.agents.includes(back.agentId))
}

// How much of a prompt is handed to the mask: all that is read for Jira keys, so that
// every word kept of it has been past the mask, and a credential which begins inside the
// excerpt is seen whole.
export const MASKED = SCANNED

// How the prompt began, on one line: `masked` is its head with the credentials already
// masked, cut here to the excerpt's length. Nothing unmasked is kept.
export function excerptOf(masked: string, chars: number): string {
  if (chars <= 0) return ''
  const line = masked.replace(/\s+/g, ' ').trim()
  if (line.length <= chars) return line
  // not half of a pair (an emoji cut in two is written to a file as another character)
  const cut = /[\ud800-\udbff]$/.test(line.slice(0, chars)) ? chars - 1 : chars

  return `${line.slice(0, cut).trimEnd()}…`
}

export type PromptOriginLike = { kind: string; server?: string; name?: string }

// `over`: the turn that ran when the prompt was typed, for one that may be handed to it.
// `named`: the Jira projects the environment names.
export function armedOf(
  origin: PromptOriginLike,
  text: string,
  excerpt: string,
  over?: string,
  named: readonly string[] = [],
): Armed {
  return {
    kind: origin.kind,
    from: origin.server ?? origin.name ?? '',
    text: excerpt,
    ...promptKeys(text, named),
    ...(over === undefined ? {} : { over }),
  }
}

// What still stands armed when a prompt of a person's arrives while `turnId` runs
// (undefined: none does). A prompt typed over a turn either got a turn of its own, whose
// start disarmed it, or was handed to that turn and begins nothing: once the person
// writes again with another turn running, or none, it is the second. What the engine
// sends by itself in between (a notice, a report) disarms nothing: the prompt may still
// be waiting for its turn.
export function standing(armed: Armed | null, turnId: string | undefined): Armed | null {
  return armed !== null && armed.over !== undefined && armed.over !== turnId ? null : armed
}

// A second prompt queued behind one that has begun no task yet: the task will begin with
// the first, and is about what both name.
export function armedWith(first: Armed | null, mine: Armed): Armed {
  if (first === null) return mine

  return {
    ...first,
    urlKeys: unique([...first.urlKeys, ...mine.urlKeys]).slice(0, MOST_KEYS),
    bareKeys: unique([...first.bareKeys, ...mine.bareKeys]).slice(0, MOST_WORDS),
  }
}

export function isSameArmed(a: Armed | null, b: Armed | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function plain(armed: Armed): Armed {
  const { over: _over, ...rest } = armed

  return rest
}

// The engine handed a prompt typed over the main loop's turn `turnId` to that turn. The
// prompt is part of the turn's task now: the task is about what the prompt names too, and
// no task begins with it.
//
// `handed`, `waiting`: where more than one prompt was typed over the turn, the one handed
// over now, and what the others that still wait for the turn add up to (they stay armed).
export function folded(m: Meter, turnId: string, handed?: Armed, waiting: Armed | null = null): Meter {
  const armed = m.armed
  // a turn that was running when the code was loaded anew is running still
  const isRunning = m.mainOpen.includes(turnId) || (m.adrift?.ids ?? []).includes(turnId)
  if (armed === null || armed.over !== turnId || !isRunning) return m
  const mine = plain(handed ?? armed)
  const began =
    m.began === null ? null : { ...m.began, prompt: m.began.prompt === null ? mine : armedWith(m.began.prompt, mine) }

  return { ...m, armed: handed === undefined ? null : waiting, began }
}

// ---- time

// The time some turn was running, up to `now`: the union of the turns' intervals, so a
// subagent working beside the main loop is not counted twice, and one still working after
// the main loop has answered is counted.
export function busyAt(m: Meter, now: number): number {
  return m.busyMs + (m.busySince === null ? 0 : Math.max(0, now - m.busySince))
}

// The time some subagent's turn was running, up to `now`: the same union without the main
// loop's turns. A question of the main loop's does not stop it.
export function sideAt(m: Meter, now: number): number {
  return m.sideMs + (m.sideSince === null ? 0 : Math.max(0, now - m.sideSince))
}

// A span's AI time: its busy time, less what a dialog kept the person. Never below zero.
export function aiTime(m: Meter, s: Span, now: number): number {
  return Math.max(0, busyAt(m, now) - s.busyAtStart - s.waitMs)
}

const MOST_AGENTS = 64

export function begun(m: Meter, turnId: string, now: number, isMain: boolean, agentId?: string): Meter {
  const isIdle = Object.keys(m.open).length === 0

  return {
    ...m,
    open: { ...m.open, [turnId]: now },
    mainOpen: isMain ? unique([...m.mainOpen, turnId]) : m.mainOpen,
    busySince: isIdle ? now : (m.busySince ?? now),
    sideSince: isMain ? m.sideSince : (m.sideSince ?? now),
    // the task a subagent's turn belongs to is the one being counted when it starts
    home: isMain || m.began === null ? m.home : { ...m.home, [turnId]: m.began.start },
    agents:
      agentId === undefined || m.agents.includes(agentId) ? m.agents : [...m.agents, agentId].slice(-MOST_AGENTS),
    // a main turn that starts says none is left from before the code was loaded anew
    adrift: isMain ? null : m.adrift,
  }
}

// The mod's code was loaded: a reload, a worker respawn, an enable, and the session's
// first load too. The busy time so far is kept. The turns in flight are forgotten, since
// their ends may not reach the new code and a turn left open would be timed for ever.
// When the load came, and at what busy time, is remembered: the end of a main turn that
// was running then, if it comes, adds what was not timed and no more.
export function reloaded(m: Meter, now: number): Meter {
  const busyMs = busyAt(m, now)

  return {
    ...m,
    open: {},
    mainOpen: [],
    busySince: null,
    busyMs,
    sideSince: null,
    sideMs: sideAt(m, now),
    // one that still stands is of an earlier load, with a main turn running since
    adrift: m.mainOpen.length > 0 || m.adrift === null ? { ids: m.mainOpen, at: now, busy: busyMs } : m.adrift,
  }
}

export function ended(m: Meter, turnId: string, now: number, durationMs: number, isMain: boolean): Meter {
  if (!(turnId in m.open)) {
    // Its start was not heard, or was forgotten: the mod loaded or reloaded while the
    // turn ran. A subagent's adds nothing.
    if (!isMain) return turnId in m.home ? { ...m, home: without(m.home, turnId) } : m
    const began = now - Math.max(0, durationMs)
    if (m.adrift !== null && began < m.adrift.at) {
      // since the load: the time no other turn was timed for
      const since = now - m.adrift.at - (busyAt(m, now) - m.adrift.busy)
      // before it: timed already if the turn's start had been heard, else not at all
      const before = m.adrift.ids.includes(turnId) ? 0 : m.adrift.at - began

      return { ...m, busyMs: m.busyMs + Math.max(0, since) + before, adrift: null }
    }

    // No load is known of: the engine's own duration, taken only while nothing else is timed.
    return m.busySince === null ? { ...m, busyMs: m.busyMs + Math.max(0, durationMs) } : m
  }

  const open = without(m.open, turnId)
  const mainOpen = m.mainOpen.filter(id => id !== turnId)
  const home = without(m.home, turnId)
  const isSideOver = Object.keys(open).length === mainOpen.length && m.sideSince !== null
  const side = isSideOver ? { sideSince: null, sideMs: sideAt(m, now) } : {}

  if (Object.keys(open).length > 0 || m.busySince === null) {
    return { ...m, ...side, open, mainOpen, home }
  }

  return {
    ...m,
    ...side,
    open,
    mainOpen,
    home,
    busySince: null,
    busyMs: m.busyMs + Math.max(0, now - m.busySince),
  }
}

// A question or a plan approval kept the person for `ms`: not AI time, while the main
// loop's turn is what waited. A dialog put up with no turn running took no AI time to
// take back.
export function held(m: Meter, ms: number): Meter {
  if (m.mainOpen.length === 0 && (m.adrift === null || m.adrift.ids.length === 0)) return m
  const add = (s: Span): Span => ({ ...s, waitMs: s.waitMs + ms })

  return { ...m, task: add(m.task), session: add(m.session) }
}

// ---- tasks

export type Opening = {
  text: string // the turn's own prompt as `turn.start` gives it; '' for a turn nobody typed
  surfaces: readonly string[] // what draws the session now
  isWoken?: boolean // the turn answers something the engine sent by itself: a notice, a report
}

// Under this, a task whose turns reported no tokens is a turn stopped before its first
// response, with only what the session spent since the task before it.
const LEAST_USD = 0.005

// Whether the task being counted is recorded as it stands, at /cost's total `usd`.
export function isWorth(m: Meter, usd: number | null): boolean {
  return m.began !== null && (total(m.task.counts) > 0 || (spent(m.task, usd) ?? 0) >= LEAST_USD)
}

// A record of the task is about to be made at /cost's total `usd`: the next task counts
// its dollars from there. Noted in the same write that counts the turn, so a task that
// begins while the record is still being gathered starts from the right figure.
export function marked(m: Meter, usd: number | null): Meter {
  return m.began !== null && usd !== null && isWorth(m, usd) ? { ...m, began: { ...m.began, seenUsd: usd } } : m
}

// A turn that is not the one a prompt typed over an earlier turn waits for: nobody typed
// it, or it answers what the engine sent.
function isOthers(armed: Armed | null, opening: Pick<Opening, 'text' | 'isWoken'>): boolean {
  return armed !== null && armed.over !== undefined && (opening.text === '' || opening.isWoken === true)
}

// The main loop's turn begins a task when a prompt armed it, and when it is the first turn
// heard at all (the mod loaded after the prompt was submitted). `session` is the session's
// id as read now, '' if unread.
//
// Dollars: the session's baseline is the first figure seen, so a resumed session, whose
// /cost carries its earlier total, counts from zero too. A task's baseline is the total
// at which the one before it was last recorded, so what the session spent between two
// tasks (a compaction, say) is in the later one and in no gap. With a subagent still at
// work, the earlier task is recorded once more as the next begins (hooks/register.ts) and
// the new one counts from now.
export function opened(m: Meter, now: number, usd: number | null, session: string, opening: Opening): Meter {
  const armed = m.armed
  if ((armed === null || isOthers(armed, opening)) && m.tasks > 0) {
    // a task recorded while its session could not be read keeps the id it was recorded under
    return m.began !== null && m.began.session === '' && session !== '' && m.began.isFiled !== true
      ? { ...m, began: { ...m.began, session } }
      : m
  }
  const base = m.session.usdAtStart
  const isRebased = base === null || (usd !== null && usd < base)
  // the ticket carried from task to task belongs to one conversation
  const isCarried = m.carry !== null && (session === '' || m.carry.session === session)
  // where the task before was last recorded; one never recorded hands on all it spent
  const seen = m.began === null ? undefined : (m.began.seenUsd ?? m.task.usdAtStart ?? undefined)
  const isFollowing = usd !== null && seen !== undefined && seen <= usd && !isClosing(m)
  // A task that leaves no record hands on its subagents still at work as well: there
  // would be no record to add what they use to.
  const left = m.began
  const home =
    left === null || isWorth(m, usd)
      ? m.home
      : Object.fromEntries(Object.entries(m.home).map(([id, start]) => [id, start === left.start ? now : start]))

  return {
    ...m,
    tasks: m.tasks + 1,
    armed: null,
    task: span(busyAt(m, now), isFollowing ? seen : usd),
    session: isRebased ? { ...m.session, usdAtStart: usd } : m.session,
    began: { session, start: now, prompt: armed === null ? null : plain(armed), surfaces: [...opening.surfaces] },
    byModel: {},
    writeKeys: [],
    readKeys: [],
    carry: isCarried ? m.carry : null,
    home,
  }
}

// Whether the task being counted has a subagent still at work: it is then recorded once
// more as the next task begins, with what it has cost until now.
export function isClosing(m: Meter): boolean {
  return m.began !== null && Object.keys(m.open).length > m.mainOpen.length
}

// Whether the main loop's turn that starts now begins a task (as `opened` decides).
export function isOpening(m: Meter, opening: Pick<Opening, 'text' | 'isWoken'>): boolean {
  return !((m.armed === null || isOthers(m.armed, opening)) && m.tasks > 0)
}

// The agents heard so far, as a conversation ends with a /clear or a /resume, and the
// task of that conversation their later turns are added to: its last one, since there is
// no telling which of its tasks started an agent. A conversation with no task of its own
// hands on the one it was given.
export function leftOverOf(m: Meter): LeftOver {
  const last = m.began !== null && m.began.session !== '' ? { session: m.began.session, start: m.began.start } : null

  return { ids: m.agents, home: last ?? m.leftover?.home ?? null }
}

// Whether the agent whose turn starts is one of a conversation before a /clear or a
// /resume: its turn begins no task here and is no part of this conversation, whenever it
// starts. A command's fork is never one of them: its id is new.
export function isLeftOver(m: Meter, agentId: string): boolean {
  return m.leftover !== undefined && m.leftover.ids.includes(agentId)
}

// That turn is counted in no task of this conversation, nor in its session row or its AI
// time: what it uses is added to the record of the task its conversation ended with.
export function strayed(m: Meter, turnId: string): Meter {
  return { ...m, strays: { ...m.strays, [turnId]: m.leftover?.home ?? { session: '', start: 0 } } }
}

// Whether the agent whose turn starts is the fork a command of the person's started. The
// fork's id is '' until its spawn has been answered: the first agent's turn heard in that
// while is its own.
export function isForkOf(m: Meter, agentId: string): boolean {
  return m.fork !== null && (m.fork.agentId === agentId || m.fork.agentId === '')
}

// A subagent's turn that starts with the main loop idle begins a task in two cases: a
// fork that a command of the person's started (its prompt is the task's), and the first
// turn heard in a conversation, so that what it uses is recorded.
export function openedFor(
  m: Meter,
  agentId: string,
  now: number,
  usd: number | null,
  session: string,
  surfaces: readonly string[],
): Meter {
  const fork = isForkOf(m, agentId) ? m.fork : null
  const rest = fork === null ? m : { ...m, fork: null }
  if (m.mainOpen.length > 0) return rest
  // a prompt typed over a turn that has ended, with the main loop idle, was handed to it
  if (fork !== null && (m.armed === null || m.armed.over !== undefined)) {
    return opened({ ...rest, armed: fork.armed }, now, usd, session, { text: fork.armed.text, surfaces })
  }
  if (m.began === null && m.armed === null) return opened(rest, now, usd, session, { text: '', surfaces })

  return rest
}

export function plus(a: Counts, u: TurnUsage | undefined): Counts {
  return u === undefined
    ? a
    : {
        input: a.input + u.input_tokens,
        output: a.output + u.output_tokens,
        cacheRead: a.cacheRead + u.cache_read_input_tokens,
        cacheWrite: a.cacheWrite + u.cache_creation_input_tokens,
      }
}

export function counted(
  m: Meter,
  usage: TurnUsage | undefined,
  isMain: boolean,
  now: number,
  durationMs: number,
): Meter {
  const add = (s: Span): Span => ({
    ...s,
    counts: plus(s.counts, usage),
    agentRuns: s.agentRuns + (isMain ? 0 : 1),
  })
  // a main turn that ends with no task begun: the mod loaded while it ran
  const isUnheard = isMain && m.tasks === 0

  return {
    ...m,
    tasks: isUnheard ? 1 : m.tasks,
    began: isUnheard ? { session: '', start: now - Math.max(0, durationMs), prompt: null } : m.began,
    task: add(m.task),
    session: add(m.session),
    // a turn's counts are filed under the model of its last response, the one it names
    byModel:
      usage === undefined
        ? m.byModel
        : { ...m.byModel, [usage.model]: plus(m.byModel[usage.model] ?? ZERO, usage) },
  }
}

// The task a subagent's ending turn was started for, when that is not the one being
// counted: the session has gone on to another prompt, or to another conversation. What
// the turn used belongs to that task's record.
export function lateOf(m: Meter, turnId: string): Home | null {
  const stray = m.strays[turnId]
  if (stray !== undefined) return stray
  const start = m.home[turnId]
  if (start === undefined || m.began === null || start === m.began.start) return null

  // with no session id there is no record to add to: it is counted where it ended
  return m.began.session === '' ? null : { session: m.began.session, start }
}

// The subagents' turns still running when a conversation ends, by the task of each.
export function straysOf(m: Meter): Record<string, Home> {
  const session = m.began?.session ?? ''
  const mine = Object.entries(m.home).map(([id, start]): [string, Home] => [id, { session, start }])

  return Object.fromEntries([...Object.entries(m.strays), ...mine].filter(([, home]) => home.session !== ''))
}

// A late subagent's turn is taken off the lists. In its own conversation the session
// still counts what it used; the task being counted does not.
export function countedLate(m: Meter, turnId: string, usage: TurnUsage | undefined): Meter {
  const isStray = turnId in m.strays

  return {
    ...m,
    home: without(m.home, turnId),
    strays: without(m.strays, turnId),
    session: isStray
      ? m.session
      : { ...m.session, counts: plus(m.session.counts, usage), agentRuns: m.session.agentRuns + 1 },
  }
}

const MOST_KEYS = 48

// A Jira tool call named these issues. Any call teaches the project; only the main
// loop's own calls say what the task is about (a subagent's are reads that fan out).
export function noted(m: Meter, found: ToolKeys, isMain: boolean): Meter {
  const projects = unique([...m.projects, ...found.keys.map(projectOf)]).slice(0, MOST_KEYS)
  if (!isMain) return { ...m, projects }

  return found.isRead
    ? { ...m, projects, readKeys: unique([...m.readKeys, ...found.keys]).slice(0, MOST_KEYS) }
    : { ...m, projects, writeKeys: unique([...m.writeKeys, ...found.keys]).slice(0, MOST_KEYS) }
}

// What the task spent by /cost's estimate; null where it cannot be told.
export function spent(s: Span, usd: number | null): number | null {
  if (usd === null || s.usdAtStart === null) return null
  const delta = usd - s.usdAtStart

  // a total that went down was started over under the task: no figure, not a wrong one
  return delta >= 0 ? delta : null
}

// ---- the transcript rows

function line(s: Span, ms: number, usd: number | null, tasks: number | null): string {
  const cost = spent(s, usd)
  const parts = [`${clock(ms)} AI time`, `${tokens(total(s.counts))} tokens (${breakdown(s.counts)})`]
  if (s.agentRuns > 0) {
    parts.push(`${s.agentRuns} subagent ${s.agentRuns === 1 ? 'run' : 'runs'}`)
  }
  if (tasks !== null) parts.push(`${tasks} ${tasks === 1 ? 'task' : 'tasks'}`)
  if (cost !== null) parts.push(money(cost))

  return parts.join(' · ')
}

// The rows, or none when the task spent nothing (a turn stopped before its first response).
// One row each: a log line is a single line, and the engine leads it with the mod's name.
export function report(m: Meter, now: number, usd: number | null): string[] {
  if (total(m.task.counts) === 0) return []

  return [
    `Task     ${line(m.task, aiTime(m, m.task, now), usd, null)}`,
    `Session  ${line(m.session, aiTime(m, m.session, now), usd, m.tasks)}`,
  ]
}
