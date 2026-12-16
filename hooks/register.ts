import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { Armed, Home, LeftOver, Meter } from '../types'
import { toolKeys } from './jira'
import { amend, record } from './ledger'
import type { Place, TaskRecord } from './ledger'
import {
  EMPTY,
  MASKED,
  ZERO,
  armedOf,
  armedWith,
  arms,
  begun,
  counted,
  countedLate,
  ended,
  excerptOf,
  folded,
  handBackOf,
  held,
  isClosing,
  isForkOf,
  isLeftOver,
  isOpening,
  isOwnAgents,
  isSameArmed,
  lateOf,
  leftOverOf,
  marked,
  noted,
  opened,
  openedFor,
  plus,
  reloaded,
  report,
  sideAt,
  standing,
  strayed,
  straysOf,
} from './meter'
import type { PromptOriginLike } from './meter'
import { drafted, settings } from './record'

// usage-meter: when Claude has answered, two dim rows in the transcript say what the task
// took and what the session has taken so far:
//
//   usage-meter: Task     4m 12s AI time · 1.24M tokens (in 3.1k · out 12.4k · cache read 1.19M · cache write 38.2k) · 2 subagent runs · ≈$2.31
//   usage-meter: Session  1h 03m AI time · 5.80M tokens (in 9.8k · out 51.0k · cache read 5.62M · cache write 121k) · 7 tasks · ≈$11.02
//
// and the task is written down in the statistics files (hooks/ledger.ts), where a day and
// a month add up by origin, by Jira ticket, by project and by model.
//
// A task runs from one prompt of the person's to the next, through whatever the engine
// sends in between (a background task's notification or a subagent's report wakes the main
// loop without beginning a task); the session from the start of the process, a /clear or a
// /resume. What the person types while a turn runs is handed to that turn by the engine
// and is part of its task; only when the turn ends first does it begin one of its own.
//
// The rows are `$.ui.log` lines: drawn for the person (in focus view too), kept in the
// session's transcript file, never sent to the model. They are printed where a person
// reads the session: at a terminal's prompt, or in an app that draws it (the desktop app,
// an editor, a phone). A plain `claude -p` run prints none: there a log line is a `ui_log`
// message in the host's stream, which a script may not expect. The statistics are written
// in every kind of session.
//
// Tokens are the API's own counts for every turn, the main loop's and each subagent's
// (`turn.complete`'s `usage`), a workflow's agents included. A subagent that ends after the
// session has gone on to another task is counted in the task that started it. AI time is
// the time at least one of those turns was
// running: model requests, tool runs and subagents, not the time the prompt sat waiting
// for the person, and not the time a question or a plan approval did. A permission prompt
// left waiting is not told apart and counts as AI time.
//
// The dollar figure is /cost's estimate at list prices over the same stretch: the engine
// prices each response at its own model's rate and the mod reads the running total. By
// the engine's documentation it also takes in requests no turn reports (the advisor, auto
// mode's classifier, compaction), so it can say more than the token counts beside it. On
// a subscription it is no charge.
//
// Nothing here may break a session: every hook passes its event on unchanged, and what
// the statistics need is read and written inside `try`, after the event has gone on.

const meter = atom({ plugin: 'usage-meter', key: 'meter' } as const, EMPTY, {
  shape: 'meter-3',
})

// A /clear or a /resume goes on in this process under a new session id, and the session's
// state starts empty with it: in a real session the value written at `session.end` was
// gone by the next event, while the old conversation's background agent worked on and
// reported to the new one. So what the conversation's end keeps for its agents is held
// here as well, and put back into a state that has lost it. In this process alone: no
// agent outlives it. After a reload the state is what there is.
type Carried = Pick<Meter, 'isInteractive' | 'agents' | 'strays'> & { leftover: LeftOver }
let carried: Carried | null = null

function recalled(m: Meter): Meter {
  return carried === null || m.leftover !== undefined ? m : { ...m, ...carried }
}

// What this module remembers by itself starts over with each load of the code, and a load
// is all that raises `session.start`: there is nothing to forget then in a real session.
// Said in words so that a test, where one module stands for every load, starts as a load
// does.
function forgetful(): void {
  carried = null
  typedOver.length = 0
  woke.length = 0
}

// Every write of the meter starts from the state with that put back, and every read gives it so.
function changed($: EngineInterface, change: (m: Meter) => Meter): Promise<Meter> {
  return update($, meter, m => change(recalled(m)))
}

async function standingOf($: EngineInterface): Promise<Meter> {
  return recalled(await read($, meter))
}

// How long an answer's hook waits for the statistics to be written. The write goes on
// past it, and a headless run's exit waits for it (`$.session.waitUntil`).
const HOLD_MS = 3000

// A write not done by then no longer keeps the next one waiting. Should it land after
// all, an earlier snapshot of a task adds nothing to a later one (hooks/ledger.ts).
const STUCK_MS = 30_000

const WAIT = { label: 'usage-meter statistics' }

// /cost's running estimate; null where the host keeps none.
async function costNow($: EngineInterface): Promise<number | null> {
  try {
    return (await $.session.usage()).cost?.usd ?? null
  } catch {
    return null
  }
}

function whisper($: EngineInterface, err: unknown): void {
  try {
    const why = err instanceof Error ? err.message : String(err)
    $.ui.log(`statistics not written: ${why.slice(0, 300)}`, { to: 'debug' })
  } catch {
    // nowhere to say it
  }
}

// One write at a time in this process: a task's later snapshot follows its earlier one.
let lastWrite: Promise<void> = Promise.resolve()
let unsettled = 0 // writes queued and not done yet

// Settles when `earlier` does, STUCK_MS at most.
function passed($: EngineInterface, earlier: Promise<void>): Promise<void> {
  const cut = new AbortController()
  const late = $.clock.sleep(STUCK_MS, { signal: cut.signal }).catch(() => undefined)

  return Promise.race([earlier, late]).finally(() => cut.abort())
}

function queued($: EngineInterface, write: () => Promise<void>): Promise<void> {
  const earlier = unsettled > 0 ? passed($, lastWrite) : lastWrite
  unsettled += 1
  const work = earlier
    .then(write)
    .catch(err => whisper($, err))
    .finally(() => {
      unsettled -= 1
    })
  lastWrite = work

  return work
}

function filed($: EngineInterface, place: Place, task: TaskRecord): Promise<void> {
  return queued($, () => record($, place, task))
}

// A headless run's exit waits for `work`.
function awaited($: EngineInterface, work: Promise<void>): void {
  try {
    $.session.waitUntil(work, WAIT)
  } catch {
    // no exit to hold
  }
}

// Waits for `work`, HOLD_MS at most.
async function settled($: EngineInterface, work: Promise<void>): Promise<void> {
  const cut = new AbortController()
  const isLate = await Promise.race([
    work.then(() => false),
    $.clock.sleep(HOLD_MS, { signal: cut.signal }).then(
      () => true,
      () => false,
    ),
  ])
  cut.abort()
  // not late: the work is done, or there was no clock to bound it by
  if (!isLate) await work
}

function rosterOf(m: Meter, surfaces: readonly string[]): string[] {
  // a surface that drew the task once is the task's, though it has left the roster since
  return [...new Set([...(m.began?.surfaces ?? []), ...surfaces])]
}

// The task as it stands now goes into the statistics files, under its own id: written
// when the main loop answers, and again whenever later work is counted in it. Gathering
// what the record says (the working copy, the store) is held to the answer's wait too.
async function written(
  $: EngineInterface,
  m: Meter,
  now: number,
  usd: number | null,
  surfaces: readonly string[],
  isMain: boolean,
  // an earlier write is still out: the answer has waited for it once, and waits no more
  isBehind: boolean = unsettled > 0,
): Promise<void> {
  const staging = staged($, m, now, usd, surfaces, isMain).catch(err => {
    whisper($, err)

    return null
  })
  const work = staging.then(step => step?.write)
  awaited($, work)
  await settled($, isBehind ? staging.then(() => undefined) : work)
}

// Drafts the task's record, notes what the next task needs of it, and queues its write.
async function staged(
  $: EngineInterface,
  m: Meter,
  now: number,
  usd: number | null,
  surfaces: readonly string[],
  isMain: boolean,
): Promise<{ write: Promise<void> } | null> {
  const roster = rosterOf(m, surfaces)
  const draft = await drafted($, m, { now, usd, surfaces: roster, isMain })
  if (draft === null) return null
  const { task, tickets, place } = draft
  const isOwn = tickets.from === 'prompt' || tickets.from === 'write' || tickets.from === 'read'
  const start = m.began?.start
  await changed($, s => {
    // the task `m` counted may have given way to the next one meanwhile
    const isSame = s.began !== null && s.began.start === start
    const named = s.began !== null && isSame && s.began.session === '' ? { ...s.began, session: task.session } : s.began

    return {
      ...s,
      began:
        named !== null && isSame
          ? {
              ...named,
              surfaces: roster,
              // where the main loop found the task: what a subagent's later record of it says too
              ...(isMain ? { where: { project: task.project, branch: task.branch } } : {}),
              // the next task counts its dollars from here
              ...(usd === null ? {} : { seenUsd: usd }),
              isFiled: true,
            }
          : named,
      // the ticket a later prompt of this session is filed under, when it names none
      carry: isOwn ? { session: task.session, keys: tickets.keys } : s.carry,
    }
  })

  return { write: filed($, place, task) }
}

// The task that gives way to the next, recorded once more as it stands: a subagent of
// its own is still at work, and what that has cost until now is the task's.
//
// `isOwed`: the conversation ends here (a /clear, a /resume). The task is recorded though
// it spent nothing to speak of yet, so that there is a record to add the subagent's use to.
async function closed(
  $: EngineInterface,
  m: Meter,
  now: number,
  usd: number | null,
  surfaces: readonly string[],
  isOwed = false,
): Promise<void> {
  try {
    // where it ran is what its last record said, not where the next prompt finds the session
    const draft = await drafted($, m, { now, usd, surfaces: rosterOf(m, surfaces), isMain: false, isOwed })
    if (draft !== null) await filed($, draft.place, draft.task)
  } catch (err) {
    whisper($, err)
  }
}

// A subagent that ended after the session had gone on: what it used is added to the
// record of the task it was started for. The cost is one total, and stays where it fell.
async function amended($: EngineInterface, home: Home, usage: TurnUsage | undefined, now: number): Promise<void> {
  const place = (await settings($)).place
  if (place === null || home.session === '') return
  const isBehind = unsettled > 0
  const work = queued($, () =>
    amend($, place, { id: `${home.session}@${home.start}`, start: home.start }, task => ({
      ...task,
      end: Math.max(task.end, now),
      tokens: plus(task.tokens, usage),
      agentRuns: task.agentRuns + 1,
      byModel:
        usage === undefined
          ? task.byModel
          : { ...task.byModel, [usage.model]: plus(task.byModel[usage.model] ?? ZERO, usage) },
    })),
  )
  awaited($, work)
  if (!isBehind) await settled($, work)
}

// How the prompts typed over a running turn began, as typed, by that turn, until each is
// handed to the turn or gets a turn of its own. The engine hands the turn every message
// that waits for it, a background task's notice and another session's message too, each
// as an attachment of one kind: this tells which is a prompt of the person's. Kept in
// this process alone and never stored; after a reload it is empty, and a prompt handed
// over then is not credited to the task.
type Typed = { turnId: string; head: string; armed: Armed }
const typedOver: Typed[] = []
const MOST_TYPED = 16
const HEAD = 200

// How what the engine sent by itself began (a background task's notice, a subagent's
// report): the turn that starts with one of these answers it, and is not the turn a
// prompt of the person's waits for. In this process alone, like the list above.
const woke: string[] = []
const MOST_WOKEN = 8

// The engine's own words before a prompt of the person's that it hands to a running turn
// (`The user sent a new message while you were working:`): where the text starts, or
// after a marker in brackets that the app may set before them. A notice or a report starts
// with other words, though it may quote these and the prompt's somewhere.
const HANDED = /^(?:\[[^\]]{0,400}\]\s*){0,3}(?:the\s+)?user sent a new message\b[^:]{0,60}:\s*/i

function squeezed(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function headOf(text: string): string {
  return squeezed(text.slice(0, 2 * HEAD)).slice(0, HEAD)
}

function forgotten(keep: (typed: Typed) => boolean): void {
  for (let i = typedOver.length - 1; i >= 0; i--) {
    const typed = typedOver[i]
    if (typed !== undefined && !keep(typed)) typedOver.splice(i, 1)
  }
}

// How a prompt began and the words of it that may name a ticket, as a record may keep
// them. The excerpt is masked before anything of it is stored, and a text that could not
// be masked leaves none. A key-shaped word the mask hid (a credential can look like
// `name-1234`) is no key: it is not kept, whether an excerpt is kept or not.
async function armedFrom(
  $: EngineInterface,
  origin: PromptOriginLike,
  text: string,
  over?: string,
): Promise<Armed> {
  const conf = await settings($)
  const chars = conf.promptChars
  const found = armedOf(origin, text, '', over, conf.projects)
  // nothing of the text would be kept: the mask is not asked
  if (chars <= 0 && found.bareKeys.length === 0) return found
  const masked = await $.session.redact(text.slice(0, MASKED)).catch(() => null)
  if (masked === null) return found

  return { ...found, text: excerptOf(masked, chars), bareKeys: found.bareKeys.filter(word => masked.includes(word)) }
}

export const register: Register = on => {
  forgetful()

  // A new process starts from zero by itself. A hot reload lands here too, with the
  // session's state kept: the busy time so far stays, the turns in flight are forgotten.
  on('session.start', async ($, e, next) => {
    forgetful()
    const now = await $.clock.now().catch(() => null)
    await changed($, m => ({
      ...(now === null ? { ...m, open: {}, mainOpen: [], busySince: null, sideSince: null } : reloaded(m, now)),
      isInteractive: e.isInteractive,
    }))

    return next(e)
  })

  // /clear and /resume go on in this process with another conversation, and no
  // `session.start` follows: what was learned at the start is kept, and so is which task
  // each subagent still at work belongs to, and which agents are the old conversation's.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      // What a subagent still at work has cost until now is its task's: recorded once
      // more, and for the first time where the task had spent nothing to record yet.
      const [now, usd, surfaces] = await Promise.all([
        $.clock.now().catch(() => null),
        costNow($),
        $.session.surfaces().catch(() => []),
      ])
      const slot: { closed: Meter | null; kept: Carried | null } = { closed: null, kept: null }
      await changed($, m => {
        slot.closed = isClosing(m) ? m : null
        slot.kept = {
          isInteractive: m.isInteractive,
          agents: m.agents,
          leftover: leftOverOf(m),
          strays: straysOf(m),
        }

        return { ...EMPTY, ...slot.kept }
      })
      carried = slot.kept
      if (slot.closed !== null && now !== null) awaited($, closed($, slot.closed, now, usd, surfaces, true))
    }

    return next(e)
  })

  // A prompt arms the next main turn to begin a task, and says where the task came from.
  // Local commands (/cost, /model) begin none. The value is stored before the prompt goes
  // on: by the time `next(e)` resolves, its turn may have started.
  on('prompt.submit', async ($, e, next) => {
    // what stood armed before this prompt, and what stands with it
    const slot: { before: Armed | null; after: Armed | null; mine: Armed | null; isMine: boolean; isSent: boolean } = {
      before: null,
      after: null,
      mine: null,
      isMine: false,
      isSent: false,
    }
    try {
      const back = handBackOf(e.origin.kind, e.text)
      const mine =
        arms(e.origin.kind, e.turnId !== undefined) && back?.isMarked !== true
          ? await armedFrom($, e.origin, e.text, e.turnId)
          : null
      slot.mine = mine
      await changed($, m => {
        slot.isMine = mine !== null && !isOwnAgents(m, back)
        slot.isSent = !slot.isMine
        // A prompt typed over an earlier turn and handed to it begins nothing any more.
        // What the engine sends by itself leaves standing one that was not handed over,
        // as far as this process saw: it still waits for a turn of its own.
        const over = m.armed?.over
        const isWaiting = slot.isSent && over !== undefined && typedOver.some(typed => typed.turnId === over)
        slot.before = isWaiting ? m.armed : standing(m.armed, e.turnId)
        slot.after = mine !== null && slot.isMine ? armedWith(slot.before, mine) : slot.before

        return isSameArmed(m.armed, slot.after) ? m : { ...m, armed: slot.after }
      })
    } catch {
      slot.isMine = false
      slot.isSent = false
    }
    const head = headOf(e.text)
    const typed = slot.isMine && slot.mine !== null && e.turnId !== undefined ? { turnId: e.turnId, head, armed: slot.mine } : null
    if (slot.isMine) {
      // the person writes again: what they typed over another turn waits for none now
      forgotten(other => other.turnId === e.turnId)
      if (typed !== null) {
        typedOver.push(typed)
        typedOver.splice(0, Math.max(0, typedOver.length - MOST_TYPED))
      }
    }
    if (slot.isSent && head !== '') {
      woke.push(head)
      woke.splice(0, Math.max(0, woke.length - MOST_WOKEN))
    }
    const entered = await next(e)
    if (slot.isMine && entered.drop !== undefined) {
      // refused on the way in: no turn follows it, and what stood before stands again
      forgotten(other => other !== typed)
      try {
        await changed($, m => (isSameArmed(m.armed, slot.after) ? { ...m, armed: slot.before } : m))
      } catch {
        // the next prompt arms anew
      }
    }

    return entered
  })

  // What was typed while a turn ran is handed to that turn at its next step: it begins no
  // task, and the running task is about what it names too. The text goes on unchanged.
  on('prompt.attachment', { type: 'queued_command' }, async ($, e, next) => {
    try {
      if (e.agentId === undefined && typedOver.length > 0) {
        // the prompt follows the engine's own words; a report or a notice that merely
        // contains it is not it
        const text = squeezed(e.text)
        const lead = HANDED.exec(text)
        const body = lead === null ? null : text.slice(lead.index + lead[0].length)
        const at = body === null ? -1 : typedOver.findIndex(typed => typed.head !== '' && body.startsWith(typed.head))
        const handed = at < 0 ? undefined : typedOver.splice(at, 1)[0]
        if (handed !== undefined) {
          // another prompt typed over the same turn may still wait for a step of it, or for a turn of its own
          const rest = typedOver.filter(typed => typed.turnId === handed.turnId)
          const waiting = rest.reduce<Armed | null>((all, typed) => armedWith(all, typed.armed), null)
          await changed($, m => folded(m, handed.turnId, rest.length > 0 ? handed.armed : undefined, waiting))
        }
      }
    } catch {
      // the prompt stands armed until the next one is submitted
    }

    return next(e)
  })

  // A fork that a command of the person's starts (/subtask, /fork) raises no
  // `prompt.submit`: what followed the command is the task's prompt, and the fork's own
  // turn begins the task.
  on('agent.spawn', async ($, e, next) => {
    if (!e.fork || e.tool_use_id !== '' || e.parentAgentId !== undefined) return next(e)
    // stored before the fork is started: its turn may begin before the spawn is answered
    const slot: { armed: Armed | null } = { armed: null }
    try {
      const armed = await armedFrom($, { kind: '' }, e.prompt)
      // one spawned while a main turn runs is that turn's task's, wherever its own turn starts
      const idle = { is: false }
      await changed($, m => {
        idle.is = m.mainOpen.length === 0 && (m.adrift === null || m.adrift.ids.length === 0)

        return idle.is ? { ...m, fork: { agentId: '', armed } } : m
      })
      if (idle.is) slot.armed = armed
    } catch {
      // the fork is counted in the task before it
    }
    const { armed } = slot
    const isMine = (m: Meter) => m.fork !== null && m.fork.agentId === '' && isSameArmed(m.fork.armed, armed)
    try {
      const answer = await next(e)
      const agentId = answer.deny === undefined ? (answer.agentId ?? null) : null
      if (armed !== null) {
        // told which agent it is; a spawn refused starts no turn
        await changed($, m =>
          isMine(m) ? { ...m, fork: agentId === null ? null : { agentId, armed } } : m,
        ).catch(() => undefined)
      }

      return answer
    } catch (err) {
      if (armed !== null) await changed($, m => (isMine(m) ? { ...m, fork: null } : m)).catch(() => undefined)
      throw err
    }
  })

  on('turn.start', async ($, e, next) => {
    const now = await $.clock.now()

    if (e.agentId !== undefined) {
      const agentId = e.agentId
      const before = await standingOf($).catch(() => null)
      const isFirst =
        before !== null &&
        before.mainOpen.length === 0 &&
        (before.began === null || isForkOf(before, agentId)) &&
        !isLeftOver(before, agentId)
      if (isFirst) {
        const [usd, session, surfaces] = await Promise.all([
          costNow($),
          $.session.id().catch(() => ''),
          $.session.surfaces().catch(() => []),
        ])
        const slot: { closed: Meter | null } = { closed: null }
        await changed($, m => {
          const after = openedFor(m, agentId, now, usd, session, surfaces)
          // a task begins here, and a subagent of the one before is still at work
          slot.closed = after.tasks > m.tasks && isClosing(m) ? m : null

          return begun(after, e.turnId, now, false, agentId)
        })
        if (slot.closed !== null) awaited($, closed($, slot.closed, now, usd, surfaces))
      } else {
        // an agent of a conversation before a /clear begins no task in this one, and its
        // turn is not this conversation's AI time: what it uses goes to its own
        await changed($, m =>
          isLeftOver(m, agentId) ? strayed(m, e.turnId) : begun(m, e.turnId, now, false, agentId),
        )
      }

      return next(e)
    }

    const [usd, session, surfaces] = await Promise.all([
      costNow($),
      $.session.id().catch(() => ''),
      $.session.surfaces().catch(() => []),
    ])
    // a turn that starts with what the engine sent answers that, not a prompt that waits
    const head = headOf(e.text)
    // a prompt of the person's that waits for a turn of its own is theirs, though it reads as something sent before
    const isTyped = typedOver.some(typed => typed.head === head)
    const sent = head === '' || isTyped ? -1 : woke.indexOf(head)
    if (sent >= 0) woke.splice(sent, 1)
    const opening = { text: e.text, surfaces, isWoken: sent >= 0 }
    const slot: { closed: Meter | null; over: string | undefined } = { closed: null, over: undefined }
    await changed($, m => {
      const isBegun = isOpening(m, opening)
      slot.closed = isBegun && isClosing(m) ? m : null
      slot.over = isBegun ? m.armed?.over : undefined

      return begun(opened(m, now, usd, session, opening), e.turnId, now, true)
    })
    // the prompt that waited for a turn of its own has it
    const { over } = slot
    if (over !== undefined) forgotten(typed => typed.turnId !== over)
    if (slot.closed !== null) awaited($, closed($, slot.closed, now, usd, surfaces))

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const now = await $.clock.now()
    const isMain = e.agentId === undefined
    // /cost's total as the turn ends: what the task's record says, and where the next
    // task's dollars start. Read before the turn is counted, and noted in the same write.
    const usd = await costNow($)
    const slot: { late: Home | null } = { late: null }
    const m = await changed($, m => {
      slot.late = isMain ? null : lateOf(m, e.turnId)
      const done = ended(m, e.turnId, now, e.durationMs, isMain)
      const after =
        slot.late === null
          ? counted(done, e.usage, isMain, now, e.durationMs)
          : countedLate(done, e.turnId, e.usage)

      // a record of the task follows, unless the main loop is still at work on it
      return isMain || after.mainOpen.length === 0 ? marked(after, usd) : after
    })
    const answered = await next(e)

    if (slot.late !== null) {
      try {
        const late = slot.late
        const isBehind = unsettled > 0
        // What it cost since the task being counted was last recorded falls in that
        // task, as the cost is one total: recorded now, where no turn of its own will.
        // The two holds run side by side: 3 s at most for both.
        const current =
          m.mainOpen.length === 0 && m.began !== null
            ? $.session
                .surfaces()
                .catch(() => [])
                .then(surfaces => written($, m, now, usd, surfaces, false, isBehind))
            : Promise.resolve()
        await Promise.all([amended($, late, e.usage, now), current])
      } catch (err) {
        whisper($, err)
      }

      return answered
    }

    // A subagent's end while the main loop works is told by the main loop's own end. One
    // that outlived the answer is counted in the task now, so the task is recorded again.
    if (!isMain && m.mainOpen.length > 0) return answered

    try {
      const surfaces = await $.session.surfaces().catch(() => [])
      if (isMain && (m.isInteractive || surfaces.length > 0)) {
        for (const row of report(m, now, usd)) $.ui.log(row)
      }
      await written($, m, now, usd, surfaces, isMain)
    } catch (err) {
      whisper($, err)
    }

    return answered
  })

  // A question to the person, or a plan put up for approval, is the dialog itself: the
  // call lasts as long as the person takes, and that is not AI time.
  on('tool.call', { tool: ['AskUserQuestion', 'ExitPlanMode'] }, async ($, e, next) => {
    const asked = await $.clock.now()
    // While the main loop waits for the person a subagent may go on working: that much of
    // the wait is AI time. A subagent's own question is taken whole, as its spawner waits.
    const sideAsked =
      e.agentId === undefined
        ? await standingOf($).then(
            m => sideAt(m, asked),
            () => null,
          )
        : null
    try {
      return await next(e)
    } finally {
      try {
        const now = await $.clock.now()
        await changed($, m => {
          const worked = sideAsked === null ? 0 : Math.max(0, sideAt(m, now) - sideAsked)

          return held(m, Math.max(0, now - asked - worked))
        })
      } catch {
        // the turn was cut while the dialog was up; nothing to record it with
      }
    }
  })

  // A Jira tool call that went through names the issue the work is about. Only the
  // issue argument is read: never a comment's body, a search's text or the answer.
  on('tool.call', { tool: /^mcp__.*(atlassian|jira).*__/i }, async ($, e, next) => {
    const answer = await next(e)
    try {
      const found = toolKeys(e.tool, e as Readonly<Record<string, unknown>>)
      const isRefused = 'deny' in answer || ('isError' in answer && answer.isError === true)
      if (found.keys.length > 0 && !isRefused) {
        // the server's own word that the call only looked counts as well as its name
        const isRead = found.isRead || ('isReadOnly' in answer && answer.isReadOnly === true)
        await changed($, m => noted(m, { ...found, isRead }, e.agentId === undefined))
      }
    } catch {
      // the task goes without this call's ticket
    }

    return answer
  })
}
