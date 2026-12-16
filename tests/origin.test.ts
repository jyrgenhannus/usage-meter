import { expect, test } from 'claude-code/testing'

import { jobOf, originOf } from '../hooks/origin'

// How a task came about, as the statistics name it: one row a case.

test('the scheduled job a session runs for', () => {
  for (const [name, marker, xpc, isInteractive, surfaces, kind, job] of [
    ['a launchd job', undefined, 'com.example.nightly', false, [], 'sdk', 'com.example.nightly'],
    ['a launchd job whose prompt was not heard', undefined, 'com.example.nightly', false, [], '', 'com.example.nightly'],
    ['a terminal\'s shell', undefined, '0', false, [], 'sdk', ''],
    ['an app\'s child', undefined, 'application.com.example.editor.123.456', false, [], 'sdk', ''],
    ['nothing set', undefined, undefined, false, [], 'sdk', ''],
    ['empty', '', '', false, [], 'sdk', ''],
    ['a person at the prompt', undefined, 'com.example.nightly', true, ['terminal'], 'composer', ''],
    ['an app attached', undefined, 'com.example.nightly', false, ['desktop'], 'sdk', ''],
    // a person's message reaches a job's session from elsewhere: the task is theirs
    ['a message over remote control', undefined, 'com.example.nightly', false, [], 'bridge', ''],
    ['a message from a channel', undefined, 'com.example.nightly', false, [], 'channel', ''],
    ['the job names itself', 'weekly-report', undefined, false, [], 'sdk', 'weekly-report'],
    ['the name wins over launchd\'s label', ' weekly\n report ', 'com.example.nightly', false, [], 'sdk', 'weekly report'],
    ['the name is taken at its word', 'weekly-report', '0', true, ['terminal'], 'composer', 'weekly-report'],
  ] as const) {
    expect(jobOf({ marker, xpc, isInteractive, surfaces, kind }), name).toBe(job)
  }
})

test('the origin of a task', () => {
  const at = { from: '', isInteractive: true, surfaces: ['terminal'], job: '' } as const
  const alone = { from: '', isInteractive: false, surfaces: [], job: '' } as const
  for (const [facts, label, isScheduled] of [
    [{ ...at, kind: 'composer' }, 'interactive', false],
    [{ ...at, kind: 'bridge' }, 'remote control', false],
    [{ ...at, kind: 'slack-ping' }, 'slack', false],
    [{ ...at, kind: 'channel', from: 'team-chat' }, 'channel · team-chat', false],
    [{ ...at, kind: 'channel' }, 'channel', false],
    [{ ...at, kind: 'peer' }, 'another session', false],
    [{ ...at, kind: 'coordinator' }, 'another session', false],
    [{ ...at, kind: 'projects-relay' }, 'another session', false],
    [{ ...at, kind: 'plugin', from: 'reminders' }, 'plugin · reminders', false],
    [{ ...at, kind: 'scheduled-trigger' }, 'scheduled · in session', true],
    [{ ...alone, kind: 'sdk' }, 'headless', false],
    [{ ...alone, kind: 'sdk', job: 'com.example.nightly' }, 'scheduled · com.example.nightly', true],
    [{ ...alone, kind: 'composer', job: 'weekly-report' }, 'scheduled · weekly-report', true],
    [{ ...alone, kind: 'sdk', surfaces: ['desktop'] }, 'desktop app', false],
    [{ ...alone, kind: 'sdk', surfaces: ['vscode'] }, 'vs code', false],
    [{ ...alone, kind: 'sdk', surfaces: ['mobile'] }, 'mobile app', false],
    [{ ...alone, kind: 'sdk', surfaces: ['terminal', 'mobile'] }, 'mobile app', false],
    // a prompt the mod did not hear, or a kind it does not know
    [{ ...at, kind: '' }, 'interactive', false],
    [{ ...alone, kind: '' }, 'headless', false],
    [{ ...alone, kind: 'something-new', surfaces: ['desktop'] }, 'desktop app', false],
  ] as const) {
    expect(originOf(facts), `${facts.kind} ${facts.surfaces.join('+')}`).toEqual({ label, isScheduled })
  }
})
