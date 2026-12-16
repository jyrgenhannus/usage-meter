import { expect, test } from 'claude-code/testing'

import { branchKeys, isKey, projectOf, projectsOf, promptKeys, tickets, toolKeys } from '../hooks/jira'
import type { TicketFacts } from '../hooks/jira'

// Which Jira tickets a task was about: the rules, one row a case.

test('a key is a project, a dash and a number', () => {
  for (const [text, is] of [
    ['ABC-12', true],
    ['A1_B-7', true],
    ['abc-12', false],
    ['ABC-', false],
    ['ABC-12a', false],
    ['12-ABC', false],
    ['10042', false],
  ] as const) {
    expect(isKey(text), text).toBe(is)
  }
  expect(projectOf('ABC-12')).toBe('ABC')
  expect(projectOf('A1_B-7')).toBe('A1_B')
})

test('the projects named in the environment', () => {
  for (const [list, projects] of [
    [undefined, []],
    ['', []],
    ['ABC', ['ABC']],
    ['abc, demo ;X_1  ABC', ['ABC', 'DEMO', 'X_1']],
    ['1ABC, A-B, ok', ['OK']],
  ] as const) {
    expect(projectsOf(list), String(list)).toEqual([...projects])
  }
})

test('the keys a prompt holds: those in Jira links, and the bare keys that may count', () => {
  for (const [text, urlKeys, bareKeys] of [
    ['nothing here', [], []],
    ['do https://example.atlassian.net/browse/ABC-12 now', ['ABC-12'], []],
    ['example.atlassian.net/browse/abc-12?focusedCommentId=1', ['ABC-12'], []],
    ['[the ticket](https://jira.example.com/jira/browse/DEMO-7)', ['DEMO-7'], []],
    ['https://jira.example.com:8443/browse/DEMO-7.', ['DEMO-7'], []],
    // a link to somewhere else is no Jira link: its key is a bare one
    ['https://shop.example.com/browse/ITEM-42', [], ['ITEM-42']],
    // a bare key in capitals is kept: whether it counts is the known projects' to say
    ['fix abc-12, DEMO-7 and abc-12 again', [], ['DEMO-7']],
    ['UTF-8, SHA-256 and CVE-2026-1234', [], ['UTF-8', 'SHA-256', 'CVE-2026']],
    ['on branch feature/abc-48-new-checkout', [], []],
    ['abc-12def x-1y', [], []],
    // a key ends where no letter or digit follows
    ['ABC-12_fix, ABC-13. and ABC-14_', [], ['ABC-12', 'ABC-13', 'ABC-14']],
    ['https://example.atlassian.net/browse/ABC-12 and abc-12 and ABC-13', ['ABC-12'], ['ABC-13']],
    // the other forms a Jira link has: an issue list's, and the issue a board has open
    ['https://example.atlassian.net/jira/software/projects/ABC/issues/ABC-21', ['ABC-21'], []],
    ['https://example.atlassian.net/jira/software/c/projects/ABC/boards/3?selectedIssue=ABC-22', ['ABC-22'], []],
    ['https://example.atlassian.net/issues/?filter=1&selectedIssue=abc-23&x=1', ['ABC-23'], []],
    ['https://tracker.example.com/issues/ITEM-42', [], ['ITEM-42']],
  ] as const) {
    expect(promptKeys(text), text).toEqual({ urlKeys: [...urlKeys], bareKeys: [...bareKeys] })
  }
})

test('a bare key not in capitals is kept, as written, only for a project the environment names', () => {
  for (const [text, bareKeys] of [
    ['fix abc-12, DEMO-7 and abc-12 again', ['abc-12', 'DEMO-7']],
    ['on branch feature/abc-48-new-checkout', ['abc-48']],
    ['abc-51-55 and Abc-9', ['abc-51', 'Abc-9']],
    ['demo-7 is of no project named here', []],
  ] as const) {
    expect(promptKeys(text, ['ABC']).bareKeys, text).toEqual([...bareKeys])
  }
})

test('a word too long for a project key or an issue number is no key, whatever is named', () => {
  const named = ['SECRET', 'XOXB', 'SSN', 'X', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ']
  for (const text of [
    'log in with secret-20261216 and SECRET-20261216',
    'the bot token is xoxb-123456789012-abcdefghij',
    'ref customer-4471-ssn-123456789 and SSN-123456789',
    'X-1 and x-2',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ-1',
    `${'Q'.repeat(19_000)}-1`,
  ]) {
    expect(promptKeys(text, named).bareKeys, text).toEqual([])
  }
  // the longest that still is one
  expect(promptKeys('ABCDEFGHIJ0123456789-1234567').bareKeys).toEqual(['ABCDEFGHIJ0123456789-1234567'])
  expect(promptKeys('AB-1').bareKeys).toEqual(['AB-1'])
})

test('a long paste is read to its limit, and no further', () => {
  const paste = `${'x'.repeat(30_000)} ABC-12`
  expect(promptKeys(paste)).toEqual({ urlKeys: [], bareKeys: [] })
  expect(promptKeys(`ABC-12 ${paste}`).bareKeys).toEqual(['ABC-12'])
})

test('the issue a Jira tool call names', () => {
  for (const [tool, args, isJira, isRead, keys] of [
    ['Bash', { command: 'echo ABC-12', issueIdOrKey: 'ABC-12' }, false, false, []],
    ['mcp__github__issue_read', { issueKey: 'ABC-12' }, false, false, []],
    ['mcp__atlassian__getJiraIssue', { issueIdOrKey: 'ABC-12' }, true, true, ['ABC-12']],
    ['mcp__atlassian__listJiraIssueComments', { issueIdOrKey: 'abc-12 ' }, true, true, ['ABC-12']],
    ['mcp__atlassian__getJiraIssue', { issueIdOrKey: '10042' }, true, true, []],
    ['mcp__atlassian__getJiraIssue', { issueIdOrKey: 12 }, true, true, []],
    ['mcp__atlassian__editJiraIssue', { issueIdOrKey: 'ABC-12', fields: { description: 'see DEMO-7' } }, true, false, ['ABC-12']],
    ['mcp__atlassian__transitionJiraIssue', { issueIdOrKey: 'ABC-12' }, true, false, ['ABC-12']],
    ['mcp__atlassian__addOrEditJiraIssueComment', { issueIdOrKey: 'ABC-12', commentBody: 'DEMO-7 too' }, true, false, ['ABC-12']],
    ['mcp__atlassian__searchJiraIssuesUsingJql', { jql: 'key in (ABC-12, ABC-13)' }, true, true, []],
    ['mcp__atlassian__createJiraIssue', { projectKey: 'ABC', parent: 'ABC-1' }, true, false, []],
    ['mcp__atlassian__executeRead', { name: 'listTransitions', inputs: { issueIdOrKey: 'ABC-12' } }, true, true, ['ABC-12']],
    ['mcp__atlassian__executeWrite', { name: 'uploadAttachment', inputs: { issueIdOrKey: 'ABC-12' } }, true, false, ['ABC-12']],
    ['mcp__atlassian__executeWrite', { name: 'createIssueLink', inputs: { inwardIssue: 'ABC-1', outwardIssue: 'ABC-2' } }, true, false, []],
    ['mcp__claude_ai_Atlassian__getJiraIssue', { issueIdOrKey: 'ABC-12' }, true, true, ['ABC-12']],
    ['mcp__my-jira__issue_update', { issue_key: 'ABC-12', issueKey: 'ABC-13' }, true, false, ['ABC-13', 'ABC-12']],
    ['mcp__atlassian__getConfluenceContent', { id: '99', title: 'ABC-12 notes' }, true, true, []],
  ] as const) {
    expect(toolKeys(tool, args), tool).toEqual({ isJira, isRead, keys: [...keys] })
  }
})

test('the key a branch spells, of a known project', () => {
  for (const [branch, keys] of [
    ['main', []],
    ['abc-48-new-checkout', ['ABC-48']],
    ['feature/ABC-48', ['ABC-48']],
    ['abc-51-55', ['ABC-51']],
    ['fix/utf-8-names-abc-9', ['ABC-9']],
    ['demo-7-something', []],
    ['', []],
  ] as const) {
    expect(branchKeys(branch, ['ABC']), branch).toEqual([...keys])
  }
})

test('a long prompt keeps its bare keys until the known projects sort them', () => {
  const noise = Array.from({ length: 60 }, (_, i) => `SHA-${i}`).join(' ')
  const found = promptKeys(`${noise} then ABC-12`)
  expect(found.bareKeys).toContain('ABC-12')
  const facts = { ...NOTHING, bareKeys: found.bareKeys }
  expect(tickets(facts)).toEqual({ keys: ['ABC-12'], from: 'prompt' })
})

const NOTHING: TicketFacts = {
  urlKeys: [],
  bareKeys: [],
  writeKeys: [],
  readKeys: [],
  carried: [],
  branch: 'main',
  projects: ['ABC'],
  named: [],
}

test('a project the mod has only seen counts as Jira writes it; one the environment names, in any case', () => {
  const seen = { ...NOTHING, projects: ['ABC', 'NODE'], named: ['ABC'] }
  for (const [bareKeys, keys] of [
    [['node-20', 'Node-18'], []],
    [['NODE-20'], ['NODE-20']],
    [['abc-12', 'Abc-13', 'ABC-12'], ['ABC-12', 'ABC-13']],
    [['utf-8', 'UTF-8'], []],
  ] as const) {
    expect(tickets({ ...seen, bareKeys }).keys, bareKeys.join(' ')).toEqual([...keys])
  }
})

test('of the places a ticket is told from, the surest one that names any decides', () => {
  const everything: TicketFacts = {
    urlKeys: ['DEMO-7'],
    bareKeys: ['ABC-1', 'UTF-8'],
    writeKeys: ['ABC-2'],
    readKeys: ['ABC-3'],
    carried: ['ABC-4'],
    branch: 'abc-5-branch',
    projects: ['ABC'],
    named: [],
  }
  for (const [name, facts, keys, from] of [
    ['everything', everything, ['DEMO-7', 'ABC-1'], 'prompt'],
    ['a bare key of an unknown project is no ticket', { ...everything, urlKeys: [], bareKeys: ['UTF-8'] }, ['ABC-2'], 'write'],
    ['no prompt key', { ...everything, urlKeys: [], bareKeys: [] }, ['ABC-2'], 'write'],
    ['no write', { ...everything, urlKeys: [], bareKeys: [], writeKeys: [] }, ['ABC-3'], 'read'],
    [
      'three issues read',
      { ...NOTHING, readKeys: ['ABC-1', 'ABC-2', 'ABC-1', 'ABC-3'] },
      ['ABC-1', 'ABC-2', 'ABC-3'],
      'read',
    ],
    [
      'four issues read say nothing',
      { ...everything, urlKeys: [], bareKeys: [], writeKeys: [], readKeys: ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-6'] },
      ['ABC-4'],
      'carried',
    ],
    ['only the branch', { ...NOTHING, branch: 'abc-5-branch' }, ['ABC-5'], 'branch'],
    ['a branch of an unknown project', { ...NOTHING, branch: 'demo-5-branch' }, [], ''],
    ['nothing', NOTHING, [], ''],
  ] as const) {
    expect(tickets(facts), name).toEqual({ keys: [...keys], from })
  }
})
