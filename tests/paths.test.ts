import { expect, test } from 'claude-code/testing'

import { homeOf, joined, rootOf, separatorOf, shortened } from '../hooks/paths'

// Where the statistics folder is, on any system.

test('the separator is the system\'s', () => {
  expect(separatorOf('windows')).toBe('\\')
  for (const platform of ['macos', 'linux', 'wsl', 'unknown', undefined]) expect(separatorOf(platform)).toBe('/')
})

test('a path is its parts with the separator between', () => {
  expect(joined('/', '/Users/dev/.claude/statistics', '2026-12', '2026-12-16.md')).toBe(
    '/Users/dev/.claude/statistics/2026-12/2026-12-16.md',
  )
  expect(joined('\\', 'C:\\Users\\dev\\.claude\\statistics', '2026-12', '2026-12-16.md')).toBe(
    'C:\\Users\\dev\\.claude\\statistics\\2026-12\\2026-12-16.md',
  )
  expect(joined('/', '/Users/dev/', 'a')).toBe('/Users/dev/a')
  expect(joined('\\', 'C:\\Users\\dev\\', 'a')).toBe('C:\\Users\\dev\\a')
  expect(joined('\\', 'C:/Users/dev/', 'a')).toBe('C:/Users/dev\\a')
  expect(joined('/', '/', 'a')).toBe('/a')
  expect(joined('\\', 'C:\\', 'a')).toBe('C:\\a')
})

test('home is HOME, and on Windows USERPROFILE', () => {
  expect(homeOf({ home: '/Users/dev', userProfile: 'C:\\Users\\dev' })).toBe('/Users/dev')
  expect(homeOf({ home: undefined, userProfile: 'C:\\Users\\dev' })).toBe('C:\\Users\\dev')
  expect(homeOf({ home: ' ', userProfile: 'C:\\Users\\dev' })).toBe('C:\\Users\\dev')
  expect(homeOf({})).toBeUndefined()
  // a Unix-like shell on Windows can spell HOME its own way
  expect(homeOf({ home: '/c/Users/dev', userProfile: 'C:\\Users\\dev', platform: 'windows' })).toBe('C:\\Users\\dev')
  // or name another folder with it: Claude Code's own folder is under USERPROFILE
  expect(homeOf({ home: 'C:\\msys64\\home\\dev', userProfile: 'C:\\Users\\dev', platform: 'windows' })).toBe('C:\\Users\\dev')
  expect(homeOf({ home: 'D:\\home\\dev', platform: 'windows' })).toBe('D:\\home\\dev')
  expect(homeOf({ home: 'D:\\home\\dev', userProfile: ' ', platform: 'windows' })).toBe('D:\\home\\dev')
  expect(homeOf({ home: '/c/Users/dev', platform: 'windows' })).toBe('/c/Users/dev')
  expect(homeOf({ home: '/c/Users/dev', userProfile: 'C:\\Users\\dev', platform: 'linux' })).toBe('/c/Users/dev')
})

test('the statistics folder', () => {
  for (const [name, facts, root] of [
    ['the default', { home: '/Users/dev', sep: '/' }, '/Users/dev/.claude/statistics'],
    ['on Windows', { home: 'C:\\Users\\dev', sep: '\\' }, 'C:\\Users\\dev\\.claude\\statistics'],
    [
      'Claude Code\'s own folder moved',
      { home: '/Users/dev', configDir: '/Users/dev/.config/claude/', sep: '/' },
      '/Users/dev/.config/claude/statistics',
    ],
    ['a folder named', { home: '/Users/dev', configDir: '/x', dir: '/var/usage/', sep: '/' }, '/var/usage'],
    ['named on Windows', { home: 'C:\\Users\\dev', dir: 'D:\\usage', sep: '\\' }, 'D:\\usage'],
    ['a share', { home: 'C:\\Users\\dev', dir: '\\\\server\\share\\usage', sep: '\\' }, '\\\\server\\share\\usage'],
    ['named from home', { home: '/Users/dev', dir: '~/Documents/usage', sep: '/' }, '/Users/dev/Documents/usage'],
    ['named from home on Windows', { home: 'C:\\Users\\dev', dir: '~\\usage', sep: '\\' }, 'C:\\Users\\dev\\usage'],
    ['home itself', { home: '/Users/dev', dir: '~', sep: '/' }, '/Users/dev'],
    // a relative folder would be read under each session's working directory
    ['a relative folder is passed over', { home: '/Users/dev', dir: 'usage', sep: '/' }, '/Users/dev/.claude/statistics'],
    ['nothing to go by', { sep: '/' }, null],
    ['only a folder named from a home that is not known', { dir: '~/usage', sep: '/' }, null],
  ] as const) {
    expect(rootOf(facts), name).toBe(root)
  }
})

test('a path is shown with ~ for home, whichever way its slashes lean', () => {
  for (const [path, home, shown] of [
    ['/Users/dev/work/app', '/Users/dev', '~/work/app'],
    ['/Users/dev', '/Users/dev', '~'],
    ['/Users/dev', '/Users/dev/', '~'],
    ['/Users/developer/app', '/Users/dev', '/Users/developer/app'],
    ['/srv/app', '/Users/dev', '/srv/app'],
    ['C:\\Users\\dev\\work\\app', 'C:\\Users\\dev', '~\\work\\app'],
    ['c:\\users\\dev\\work', 'C:\\Users\\dev', '~\\work'],
    ['C:/Users/dev/work', 'C:/Users/dev', '~/work'],
    ['C:/Users/dev/work/app', 'C:\\Users\\dev', '~/work/app'],
    ['C:\\Users\\Dev\\work', 'c:/users/dev/', '~\\work'],
    ['C:\\Users\\developer', 'C:\\Users\\dev', 'C:\\Users\\developer'],
    ['/Users/Dev/work', '/Users/dev', '/Users/Dev/work'],
    ['/Users/dev/work', undefined, '/Users/dev/work'],
    ['/Users/dev/work', '', '/Users/dev/work'],
  ] as const) {
    expect(shortened(path, home), path).toBe(shown)
  }
})
