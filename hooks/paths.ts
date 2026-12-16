// Where the statistics folder is, on any system. Pure: no `$` here.
//
// `$.fs` takes a path as it is spelled: it expands no `~` and joins nothing, so the mod
// builds whole paths itself, with the separator of the system the engine runs on.

export type Separator = '/' | '\\'

// `$.session.info().platform`: `windows` alone writes paths with backslashes.
export function separatorOf(platform: string | undefined): Separator {
  return platform === 'windows' ? '\\' : '/'
}

function trimmed(part: string, sep: Separator): string {
  // Windows reads either slash as a separator; elsewhere a backslash is a name's own
  return sep === '\\' ? part.replace(/[\\/]+$/, '') : part.replace(/\/+$/, '')
}

// One path from its parts: `/home/dev/.claude` + `statistics`, `C:\Users\dev` + `.claude`.
export function joined(sep: Separator, first: string, ...rest: readonly string[]): string {
  return [trimmed(first, sep), ...rest].join(sep)
}

// Absolute as the system the engine runs on reads it: a path spelled for the other system
// (`C:\usage` on a Mac, `/usage` on Windows) would be read under the working directory.
function isAbsolute(path: string, sep: Separator): boolean {
  return sep === '\\' ? /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\') : path.startsWith('/')
}

export type HomeFacts = {
  home?: string | undefined // HOME
  userProfile?: string | undefined // USERPROFILE
  platform?: string | undefined
}

// The person's home folder: HOME, and on Windows USERPROFILE, where Claude Code keeps its
// own configuration folder. A HOME that a Unix-like shell set there is another folder
// (`C:\msys64\home\dev`) or no path the system reads (`/c/Users/dev`); it serves only
// where USERPROFILE is not set.
export function homeOf(env: HomeFacts): string | undefined {
  const isWindows = env.platform === 'windows'
  const set = (isWindows ? [env.userProfile, env.home] : [env.home, env.userProfile]).filter(
    (value): value is string => value !== undefined && value.trim() !== '',
  )
  if (!isWindows) return set[0]

  return set.find(value => /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) ?? set[0]
}

export type RootFacts = {
  dir?: string | undefined // USAGE_METER_DIR
  configDir?: string | undefined // CLAUDE_CONFIG_DIR
  home?: string | undefined
  sep: Separator
}

// The statistics folder: the one named, or `statistics` in Claude Code's configuration
// folder. A named folder is absolute, or starts with `~`; any other spelling would be
// read under each session's working directory, so it is passed over. Null when there is
// nowhere to write.
export function rootOf(facts: RootFacts): string | null {
  const { sep, home } = facts
  const dir = facts.dir?.trim() ?? ''
  if (dir === '~' && home !== undefined) return trimmed(home, sep)
  if (/^~[\\/]/.test(dir) && home !== undefined) return joined(sep, home, trimmed(dir.slice(2), sep))
  if (isAbsolute(dir, sep)) return trimmed(dir, sep) || dir
  const configDir = facts.configDir?.trim() ?? ''
  if (isAbsolute(configDir, sep)) return joined(sep, configDir, 'statistics')
  if (home !== undefined && isAbsolute(home, sep)) return joined(sep, home, '.claude', 'statistics')

  return null
}

// A path as the tables show it: the home folder as `~`, whichever separator follows it.
export function shortened(path: string, home: string | undefined): string {
  if (home === undefined || home.trim() === '') return path
  const base = home.replace(/[\\/]+$/, '')
  if (base === '') return path
  // a Windows path is spelled in either case and with either slash: git answers
  // `C:/Users/dev/app` where the environment says `C:\Users\dev`
  const isWindows = /^[A-Za-z]:/.test(base) || base.startsWith('\\\\')
  const plain = (text: string) => (isWindows ? text.replace(/\\/g, '/').toLowerCase() : text)
  const isSame = (a: string, b: string) => plain(a) === plain(b)
  if (isSame(path, base)) return '~'
  const next = path.charAt(base.length)

  return isSame(path.slice(0, base.length), base) && (next === '/' || next === '\\')
    ? `~${path.slice(base.length)}`
    : path
}
