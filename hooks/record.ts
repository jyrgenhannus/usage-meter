import type { EngineInterface } from 'claude-code'

import type { Meter, Where } from '../types'
import { projectOf, projectsOf, tickets } from './jira'
import type { Tickets } from './jira'
import type { Place, TaskRecord } from './ledger'
import { aiTime, isWorth, spent } from './meter'
import { jobOf, originOf } from './origin'
import { homeOf, rootOf, separatorOf, shortened } from './paths'

// What a task's record says, gathered from the meter's value and from the session around
// it. The session is read when the task is recorded, never while a turn starts; the
// settings are read once, by the first prompt.

export type Settings = {
  place: Place | null // where the statistics go; null when there is nowhere to write
  home: string | undefined
  promptChars: number // how much of a prompt a record keeps; 0 for none
  projects: string[] // the Jira projects named in the environment
  marker: string | undefined // USAGE_METER_JOB
  xpc: string | undefined // XPC_SERVICE_NAME
  entry: string
  user: string
  platform: string
}

const DEFAULT_CHARS = 80
const MOST_CHARS = 500

// USAGE_METER_PROMPT_CHARS: a whole number, 0 to switch the excerpt off.
export function charsOf(value: string | undefined): number {
  const n = value === undefined || value.trim() === '' ? Number.NaN : Number(value)

  return Number.isInteger(n) && n >= 0 ? Math.min(n, MOST_CHARS) : DEFAULT_CHARS
}

// The environment does not change under a session: read once per load of the module.
let known: Settings | null = null

export async function settings($: EngineInterface): Promise<Settings> {
  if (known !== null) return known
  // A read that was refused says nothing about the variable: what is made of it serves
  // this call alone, and the next call reads again.
  let isWhole = true
  const unread = (): undefined => {
    isWhole = false

    return undefined
  }
  // `$.env.get` takes each name as a literal
  const dir = await $.env.get('USAGE_METER_DIR').catch(unread)
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR').catch(unread)
  const platform = (await $.session.info().catch(unread))?.platform ?? 'unknown'
  const home = homeOf({
    home: await $.env.get('HOME').catch(unread),
    userProfile: await $.env.get('USERPROFILE').catch(unread),
    platform,
  })
  // the excerpt's switch unread: nothing of the prompt is kept
  const chars = await $.env.get('USAGE_METER_PROMPT_CHARS').catch(() => {
    isWhole = false

    return '0'
  })
  const projects = await $.env.get('USAGE_METER_JIRA_PROJECTS').catch(unread)
  const marker = await $.env.get('USAGE_METER_JOB').catch(unread)
  const xpc = await $.env.get('XPC_SERVICE_NAME').catch(unread)
  const entry = await $.env.get('CLAUDE_CODE_ENTRYPOINT').catch(unread)
  const named = await $.env.get('USAGE_METER_USER').catch(unread)
  const user = await $.env.get('USER').catch(unread)
  const username = await $.env.get('USERNAME').catch(unread)
  const sep = separatorOf(platform)
  const root = rootOf({ dir, configDir, home, sep })
  const made: Settings = {
    place: root === null ? null : { root, sep },
    home,
    promptChars: charsOf(chars),
    projects: projectsOf(projects),
    marker,
    xpc,
    entry: entry ?? '',
    user: [named, user, username].find(name => name !== undefined && name.trim() !== '')?.trim() ?? '',
    platform,
  }
  if (isWhole) known = made

  return made
}

const PROJECTS = 'jira-projects' // the key in `$.store`: the project keys learned so far
const MOST_PROJECTS = 200
const TRIES = 3

function asList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

// The Jira projects known now: the ones the environment names, the ones any session has
// learned (kept in the mod's store, which sessions share), and the ones this task saw,
// which are added to the store.
async function projectsKnown($: EngineInterface, seed: readonly string[], seen: readonly string[]): Promise<string[]> {
  const learned = projectsOf(seen)
  let stored: string[] = []
  try {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const held = await $.store.get(PROJECTS, { isVersioned: true })
      stored = projectsOf(asList(held.value))
      const fresh = learned.filter(project => !stored.includes(project))
      if (fresh.length === 0) break
      const next = [...stored, ...fresh].sort().slice(0, MOST_PROJECTS)
      if ((await $.store.set(PROJECTS, next, { ifVersion: held.version })).isSet) break
    }
  } catch {
    // no store to read or write: the task goes by what it saw itself
  }

  return [...new Set([...seed, ...stored, ...learned])]
}

// The repository's main folder (else the working directory) and the branch, as the
// calling hook's loop is in them now.
async function whereNow($: EngineInterface, home: string | undefined): Promise<Where> {
  const cwd = await $.session.cwd().catch(() => '')
  const copy = cwd === '' ? null : await $.vcs.detect({ path: cwd }).catch(() => null)

  return { project: shortened(copy?.mainRoot ?? copy?.root ?? cwd, home) || '(unknown)', branch: copy?.branch ?? '' }
}

export type Moment = {
  now: number
  usd: number | null // /cost's estimate now
  surfaces: readonly string[] // what has drawn the session since the task began
  isMain: boolean // the hook that records is the main loop's own, not a subagent's
  isOwed?: boolean // recorded whatever it spent: a subagent of the task is still at work
}

let isTold = false // that there is nowhere to write, once per load

export type Draft = {
  task: TaskRecord
  tickets: Tickets
  place: Place
}

// The record of the task the meter is counting, as it stands at `moment`; null when
// there is no task, it spent nothing to speak of, or there is nowhere to write (told once
// in the debug log).
export async function drafted($: EngineInterface, m: Meter, moment: Moment): Promise<Draft | null> {
  const began = m.began
  if (began === null || !(moment.isOwed === true || isWorth(m, moment.usd))) return null
  // /cost unread now: the figure of the task's last record stands
  const usd = spent(m.task, moment.usd ?? began.seenUsd ?? null)
  const conf = await settings($)
  if (conf.place === null) {
    if (!isTold) {
      isTold = true
      try {
        $.ui.log('statistics not written: no home folder is known; set USAGE_METER_DIR to an absolute path', {
          to: 'debug',
        })
      } catch {
        // nowhere to say it
      }
    }

    return null
  }

  // a task recorded once keeps the id it was recorded under, though the session reads now
  const isNamed = began.session !== '' || began.isFiled === true
  const session = isNamed ? began.session : await $.session.id().catch(() => '')
  // Inside a subagent's hook the directory is the subagent's own (a worktree, another
  // repository): the task stays where the main loop's own hook last found it.
  const where = (moment.isMain ? undefined : began.where) ?? (await whereNow($, conf.home))
  const { branch } = where
  const prompt = began.prompt

  const seen = [...m.projects, ...(prompt?.urlKeys ?? []).map(projectOf)]
  const found = tickets({
    urlKeys: prompt?.urlKeys ?? [],
    bareKeys: prompt?.bareKeys ?? [],
    writeKeys: m.writeKeys,
    readKeys: m.readKeys,
    carried: m.carry?.keys ?? [],
    branch,
    projects: await projectsKnown($, conf.projects, seen),
    named: conf.projects,
  })

  const job = jobOf({
    marker: conf.marker,
    xpc: conf.xpc,
    isInteractive: m.isInteractive,
    surfaces: moment.surfaces,
    kind: prompt?.kind ?? '',
  })
  const origin = originOf({
    kind: prompt?.kind ?? '',
    from: prompt?.from ?? '',
    isInteractive: m.isInteractive,
    surfaces: moment.surfaces,
    job,
  })

  const task: TaskRecord = {
    v: 1,
    kind: 'task',
    id: `${session}@${began.start}`,
    session,
    n: m.tasks,
    start: began.start,
    end: moment.now,
    user: conf.user,
    platform: conf.platform,
    project: where.project,
    branch,
    mode: m.isInteractive ? 'interactive' : 'headless',
    surfaces: [...moment.surfaces],
    entry: conf.entry,
    originKind: prompt?.kind ?? '',
    origin: origin.label,
    job,
    isScheduled: origin.isScheduled,
    jira: found.keys,
    jiraFrom: found.from,
    byModel: m.byModel,
    aiMs: aiTime(m, m.task, moment.now),
    tokens: m.task.counts,
    agentRuns: m.task.agentRuns,
    usd: usd === null ? null : Math.round(usd * 1e6) / 1e6,
    prompt: conf.promptChars > 0 ? (prompt?.text ?? '') : '',
  }

  return { task, tickets: found, place: conf.place }
}
