import { mock } from 'claude-code/testing'
import type {
  AgentSpawnInput,
  FsEntry,
  FsStat,
  On,
  StoreSetResult,
  ToolCallResult,
  TurnUsage,
  VcsWorkingCopy,
} from 'claude-code'

import { blockOf, bytesOf, dayOf, isDay, isTask } from '../hooks/ledger'
import type { DayRecord, TaskRecord } from '../hooks/ledger'

// What the tests stand the mod on: the engine beneath it, in memory. Every value here is
// made up; nothing is read from the machine the tests run on but its time zone, which
// decides the day a file is named for (so file names are worked out, never spelled).

export const NOW = 1_795_000_000_000
export const MIN = 60_000
// not under /home: macOS mounts that on demand, and the engine takes such a path for a
// network location
export const HOME = '/Users/dev'
export const ROOT = '/Users/dev/.claude/statistics'
export const WORK = '/Users/dev/work/app'
export const SESSION = 'aaaa1111-0000-4000-8000-000000000001'

// The day's and the month's file for a task that began at `ms`.
export function dayFile(ms: number = NOW, root: string = ROOT, sep: string = '/'): string {
  const day = dayOf(ms)

  return [root, day.slice(0, 7), `${day}.md`].join(sep)
}

export function monthFile(ms: number = NOW, root: string = ROOT, sep: string = '/'): string {
  return [root, `${dayOf(ms).slice(0, 7)}.md`].join(sep)
}

// An in-memory file system with versions, beneath `$.fs`. It is no kinder than the
// engine's where a test says so: `state` refuses, delays, races and bounds its calls.
export function disk(on: On, files: Record<string, string> = {}) {
  const held = new Map<string, { text: string; version: number; mtimeMs: number }>()
  let minted = 0
  // each write a millisecond after the one before it
  const put = (path: string, text: string) => void held.set(path, { text, version: ++minted, mtimeMs: NOW + minted })
  for (const [path, text] of Object.entries(files)) put(path, text)
  // the rejection the engine gives for a path that is not there ends ` failed: ENOENT`
  const missing = (op: string, path: string) => ({ deny: `${op} ${path} failed: ENOENT` })
  const state = {
    race: undefined as (() => void) | undefined,
    failure: undefined as string | undefined, // every call is refused with this
    isVersionless: false, // `stat` tells no version
    conditional: 0, // writes made with `ifVersion`
    plain: 0, // writes made without
    stats: 0,
    reads: 0,
    lists: 0,
    // runs before each call is answered: a test delays one, or never lets it settle
    before: undefined as ((op: string, path: string) => Promise<void> | void) | undefined,
    writeErrors: [] as string[], // errnos the next writes are refused with, oldest first
    // the reason a write is refused for; when `isCut`, the file is left cut short, as a
    // write that failed half way leaves it
    failWrite: undefined as ((path: string, text: string) => string | undefined) | undefined,
    isCut: false,
    alwaysMiss: undefined as string | undefined, // a path's ending whose conditional writes always find another writer first
    maxChars: 0, // a file longer than this is neither read nor written, as over the engine's 4 MiB; 0 for no limit
  }
  const refused = (op: string, path: string) => ({ deny: `${op} ${path} failed: ${state.failure}` })

  on('fs.stat', async (_, e) => {
    await state.before?.('fs.stat', e.path)
    state.stats += 1
    if (state.failure !== undefined) return refused('fs.stat', e.path)
    const file = held.get(e.path)
    if (file === undefined) return missing('fs.stat', e.path)
    const stat: FsStat = {
      kind: 'file',
      size: bytesOf(file.text),
      mtimeMs: file.mtimeMs,
      isLink: false,
      ...(state.isVersionless ? {} : { version: file.version }),
    }

    return { value: stat }
  })
  on('fs.list', async (_, e) => {
    await state.before?.('fs.list', e.path)
    state.lists += 1
    if (state.failure !== undefined) return refused('fs.list', e.path)
    const entries: FsEntry[] = []
    for (const [path, file] of held) {
      const name = path.slice(e.path.length + 1)
      const isUnder = path.startsWith(e.path) && /^[\\/]$/.test(path.charAt(e.path.length)) && !/[\\/]/.test(name)
      if (isUnder) entries.push({ name, kind: 'file', size: bytesOf(file.text), mtimeMs: file.mtimeMs, isLink: false })
    }

    return entries.length === 0 ? missing('fs.list', e.path) : { value: entries }
  })
  on('fs.read', async (_, e) => {
    await state.before?.('fs.read', e.path)
    state.reads += 1
    if (state.failure !== undefined) return refused('fs.read', e.path)
    const file = held.get(e.path)
    if (file === undefined) return missing('fs.read', e.path)
    if (state.maxChars > 0 && file.text.length > state.maxChars) return { deny: `fs.read ${e.path} failed: over 4 MiB` }

    return { value: file.text }
  })
  on('fs.write', async (_, e) => {
    await state.before?.('fs.write', e.path)
    const errno = state.writeErrors.shift()
    if (errno !== undefined) return { deny: `fs.write ${e.path} failed: ${errno}` }
    if (state.failure !== undefined) return refused('fs.write', e.path)
    if (state.maxChars > 0 && e.text.length > state.maxChars) return { deny: `fs.write ${e.path} failed: over 4 MiB` }
    const why = state.failWrite?.(e.path, e.text)
    if (why !== undefined) {
      if (state.isCut) put(e.path, e.text.slice(0, Math.floor(e.text.length / 2)))

      return { deny: `fs.write ${e.path} failed: ${why}` }
    }
    state.race?.()
    state.race = undefined
    if (e.ifVersion === undefined) {
      state.plain += 1
      put(e.path, e.text)

      return { value: undefined }
    }
    state.conditional += 1
    if (state.alwaysMiss !== undefined && e.path.endsWith(state.alwaysMiss)) {
      // another session lands a write first, every time
      put(e.path, held.get(e.path)?.text ?? '')
      const lost: StoreSetResult = { isSet: false, version: minted }

      return { value: lost }
    }
    const standing = held.get(e.path)?.version ?? 0
    if (standing !== e.ifVersion) {
      const miss: StoreSetResult = { isSet: false, version: standing }

      return { value: miss }
    }
    put(e.path, e.text)
    const landed: StoreSetResult = { isSet: true, version: minted }

    return { value: landed }
  })

  return {
    state,
    put,
    read: (path: string) => held.get(path)?.text,
    paths: () => [...held.keys()].sort(),
    // The path held that ends so. A path spelled for another system (`C:\\…` on a Mac)
    // reaches the disk as a relative one, under the folder the tests run in.
    ending: (suffix: string) => [...held.keys()].find(path => path.endsWith(suffix)) ?? '',
    tasks: (path: string): TaskRecord[] => blockOf(held.get(path)?.text ?? '', isTask).rows,
    days: (path: string): DayRecord[] => blockOf(held.get(path)?.text ?? '', isDay).rows,
    // another session's write, landing just before the mod's next write is judged
    raceOnce: (run: () => void) => {
      state.race = run
    },
  }
}

// A `$.state` bottom that really holds one value at a version, as the engine keeps a
// value an earlier version of the mod left: what a write conditioned on a version meets.
export function standing(on: On, first: unknown) {
  const held = { value: first, version: 1 }
  on('state.get', () => ({ value: { value: held.value, version: held.version } }) as never)
  on('state.set', (_, e) => {
    if (e.ifVersion !== undefined && e.ifVersion !== held.version) {
      return { value: { isSet: false, version: held.version } } as never
    }
    held.value = e.value
    held.version += 1

    return { value: { isSet: true, version: held.version } } as never
  })

  return held
}

export type HostOptions = {
  env?: Record<string, string> // the whole environment; HOME alone when left out
  files?: Record<string, string>
  store?: Record<string, unknown>
  platform?: 'macos' | 'windows' | 'linux'
  isStoreRefusing?: boolean // `$.store` rejects every call
}

// Stands for the engine beneath the mod: a clock the test moves, the rows logged to the
// transcript, /cost's running estimate, the session's own facts, a disk and a store.
export function host(on: On, options: HostOptions = {}) {
  const clock = mock.clock(on, { now: NOW })
  const envOf: Record<string, string> = options.env ?? { HOME }
  // a store the test can read, behaving as `mock.store` does
  const kept = new Map<string, { value: unknown; version: number }>()
  for (const [key, value] of Object.entries(options.store ?? {})) kept.set(key, { value, version: 1 })
  const files = disk(on, options.files)
  const logged: string[] = []
  const world = {
    usd: 0 as number | null, // null: the host keeps no cost
    session: SESSION,
    cwd: WORK,
    surfaces: [] as ('terminal' | 'desktop' | 'vscode' | 'mobile')[],
    copy: null as VcsWorkingCopy | null,
    waits: 0, // `$.session.waitUntil` calls
    waitLabels: [] as string[],
    debug: [] as string[], // rows sent to the debug log
    redacted: [] as string[], // every text `$.session.redact` was asked to mask
    // what the engine's mask makes of a text: here it hides words beginning `secret-`
    mask: (text: string): string => text.replace(/secret-[A-Za-z0-9]+/g, '[REDACTED]'),
    cwdCalls: 0,
    refusedEnv: new Set<string>(), // variables whose read is refused
    // calls the engine refuses: 'session.redact', 'session.usage', 'session.id',
    // 'session.cwd', 'session.info', 'session.surfaces', 'vcs.detect'
    refused: new Set<string>(),
    // what the engine does with a prompt before `next(e)` resolves: where it starts a
    // turn, the turn has started
    entering: undefined as ((text: string) => Promise<void>) | undefined,
    agentId: 'agent-1' as string | undefined, // the id the next spawned agent is given
    spawnDeny: undefined as string | undefined, // the reason the next spawns are refused for
    // what happens before a spawn is answered: where the agent's turn starts first, it has started
    spawning: undefined as (() => Promise<void>) | undefined,
    tool: (async () => ({ result: {} })) as () => Promise<ToolCallResult>,
  }
  on('env.get', (_, e) =>
    world.refusedEnv.has(e.name) ? { deny: `env.get ${e.name} refused` } : { value: envOf[e.name] },
  )
  if (options.isStoreRefusing === true) {
    on('store.get', () => ({ deny: 'store.get refused' }))
    on('store.set', () => ({ deny: 'store.set refused' }))
  } else {
    on('store.get', (_, e) => {
      const entry = kept.get(e.key)

      return (e.isVersioned ? { value: entry?.value, version: entry?.version ?? 0 } : { value: entry?.value }) as never
    })
    on('store.set', (_, e) => {
      const version = kept.get(e.key)?.version ?? 0
      if (e.ifVersion !== undefined && e.ifVersion !== version) {
        return { value: { isSet: false, version } } as never
      }
      kept.set(e.key, { value: e.value, version: version + 1 })

      return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: version + 1 } } as never
    })
  }
  on('ui.log', (_, e) => {
    if (e.to === 'debug') world.debug.push(e.text)
    else logged.push(e.text)

    return { value: undefined }
  })
  on('session.usage', () =>
    world.refused.has('session.usage')
      ? { deny: 'session.usage refused' }
      : {
          value: {
            startedAt: NOW,
            context: { window: 200_000 },
            rateLimits: [],
            ...(world.usd === null ? {} : { cost: { usd: world.usd } }),
          },
        },
  )
  on('session.id', () => (world.refused.has('session.id') ? { deny: 'session.id refused' } : { value: world.session }))
  on('session.cwd', () => {
    world.cwdCalls += 1

    return world.refused.has('session.cwd') ? { deny: 'session.cwd refused' } : { value: world.cwd }
  })
  on('session.surfaces', () =>
    world.refused.has('session.surfaces') ? { deny: 'session.surfaces refused' } : { value: world.surfaces },
  )
  on('session.info', () =>
    world.refused.has('session.info')
      ? { deny: 'session.info refused' }
      : { value: { transcriptPath: '', platform: options.platform ?? 'macos' } },
  )
  on('session.redact', (_, e) => {
    world.redacted.push(e.text)

    return world.refused.has('session.redact')
      ? { deny: 'session.redact refused' }
      : { value: world.mask(e.text) }
  })
  on('session.waitUntil', (_, e) => {
    world.waits += 1
    world.waitLabels.push(String((e as { label?: string }).label))

    return { value: undefined }
  })
  on('vcs.detect', () => {
    if (world.refused.has('vcs.detect')) throw new Error('vcs.detect failed')

    return world.copy
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('prompt.submit', async (_, e) => {
    if (e.text === 'refuse me') return { drop: 'no' }
    await world.entering?.(e.text)

    return { text: e.text }
  })
  on('prompt.attachment', (_, e) => ({ text: e.text }))
  on('agent.spawn', async () => {
    if (world.spawnDeny !== undefined) return { deny: world.spawnDeny }
    await world.spawning?.()

    return { model: 'claude-haiku-5-5', ...(world.agentId === undefined ? {} : { agentId: world.agentId }) }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => world.tool())

  return {
    clock,
    world,
    files,
    // the rows the mod has logged, oldest first: a Task row and a Session row per answer
    notices: () => [...logged],
    // the tasks in the file of the day the tests run on
    tasks: () => files.tasks(dayFile()),
    // what the store holds under a key
    stored: (key: string) => kept.get(key)?.value,
  }
}

export const usage = (
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  model = 'claude-fable-5-2',
): TurnUsage => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
  model,
})

export const done = (turnId: string, durationMs: number, used?: TurnUsage, agentId?: string) =>
  ({
    answer: 'ok',
    durationMs,
    isAborted: false,
    turnId,
    reason: 'answer',
    ...(used ? { usage: used } : {}),
    ...(agentId ? { agentId } : {}),
  }) as const

export const START = { cwd: WORK, surface: 'terminal', isInteractive: true } as const
export const HEADLESS = { cwd: WORK, surface: null, isInteractive: false } as const

type Kind = 'composer' | 'task-notification' | 'sdk' | 'scheduled-trigger' | 'peer' | 'bridge'

// What was typed while a turn ran, as the engine hands it to that turn at its next step.
export const handed = (text: string, agentId?: string) =>
  ({
    type: 'queued_command',
    text: `The user sent a new message while you were working:\n${text}`,
    origin: { kind: 'engine' },
    ...(agentId === undefined ? {} : { agentId }),
  }) as const

// The message a background agent's end wakes the main loop with.
export const handBack = (agentId: string) =>
  `<agent-message from="${agentId}">\n[Subagent hand-back] The text below is the final report of the agent.\n\ndone`

// An agent as the engine raises its spawn: the Agent tool's unless told otherwise.
export const spawned = (prompt: string, more: Partial<AgentSpawnInput> = {}): AgentSpawnInput => ({
  tool_use_id: 'toolu_1',
  prompt,
  description: 'a subagent',
  subagentType: 'general-purpose',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-fable-5-2',
  background: false,
  fork: false,
  ...more,
})

// A fork that a command of the person's starts: `/subtask <prompt>`.
export const forked = (prompt: string) =>
  spawned(prompt, { tool_use_id: '', subagentType: 'fork', background: true, fork: true })

// A prompt as the engine raises it: the person's own Enter unless another origin is named.
// `turnId` says it arrived while that turn ran.
export const typed = (text: string, kind: Kind = 'composer', turnId?: string) =>
  ({ text, wait: false, origin: { kind }, ...(turnId === undefined ? {} : { turnId }) }) as const

// A working copy as `$.vcs.detect` answers it.
export const copyOf = (root: string, branch: string | null, mainRoot: string | null = null): VcsWorkingCopy => ({
  vcs: 'git',
  root,
  mainRoot,
  revision: 'r1',
  branch,
  defaultBranch: 'main',
  remote: null,
})
