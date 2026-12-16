import type { Counts } from '../types'

// How usage-meter writes its figures, in the transcript rows and in the statistics files
// alike. Pure: no `$` here.

export function total(c: Counts): number {
  return c.input + c.output + c.cacheRead + c.cacheWrite
}

// 842, 3.1k, 38.2k, 121k, 1.19M
export function tokens(n: number): string {
  const whole = Math.round(n)
  if (whole < 1000) return String(whole)
  if (whole < 99_950) return `${(whole / 1000).toFixed(1)}k`
  if (whole < 999_500) return `${Math.round(whole / 1000)}k`

  return `${(whole / 1_000_000).toFixed(2)}M`
}

// 42s, 4m 12s, 1h 03m
export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`

  return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`
}

// in 3.1k · out 12.4k · cache read 1.19M · cache write 38.2k
export function breakdown(c: Counts): string {
  return `in ${tokens(c.input)} · out ${tokens(c.output)} · cache read ${tokens(c.cacheRead)} · cache write ${tokens(c.cacheWrite)}`
}

// 1.24M (in 3.1k · out 12.4k · cache read 1.19M · cache write 38.2k)
export function counted(c: Counts): string {
  return `${tokens(total(c))} (${breakdown(c)})`
}

// ≈$2.31, and <$0.01 for an amount that would round to nothing. An estimate, always.
export function money(usd: number): string {
  return usd > 0 && usd < 0.005 ? '<$0.01' : `≈$${usd.toFixed(2)}`
}

// 3, 0.5, 1.33: a count that a split between tickets can leave in parts.
export function count(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)))
}
