// Which Jira tickets a task was about. Pure: no `$` here.
//
// A ticket is told from five places, the surest first:
//
//   1. the prompt: a key in a Jira link (`…/browse/ABC-12`, an issue list's or a board's
//      open issue), or a bare key (`ABC-12`) whose project is known;
//   2. the issues the task's own Jira tool calls changed (a comment, an edit, a
//      transition);
//   3. the issues those calls only read, when they are three or fewer: a search that
//      fans out over many issues says nothing;
//   4. the ticket the session last worked on, for a follow-up prompt that names none;
//   5. the git branch, when it spells a key of a known project.
//
// A key-shaped word is common where no ticket is meant (UTF-8, SHA-256, a CVE number),
// so a bare key counts only when its project is known: named in USAGE_METER_JIRA_PROJECTS,
// or seen before in a Jira link or in a Jira tool call's issue argument. A project the
// mod has only seen counts as Jira writes it, in capitals: `node-20` is no ticket because
// a link to NODE-5106 once went by. A project the environment names counts in any case
// (`abc-12`), since the person vouched for it. A bare key is a project key of 2 to 20
// characters and a number of 7 digits at most, so a longer word (`secret-20261216`, a
// piece of a token) is none, and a word that could never count is not kept at all. What
// a call writes about (a comment's body, a description, a search's text) and what it
// answers are never read.

const KEY = /^[A-Z][A-Z0-9_]*-\d+$/
const PROJECT = /^[A-Z][A-Z0-9_]*$/
// a key ends where no letter or digit follows: `ABC-12_fix` and `ABC-12.` hold one. Jira
// numbers issues from 1 and never pads them: `web-01` is a host's name
const WORDS = /\b([A-Za-z][A-Za-z0-9_]{1,19})-([1-9]\d{0,6})(?![A-Za-z0-9])/g
// a key in a Jira link: an issue's own page, an issue list's, or the one a board has open
const LINKED = /(?:\/browse\/|\/issues\/|[?&]selectedIssue=)([A-Za-z][A-Za-z0-9_]*-\d+)(?![A-Za-z0-9])/g
const LINK = new RegExp(LINKED.source)
// Jira Cloud's hosts, and a host of one's own that says what it is
const JIRA_HOST = /(^|\.)atlassian\.net$|jira/i
const LONGEST_URL = 300 // characters before the key's part of a link that are searched for the host
const JIRA_TOOL = /^mcp__.*(atlassian|jira).*__/i
const READS = /^(get|list|search|fetch|read|find|lookup)/i
const PREFIX = /^(jira|issues?|atlassian)[_-]/i // a server's own prefix: `jira_get_issue`, `issue_read`
const KEY_FIELDS = ['issueIdOrKey', 'issueKey', 'issue_key'] as const

export const SCANNED = 20_000 // characters of a prompt that are looked at
const MOST = 24 // keys kept from one source
export const MOST_WORDS = 200 // bare keys kept from a prompt until the known projects sort them

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

export function isKey(text: string): boolean {
  return KEY.test(text)
}

// ABC-12 -> ABC
export function projectOf(key: string): string {
  return key.slice(0, key.lastIndexOf('-'))
}

// USAGE_METER_JIRA_PROJECTS, or any list of project keys: `ABC, demo` -> ABC, DEMO
export function projectsOf(list: string | readonly string[] | undefined): string[] {
  const parts = typeof list === 'string' ? list.split(/[\s,;]+/) : (list ?? [])

  return unique(parts.map(part => part.trim().toUpperCase()).filter(part => PROJECT.test(part)))
}

export type PromptKeys = {
  urlKeys: string[] // keys in Jira links: tickets, whatever the project
  bareKeys: string[] // the other keys, as written: tickets where the project is known
}

// The host of the link that ends where the key's part begins: `https://example.atlassian.net`
// -> example.atlassian.net. Read backwards from there, so a long paste costs no more.
function hostBefore(text: string, end: number): string {
  let start = end
  while (start > 0 && end - start < LONGEST_URL && !/\s/.test(text.charAt(start - 1))) start -= 1
  const link = text.slice(start, end).replace(/^.*:\/\//, '')

  return link.split(/[/?#:]/)[0] ?? ''
}

// `named`: the projects the environment names. A bare key is kept when it is written in
// capitals, as a project learned at any time counts, or when its project is one of them.
export function promptKeys(text: string, named: readonly string[] = []): PromptKeys {
  const head = text.slice(0, SCANNED)
  const urlKeys: string[] = []
  for (const match of head.matchAll(LINKED)) {
    const key = match[1] ?? ''
    if (JIRA_HOST.test(hostBefore(head, match.index))) urlKeys.push(key.toUpperCase())
  }
  const bareKeys: string[] = []
  for (const [, project = '', number = ''] of head.matchAll(WORDS)) {
    const word = `${project}-${number}`
    if (isKey(word) || named.includes(project.toUpperCase())) bareKeys.push(word)
  }
  const links = unique(urlKeys).slice(0, MOST)

  return {
    urlKeys: links,
    bareKeys: unique(bareKeys)
      .filter(word => !links.includes(word.toUpperCase()))
      .slice(0, MOST_WORDS),
  }
}

export type ToolKeys = {
  isJira: boolean // a tool of a Jira or Atlassian MCP server
  isRead: boolean // one that only looks: its keys are weaker evidence
  keys: string[]
}

function keyIn(holder: unknown): string[] {
  if (typeof holder !== 'object' || holder === null) return []
  const fields = holder as Readonly<Record<string, unknown>>

  return KEY_FIELDS.map(field => fields[field])
    .filter((value): value is string => typeof value === 'string')
    .map(value => (LINK.exec(value)?.[1] ?? value).trim().toUpperCase())
    .filter(isKey)
}

// The issue a Jira tool call names as its target: `issueIdOrKey` and its spellings, on
// the call or under `inputs` (a server's generic execute tools). The argument may be the
// issue's link. A numeric id is no key.
export function toolKeys(tool: string, args: Readonly<Record<string, unknown>>): ToolKeys {
  if (!JIRA_TOOL.test(tool)) return { isJira: false, isRead: false, keys: [] }
  const operation = tool.slice(tool.lastIndexOf('__') + 2)

  return {
    isJira: true,
    isRead: READS.test(operation.replace(PREFIX, '')) || operation === 'executeRead',
    keys: unique([...keyIn(args), ...keyIn(args['inputs'])]),
  }
}

// The first key of a known project a branch name spells: `abc-48-new-checkout` -> ABC-48,
// `feature_ABC-12_login` -> ABC-12 (a prefix joined with an underscore is no part of it)
export function branchKeys(branch: string, projects: readonly string[]): string[] {
  for (const [, word = '', number = ''] of branch.matchAll(WORDS)) {
    const project = [word, word.slice(word.lastIndexOf('_') + 1)].find(part => projects.includes(part.toUpperCase()))
    if (project !== undefined) return [`${project.toUpperCase()}-${number}`]
  }

  return []
}

export type JiraFrom = 'prompt' | 'write' | 'read' | 'carried' | 'branch' | ''

export type Tickets = {
  keys: string[]
  from: JiraFrom // which of the places above named them; '' for none
}

export type TicketFacts = {
  urlKeys: readonly string[]
  bareKeys: readonly string[]
  writeKeys: readonly string[]
  readKeys: readonly string[]
  carried: readonly string[]
  branch: string
  projects: readonly string[] // the known projects, as they stand when the task is recorded
  named: readonly string[] // those of them the environment names: their keys count in any case
}

const READ_FAN_OUT = 3

export function tickets(facts: TicketFacts): Tickets {
  const named = unique([
    ...facts.urlKeys,
    ...facts.bareKeys
      .filter(word => (isKey(word) ? facts.projects : facts.named).includes(projectOf(word).toUpperCase()))
      .map(word => word.toUpperCase()),
  ]).slice(0, MOST)
  if (named.length > 0) return { keys: named, from: 'prompt' }
  const written = unique(facts.writeKeys).slice(0, MOST)
  if (written.length > 0) return { keys: written, from: 'write' }
  const read = unique(facts.readKeys)
  if (read.length > 0 && read.length <= READ_FAN_OUT) return { keys: read, from: 'read' }
  if (facts.carried.length > 0) return { keys: [...facts.carried], from: 'carried' }
  const branch = branchKeys(facts.branch, facts.projects)
  if (branch.length > 0) return { keys: branch, from: 'branch' }

  return { keys: [], from: '' }
}
