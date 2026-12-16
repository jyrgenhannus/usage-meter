import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { HOME, START, done, host, typed, usage } from './kit'

// A credential pasted into a prompt never reaches the statistics, the session's state or
// the transcript: only what Claude Code's mask (`$.session.redact`) returns is kept.
//
// Every credential here is fake, and none is written out whole in this file: each is put
// together from its pieces when the test runs, so that a secret scanner reading the
// repository finds nothing shaped like a real key. The bodies are filler (`FAKE`, `0`).

const fake = (...pieces: string[]) => pieces.join('')

const CREDENTIALS: readonly (readonly [string, string])[] = [
  ['an AWS access key id', fake('AK', 'IA', 'FAKE'.repeat(4))],
  ['a GitHub classic token', fake('gh', 'p_', '0'.repeat(36))],
  ['a GitHub fine-grained token', fake('github', '_pat_', '0'.repeat(22), '_', 'FAKE'.repeat(15))],
  ['an Anthropic API key', fake('sk', '-ant-', 'api03-', 'FAKE'.repeat(20))],
  ['a Slack bot token', fake('xo', 'xb-', '0'.repeat(12), '-', 'FAKE'.repeat(6))],
  ['a password in a URL', fake('https://dev:', 'not-a-real-', 'password', '@example.com/repo')],
]

// What the engine's mask stands for here: each fake format above becomes [REDACTED].
const FORMATS: readonly RegExp[] = [
  new RegExp(fake('AK', 'IA', '[A-Z0-9]{16}'), 'g'),
  new RegExp(fake('gh', 'p_', '[A-Za-z0-9]{36}'), 'g'),
  new RegExp(fake('github', '_pat_', '[A-Za-z0-9_]{60,}'), 'g'),
  new RegExp(fake('sk', '-ant-', '[A-Za-z0-9_-]+'), 'g'),
  new RegExp(fake('xo', 'xb-', '[A-Za-z0-9-]+'), 'g'),
  /(https?:\/\/[^\s:/@]+:)[^\s@]+@/g,
]

// The kit's mask, taught the fake formats as well.
function masking(world: { mask: (text: string) => string }): void {
  const before = world.mask
  world.mask = text =>
    FORMATS.reduce(
      (masked, format) =>
        masked.replace(format, (_match: string, scheme?: unknown) =>
          typeof scheme === 'string' ? `${scheme}[REDACTED]@` : '[REDACTED]',
        ),
      before(text),
    )
}

function stateWrites(on: On): string[] {
  const written: string[] = []
  on('state.set', (_, e, next) => {
    written.push(JSON.stringify(e.value))

    return next(e)
  })

  return written
}

async function asked($: Engine, clock: { advance: (ms: number) => Promise<unknown> }, text: string, turnId: string) {
  await $.prompt.submit(typed(text))
  await $.turn.start({ text, turnId })
  await clock.advance(5_000)
  await $.turn.complete(done(turnId, 5_000, usage(5, 50, 900, 45)))
}

test('the fake credentials are each the length and shape of the real format', () => {
  for (const [, credential] of CREDENTIALS) {
    expect(FORMATS.some(format => new RegExp(format.source).test(credential))).toBe(true)
  }
  expect(new Set(CREDENTIALS.map(([, credential]) => credential)).size).toBe(CREDENTIALS.length)
})

for (const [kind, credential] of CREDENTIALS) {
  test(`${kind} in a prompt is masked in the task row and kept nowhere`, async ($, on) => {
    const written = stateWrites(on)
    const { clock, files, notices, tasks, world } = host(on, { env: { HOME, USAGE_METER_PROMPT_CHARS: '500' } })
    masking(world)
    await $.session.start(START)
    await asked($, clock, `deploy with ${credential} and report back`, 't1')

    expect(world.redacted).toHaveLength(1)
    expect(tasks()).toHaveLength(1)
    expect(tasks()[0]?.prompt).toContain('[REDACTED]')
    expect(tasks()[0]?.prompt).toStartWith('deploy with ')
    expect(tasks()[0]?.prompt).toEndWith(' and report back')
    for (const path of files.paths()) expect(files.read(path) ?? '').not.toContain(credential)
    expect(written.join('\n')).not.toContain(credential)
    expect(notices().join('\n')).not.toContain(credential)
  })
}

test('all the credentials in one long prompt: none is kept, and the words between them are', async ($, on) => {
  const written = stateWrites(on)
  const { clock, files, tasks, world } = host(on, { env: { HOME, USAGE_METER_PROMPT_CHARS: '500' } })
  masking(world)
  await $.session.start(START)
  const text = CREDENTIALS.map(([, credential], i) => `step${i} ${credential}`).join(' ')
  await asked($, clock, text, 't1')

  const kept = tasks()[0]?.prompt ?? ''
  for (const [, credential] of CREDENTIALS) {
    expect(kept).not.toContain(credential)
    for (const path of files.paths()) expect(files.read(path) ?? '').not.toContain(credential)
    expect(written.join('\n')).not.toContain(credential)
  }
  for (let i = 0; i < CREDENTIALS.length; i++) expect(kept).toContain(`step${i}`)
})

test('a Jira-key-shaped piece inside a credential is no ticket; a real key beside it is', async ($, on) => {
  const { clock, tasks, world } = host(on, { env: { HOME, USAGE_METER_JIRA_PROJECTS: 'ABC' } })
  masking(world)
  await $.session.start(START)
  const credential = fake('sk', '-ant-', 'api03-', 'ABC-12', '-', 'FAKE'.repeat(10))
  await asked($, clock, `fix ABC-7 using ${credential}`, 't1')

  expect(tasks()[0]?.jira).toEqual(['ABC-7'])
  expect(tasks()[0]?.prompt).not.toContain('ABC-12')
})

test('with no excerpt kept, a credential is not asked to be masked or kept', async ($, on) => {
  const written = stateWrites(on)
  const { clock, files, world, tasks } = host(on, { env: { HOME, USAGE_METER_PROMPT_CHARS: '0' } })
  masking(world)
  await $.session.start(START)
  const [, credential] = CREDENTIALS[0] ?? ['', '']
  await asked($, clock, `use ${credential} please`, 't1')

  expect(world.redacted).toEqual([])
  expect(tasks()[0]?.prompt).toBe('')
  for (const path of files.paths()) expect(files.read(path) ?? '').not.toContain(credential)
  expect(written.join('\n')).not.toContain(credential)
})

test('when the mask is refused, nothing of a prompt holding a credential is kept', async ($, on) => {
  const written = stateWrites(on)
  const { clock, files, world, tasks } = host(on, { env: { HOME, USAGE_METER_PROMPT_CHARS: '500' } })
  masking(world)
  world.refused.add('session.redact')
  await $.session.start(START)
  const [, credential] = CREDENTIALS[1] ?? ['', '']
  await asked($, clock, `push with ${credential}`, 't1')

  expect(tasks()).toHaveLength(1)
  expect(tasks()[0]?.prompt).toBe('')
  for (const path of files.paths()) expect(files.read(path) ?? '').not.toContain(credential)
  expect(written.join('\n')).not.toContain(credential)
})
