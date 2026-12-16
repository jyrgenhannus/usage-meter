// How a task came about, as the statistics name it. Pure: no `$` here.

export type JobFacts = {
  marker: string | undefined // USAGE_METER_JOB: the job names itself, on any system
  xpc: string | undefined // XPC_SERVICE_NAME: what launchd sets for the jobs it starts
  isInteractive: boolean
  surfaces: readonly string[]
  kind: string // the prompt's origin kind; '' when the prompt was not heard
}

// The scheduled job the session runs for, or '' for none.
//
// A job that sets USAGE_METER_JOB in its own environment is taken at its word (Windows
// Task Scheduler, cron, a wrapper script). On macOS a launchd job is told without it:
// launchd sets XPC_SERVICE_NAME to the job's label, a terminal's shell has `0` there, and
// an app's children have `application.<bundle id>…`. That reading is trusted only where
// nobody is at the session: a run with no prompt and no app attached, for a task the host
// itself began (a person's message from elsewhere reaches such a run too).
export function jobOf(facts: JobFacts): string {
  const marker = (facts.marker ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (marker !== '') return marker
  if (facts.isInteractive || facts.surfaces.length > 0) return ''
  if (facts.kind !== 'sdk' && facts.kind !== '') return ''
  const xpc = (facts.xpc ?? '').trim()
  if (xpc === '' || xpc === '0' || xpc.startsWith('application.')) return ''

  return xpc.slice(0, 80)
}

export type OriginFacts = {
  kind: string // `prompt.submit`'s origin kind; '' when the prompt was not heard
  from: string // the channel server's or the plugin's name
  isInteractive: boolean
  surfaces: readonly string[]
  job: string
}

export type Origin = {
  label: string
  isScheduled: boolean // begun by a scheduler, not by a person
}

const OTHER_SESSION: readonly string[] = ['peer', 'coordinator', 'projects-relay']

// Where the session is read, for a prompt that names no source of its own: the SDK
// host's turn (`claude -p`, the Agent SDK, an app that drives the engine), or a turn
// whose prompt the mod did not hear.
function seat(facts: OriginFacts): string {
  if (facts.surfaces.includes('desktop')) return 'desktop app'
  if (facts.surfaces.includes('vscode')) return 'vs code'
  if (facts.surfaces.includes('mobile')) return 'mobile app'
  if (facts.isInteractive || facts.surfaces.includes('terminal')) return 'interactive'

  return 'headless'
}

export function originOf(facts: OriginFacts): Origin {
  if (facts.job !== '') return { label: `scheduled · ${facts.job}`, isScheduled: true }
  if (facts.kind === 'scheduled-trigger') return { label: 'scheduled · in session', isScheduled: true }
  if (facts.kind === 'composer') return { label: 'interactive', isScheduled: false }
  if (facts.kind === 'bridge') return { label: 'remote control', isScheduled: false }
  if (facts.kind === 'slack-ping') return { label: 'slack', isScheduled: false }
  if (facts.kind === 'channel') {
    return { label: facts.from === '' ? 'channel' : `channel · ${facts.from}`, isScheduled: false }
  }
  if (OTHER_SESSION.includes(facts.kind)) return { label: 'another session', isScheduled: false }
  if (facts.kind === 'plugin') {
    return { label: facts.from === '' ? 'plugin' : `plugin · ${facts.from}`, isScheduled: false }
  }

  return { label: seat(facts), isScheduled: false }
}
