/**
 * v1.9.0 — calendar READ helpers (server-side).
 * The merged per-day view the UI consumes: official holidays, company
 * holidays, occasions and the Friday flag — all from the LOCAL database, no
 * network involved.
 */

import { db } from '../db'
import { addDaysMarker, faWeekdayOfMarker, markerKey, type DayMarker } from '../time'

export interface CalendarDayInfo {
  date: string // YYYY-MM-DD (day-marker key)
  isFriday: boolean
  /** official OR company holiday owning the date (one row per date by design) */
  holiday?: {
    id: string
    title: string
    type: 'OFFICIAL' | 'COMPANY'
    category: string | null
    origin: string
    source: string | null
    estimate: boolean
  }
  /** ALL occasions of the date (multiple are normal) */
  occasions: Array<{
    id: string
    title: string
    category: string
    origin: string
  }>
}

/** Merged calendar view of [from..to] (inclusive day markers). */
export async function calendarRange(from: DayMarker, to: DayMarker): Promise<CalendarDayInfo[]> {
  const [holidays, occasions] = await Promise.all([
    db.holiday.findMany({ where: { date: { gte: from, lte: to } }, orderBy: { date: 'asc' } }),
    db.calendarOccasion.findMany({ where: { date: { gte: from, lte: to } }, orderBy: { date: 'asc' } }),
  ])
  const holidaysByDate = new Map(holidays.map((h) => [markerKey(h.date), h]))
  const occasionsByDate = new Map<string, typeof occasions>()
  for (const o of occasions) {
    const k = markerKey(o.date)
    const list = occasionsByDate.get(k) ?? []
    list.push(o)
    occasionsByDate.set(k, list)
  }

  const out: CalendarDayInfo[] = []
  for (let d = from; d <= to; d = addDaysMarker(d, 1)) {
    const k = markerKey(d)
    const h = holidaysByDate.get(k)
    out.push({
      date: k,
      isFriday: faWeekdayOfMarker(d) === 6,
      ...(h
        ? {
            holiday: {
              id: h.id,
              title: h.title,
              type: (h.type === 'COMPANY' ? 'COMPANY' : 'OFFICIAL') as 'OFFICIAL' | 'COMPANY',
              category: h.category,
              origin: h.origin,
              source: h.source,
              estimate: h.estimate,
            },
          }
        : {}),
      occasions: (occasionsByDate.get(k) ?? []).map((o) => ({
        id: o.id,
        title: o.title,
        category: o.category,
        origin: o.origin,
      })),
    })
  }
  return out
}

export interface CalendarYearStatus {
  jYear: number
  holidayCount: number
  occasionCount: number
  holidaysSync?: {
    status: string
    finishedAt: Date | null
    changed: boolean | null
    added: number
    updated: number
    removed: number
    skippedManual: number
    error: string | null
  }
  occasionsSync?: {
    status: string
    finishedAt: Date | null
    changed: boolean | null
    error: string | null
  }
}

/** The settings "calendar management" summary. */
export async function calendarStatus(): Promise<{
  provider: { id: string; label: string; homepage: string; configured: boolean }
  autoRefresh: boolean
  years: CalendarYearStatus[]
}> {
  const { id, provider, fallback } = await resolveProviderSafe()
  const active = provider ?? fallback
  const autoRow = await db.setting.findUnique({ where: { id: 'calendar_auto_refresh' } })
  const autoRefresh = autoRow?.value !== 'false' // default ON

  const yearRows = await db.holiday.findMany({ select: { jYear: true } })
  const occasionYears = await db.calendarOccasion.findMany({ select: { jYear: true } })
  const jYears = new Set<number>()
  for (const r of yearRows) if (r.jYear) jYears.add(r.jYear)
  for (const r of occasionYears) jYears.add(r.jYear)
  // v1.10.1 (final-audit §4-item9): a year whose sync was ATTEMPTED but never
  // succeeded (zero data rows — e.g. a fresh install during an outage) still
  // appears in the management list with its FAILED log + error text, so the
  // admin sees WHY a year is empty instead of the year silently missing.
  const logYears = await db.calendarSyncLog.findMany({ select: { jYear: true } })
  for (const r of logYears) if (r.jYear) jYears.add(r.jYear) // the Set dedupes

  const years: CalendarYearStatus[] = []
  for (const jYear of [...jYears].sort((a, b) => a - b)) {
    const [holidayCount, occasionCount, hLog, oLog] = await Promise.all([
      db.holiday.count({ where: { jYear } }),
      db.calendarOccasion.count({ where: { jYear } }),
      db.calendarSyncLog.findFirst({
        where: { kind: 'HOLIDAYS', jYear },
        orderBy: { startedAt: 'desc' },
      }),
      db.calendarSyncLog.findFirst({
        where: { kind: 'OCCASIONS', jYear },
        orderBy: { startedAt: 'desc' },
      }),
    ])
    years.push({
      jYear,
      holidayCount,
      occasionCount,
      ...(hLog
        ? {
            holidaysSync: {
              status: hLog.status,
              finishedAt: hLog.finishedAt,
              changed: hLog.changed,
              added: hLog.added,
              updated: hLog.updated,
              removed: hLog.removed,
              skippedManual: hLog.skippedManual,
              error: hLog.error,
            },
          }
        : {}),
      ...(oLog
        ? {
            occasionsSync: {
              status: oLog.status,
              finishedAt: oLog.finishedAt,
              changed: oLog.changed,
              error: oLog.error,
            },
          }
        : {}),
    })
  }
  return {
    provider: {
      id: active?.id ?? id,
      label: active?.label ?? id,
      homepage: active?.homepage ?? '',
      configured: provider !== null,
    },
    autoRefresh,
    years,
  }
}

async function resolveProviderSafe() {
  try {
    const { resolveProvider } = await import('./sync')
    return await resolveProvider()
  } catch {
    return { id: 'unknown', provider: null, fallback: null }
  }
}
