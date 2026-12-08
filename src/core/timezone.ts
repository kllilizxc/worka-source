/**
 * Wall-clock schedule rules and the IANA time zone math behind them.
 *
 * These functions are pure: they depend only on the injected rule and the
 * platform `Intl` implementation. `CoreStore` and the scheduler share them so
 * a daily rule means the same civil time at validation, persistence, and
 * dispatch.
 */
import type { ScheduleInput } from './types'

export const WEEKDAY_CODES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
const chineseWeekdays = '日一二三四五六'

/** The canonical weekly rule text can be used to edit the projected schedule again. */
export function parseWeeklyTime(text: string): { weekday: number; at: string } | undefined {
  const match = /^(?:([a-z]{3})|每周([日一二三四五六])) (\d{2}:\d{2})$/i.exec(text)
  if (!match) return undefined
  const weekday = match[2] ? chineseWeekdays.indexOf(match[2]) : WEEKDAY_CODES.findIndex(code => code.toLowerCase() === match[1]!.toLowerCase())
  return weekday >= 0 ? { weekday, at: match[3]! } : undefined
}

export function weeklyLabel(weekday: number, at: string): string {
  return `每周${chineseWeekdays[weekday]} ${at}`
}

/** Validate any accepted schedule rule without changing its public shape. */
export function validateScheduleRule(rule: ScheduleInput['when']): asserts rule is NonNullable<ScheduleInput['when']> {
  if (!rule || typeof rule !== 'object') throw new TypeError('A schedule rule is required')
  const candidate = rule as Record<string, unknown>
  const interval = candidate.every === 'interval'
  if (interval) {
    const value = candidate.intervalMs
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new TypeError('An interval schedule requires a positive intervalMs')
    }
    return
  }
  if (candidate.every === 'once') {
    if (typeof candidate.timeZone !== 'string' || !isValidTimeZone(candidate.timeZone)) throw new TypeError(`Unknown IANA time zone: ${String(candidate.timeZone)}`)
    if (parseLocalDateTime(candidate.at, candidate.timeZone) === undefined) throw new TypeError('A one-time schedule requires a valid local date and time (YYYY-MM-DDTHH:mm)')
    return
  }
  if (candidate.every !== 'day' && candidate.every !== 'week') throw new TypeError('Schedule rule must be once, interval, daily or weekly')
  if (candidate.every === 'week' && !(typeof candidate.weekday === 'number' && Number.isInteger(candidate.weekday) && candidate.weekday >= 0 && candidate.weekday <= 6)) {
    throw new TypeError('A weekly schedule requires weekday from 0 (Sunday) to 6 (Saturday)')
  }
  if (typeof candidate.at !== 'string' || !/^\d{2}:\d{2}$/.test(candidate.at)) {
    throw new TypeError('A calendar schedule requires at in HH:mm format')
  }
  const [hours, minutes] = candidate.at.split(':').map(Number)
  if (hours > 23 || minutes > 59) throw new TypeError('A calendar schedule has an invalid local time')
  if (typeof candidate.timeZone !== 'string' || !isValidTimeZone(candidate.timeZone)) {
    throw new TypeError(`Unknown IANA time zone: ${String(candidate.timeZone)}`)
  }
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    calendarFormatter(timeZone)
    return true
  } catch {
    return false
  }
}

/**
 * Calculate the next wall-clock occurrence strictly after `afterMs`.
 * Interval schedules intentionally skip missed occurrences; this is the
 * coalescing rule that prevents a long outage from replaying every tick.
 */
export function nextDueAt(rule: NonNullable<ScheduleInput['when']>, afterMs: number): number {
  validateScheduleRule(rule)
  if (rule.every === 'interval') return afterMs + rule.intervalMs
  if (rule.every === 'once') return parseLocalDateTime(rule.at, rule.timeZone)!
  const now = zonedParts(afterMs, rule.timeZone)
  const date = new Date(Date.UTC(now.year, now.month - 1, now.day))
  if (rule.every === 'week') {
    date.setUTCDate(date.getUTCDate() + (rule.weekday - date.getUTCDay() + 7) % 7)
  }
  const [hour, minute] = rule.at.split(':').map(Number)
  const occurrence = localDateTimeToInstant(date, hour, minute, rule.timeZone)
  if (occurrence > afterMs) return occurrence
  date.setUTCDate(date.getUTCDate() + (rule.every === 'week' ? 7 : 1))
  return localDateTimeToInstant(date, hour, minute, rule.timeZone)
}

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const calendarFormatters = new Map<string, Intl.DateTimeFormat>()
const MAX_CALENDAR_FORMATTERS = 32

function calendarFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = calendarFormatters.get(timeZone)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  // Construct first: invalid zones must not evict a valid formatter.
  if (calendarFormatters.size >= MAX_CALENDAR_FORMATTERS) {
    calendarFormatters.delete(calendarFormatters.keys().next().value!)
  }
  calendarFormatters.set(timeZone, formatter)
  return formatter
}

function zonedParts(valueMs: number, timeZone: string): ZonedParts {
  const parts = calendarFormatter(timeZone).formatToParts(new Date(valueMs))
  const values: Record<string, number> = {}
  for (const part of parts) {
    if (part.type !== 'literal') values[part.type] = Number(part.value)
  }
  // Some ICU versions represent midnight as 24:xx for en-US.  Treat it as
  // 00:xx on the same civil date, which is the date represented by the parts.
  if (values.hour === 24) values.hour = 0
  return values as unknown as ZonedParts
}

/** The owner's calendar day; no time of day enters a daily freshness key. */
export function localDate(valueMs: number, timeZone: string): string {
  const { year, month, day } = zonedParts(valueMs, timeZone)
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Strict local minute precision. Missing civil times resolve to the first valid instant after the gap. */
export function parseLocalDateTime(value: unknown, timeZone: string): number | undefined {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!match) return undefined
  const [year, month, day, hour, minute] = match.slice(1).map(Number)
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return undefined
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined
  return localDateTimeToInstant(date, hour, minute, timeZone)
}

function utcTime(parts: ZonedParts): number {
  const date = new Date(0)
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day)
  date.setUTCHours(parts.hour, parts.minute, parts.second, 0)
  return date.getTime()
}

function localDateTimeToInstant(
  date: Date,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const naive = utcTime({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour, minute, second: 0 })
  let instant = naive
  let before: number | undefined, after: number | undefined
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const represented = utcTime(zonedParts(instant, timeZone))
    if (represented < naive) before = Math.max(before ?? -Infinity, instant)
    if (represented > naive) after = Math.min(after ?? Infinity, instant)
    const offset = represented - instant
    const next = naive - offset
    if (next === instant) return next
    instant = next
  }
  // A forward offset jump makes iteration alternate around a civil-time gap.
  // Locate its boundary, rather than shifting the requested minute past it.
  if (before !== undefined && after !== undefined && before < after) {
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2)
      if (utcTime(zonedParts(middle, timeZone)) < naive) before = middle
      else after = middle
    }
    return after
  }
  return instant
}
