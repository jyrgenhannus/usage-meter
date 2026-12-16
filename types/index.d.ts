// What usage-meter keeps for the session, in `$.state`: one value, so every event is one
// atomic write. The counting starts from zero with every session (a new process, /clear,
// /resume); what is known of the agents still at work is carried over a /clear or a /resume.
// What lasts longer is written elsewhere: the statistics files, and the Jira project keys
// the mod has learned, in `$.store`.

// Token counts as the API reports them, summed over turns.
export type Counts = {
  input: number // input tokens that were neither read from nor written to the prompt cache
  output: number // generated tokens, thinking included
  cacheRead: number // input tokens the prompt cache served
  cacheWrite: number // input tokens written to the prompt cache
}

// One stretch of work: the task since the last prompt, or the whole session.
export type Span = {
  counts: Counts // every turn that ended in it, the main loop's and the subagents'
  agentRuns: number // how many of those turns were a subagent's
  waitMs: number // time a question or a plan approval sat waiting for the person
  busyAtStart: number // the meter's busy time when the span began
  usdAtStart: number | null // /cost's estimate when it began; null where there is none
}

// A prompt the next main turn begins a task for, as far as the statistics need it. Of the
// prompt's own text the excerpt is kept, masked before it is stored, and the words that
// may name a Jira ticket: a key in a Jira link, and a bare key written in capitals or of
// a project the environment names (never one the mask hid).
export type Armed = {
  kind: string // where it came from: `prompt.submit`'s origin kind
  from: string // the channel server's or the plugin's name; '' for every other kind
  text: string // how the prompt began: credentials masked, cut to the excerpt's length; '' when excerpts are off
  urlKeys: string[] // issue keys in the Jira links the prompt holds
  bareKeys: string[] // bare keys in it, as written: tickets only where the project is known
  over?: string // the turn that ran when it was typed; absent for a prompt that gets a turn of its own
}

// Where a task runs, as its record says it.
export type Where = {
  project: string
  branch: string
}

// The task being counted.
export type Began = {
  session: string // the session's id when the task opened; '' while it could not be read
  start: number // when its first turn started, ms since the epoch
  prompt: Armed | null // the prompt that began it; null when the mod did not hear one
  where?: Where // where the main loop's own hook last found it; absent before its first record
  surfaces?: string[] // every surface that drew the session at the task's start or at a record of it
  seenUsd?: number // /cost's total when the task was last recorded; absent before, and where there is none
  isFiled?: boolean // a record of it has been made, under `session` as it stands
}

// The ticket a session last worked on: a later task that names none is filed under it.
export type Carry = {
  session: string
  keys: string[]
}

// A task by what its record's id is made of.
export type Home = {
  session: string
  start: number
}

// The main loop's turns that were in flight when the mod's code was last loaded anew.
export type Drift = {
  ids: string[]
  at: number // when the code was loaded
  busy: number // the busy time then
}

// A fork a command of the person's started with no prompt: its turn begins a task.
export type Fork = {
  agentId: string
  armed: Armed
}

// The agents heard before the last /clear or /resume. A turn one of them starts later is
// no part of the conversation that followed: what it uses is added to `home`, the last
// task of the conversation it came from that has a record (null: there is none).
export type LeftOver = {
  ids: string[]
  home: Home | null
}

export type Meter = {
  tasks: number // tasks begun so far
  armed: Armed | null // a prompt has been submitted that the next main turn begins a task for
  isInteractive: boolean // a person is at the prompt (`session.start`); true until told
  session: Span
  task: Span
  began: Began | null // the task `task` counts; null before the first
  byModel: Record<string, Counts> // the task's tokens by the model that answered
  writeKeys: string[] // issue keys the task's own Jira calls changed, oldest first
  readKeys: string[] // issue keys its Jira calls only read
  projects: string[] // Jira project keys seen in this session's Jira tool calls
  carry: Carry | null
  open: Record<string, number> // the turns running now: turn id -> when it started (ms)
  mainOpen: string[] // those of them that are the main loop's
  busySince: number | null // when `open` last went from empty to not; null while idle
  busyMs: number // the busy time of the intervals that have closed
  sideSince: number | null // as busySince, for the subagents' turns alone
  sideMs: number // as busyMs, for the subagents' turns alone
  adrift: Drift | null
  home: Record<string, number> // a subagent's turn running now -> the start of the task it began in
  strays: Record<string, Home> // subagents' turns that outlived their conversation -> their task
  agents: string[] // the agents whose turns this session has heard, the latest last
  fork: Fork | null
  leftover?: LeftOver
}

declare module 'claude-code' {
  interface PluginState {
    'usage-meter': { meter: Shaped<Meter> }
  }
}
