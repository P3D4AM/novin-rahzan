/**
 * v1.9.0 — calendar sync engine (server-side).
 * ============================================
 * Fetches current + next Jalali year from the configured provider and stores
 * them in the LOCAL database, so display and attendance math work offline
 * afterwards. Design rules (task spec):
 *
 *   * IDEMPOTENT — provider rows upsert by their natural keys; re-running a
 *     sync never duplicates rows.
 *   * MANUAL DATA IS SACRED — a Holiday row with origin=MANUAL (admin-entered,
 *     or a provider row the admin edited) is NEVER overwritten or deleted by
 *     a sync; the sync counts it as `skippedManual` and says so in its log.
 *   * OFFLINE RESILIENCE — a failed fetch writes a FAILED CalendarSyncLog row
 *     and leaves every existing row in place; the app keeps working.
 *   * CHANGE DETECTION — each successful year fetch is hashed (contentHash)
 *     and compared with the previous SUCCESS hash; `changed` flags it and the
 *     settings view surfaces it.
 *   * YEAR VALIDATION — the provider's echoed year must match the request
 *     (Persian-Calendar.com silently serves the CURRENT year for unknown
 *     years — guarded in the provider).
 *   * ENGINE EFFECTS ARE EXACT — only dates whose holiday-ness CHANGED
 *     (added/removed) are recalculated; occasion changes NEVER trigger a
 *     recalc (the engine does not read occasions — regression-tested).
 */

import { createHash } from 'crypto'
import { db } from '../db'
import { addDaysMarker, jalaliOfMarker, tehranTodayMarker, tryJalaliToMarker, markerKey } from '../time'
import { recalcRange } from '../attendance'
import { getProvider, registerProvider, type ProviderEvent } from './types'
import { persianCalendarProvider } from './persian-calendar'

registerProvider(persianCalendarProvider)

export const DEFAULT_CALENDAR_PROVIDER_ID = 'persian-calendar-com'

/** Resolve the configured provider (settings row `calendar_provider`). */
export async function resolveProvider() {
  const row = await db.setting.findUnique({ where: { id: 'calendar_provider' } })
  const id = row?.value?.trim() || DEFAULT_CALENDAR_PROVIDER_ID
  const provider = getProvider(id)
  if (!provider) {
    return { id, provider: null as null, fallback: getProvider(DEFAULT_CALENDAR_PROVIDER_ID) }
  }
  return { id, provider, fallback: null }
}

/** Current Jalali year (Tehran day). */
export function currentJalaliYear(): number {
  return jalaliOfMarker(tehranTodayMarker()).jy
}

/** The sync target years: current + next Jalali year (task rule). */
export function defaultSyncYears(): number[] {
  const jy = currentJalaliYear()
  return [jy, jy + 1]
}

/** [start..end] day markers of a Jalali year (its own months, incl. leap Esfand). */
export function jalaliYearRange(jy: number): { start: Date; end: Date } {
  const start = tryJalaliToMarker(jy, 1, 1)
  const end = tryJalaliToMarker(jy + 1, 1, 1)
  if (!start || !end) throw new Error(`سال تقویمی نامعتبر: ${jy}`)
  return { start, end: addDaysMarker(end, -1) }
}

// ---------------------------------------------------------------------------
// in-process sync mutex — two concurrent syncs must not interleave writes.
// ---------------------------------------------------------------------------

let syncInFlight: Promise<YearSyncResult[]> | null = null

// ---------------------------------------------------------------------------
// holiday upsert with manual-row protection
// ---------------------------------------------------------------------------

interface HolidayDiff {
  added: number
  updated: number
  removed: number
  unchanged: number
  skippedManual: number
  /** dates whose holiday-ness CHANGED (engine recalc needed) */
  changedDates: Date[]
}

/**
 * Merge holiday-grade events into Holiday. Events of the same date merge into
 * ONE row (the table's unique(date) is the engine contract — all events of a
 * day share its off-ness; titles are joined for display).
 */
async function upsertHolidays(
  providerId: string,
  jYear: number,
  events: ProviderEvent[],
  yearStart: Date,
  yearEnd: Date,
): Promise<HolidayDiff> {
  const byDate = new Map<string, ProviderEvent[]>()
  for (const ev of events) {
    const k = markerKey(ev.date)
    const list = byDate.get(k) ?? []
    list.push(ev)
    byDate.set(k, list)
  }

  const existing = await db.holiday.findMany({
    where: { date: { gte: yearStart, lte: yearEnd } },
  })
  const existingByKey = new Map(existing.map((h) => [markerKey(h.date), h]))
  const payloadKeys = new Set(byDate.keys())

  const diff: HolidayDiff = { added: 0, updated: 0, removed: 0, unchanged: 0, skippedManual: 0, changedDates: [] }
  const now = new Date()

  await db.$transaction(async (tx) => {
    for (const [k, dayEvents] of byDate) {
      const date = dayEvents[0].date
      const titles = [...new Set(dayEvents.map((e) => e.title))]
      const categories = [...new Set(dayEvents.map((e) => e.category))]
      const row = existingByKey.get(k)
      const data = {
        title: titles.join('، '),
        type: 'OFFICIAL',
        category: categories.length === 1 ? categories[0] : null,
        origin: 'PROVIDER' as const,
        source: providerId,
        sourceKey: dayEvents
          .map((e) => e.sourceKey)
          .sort()
          .join('|'),
        estimate: dayEvents.some((e) => e.estimate),
        fetchedAt: now,
        jYear,
      }
      if (!row) {
        await tx.holiday.create({ data: { ...data, date } })
        diff.added++
        diff.changedDates.push(date)
        continue
      }
      if (row.origin === 'MANUAL') {
        // SACRED: admin data (or an admin-edited provider row) — never touched.
        diff.skippedManual++
        continue
      }
      const changed =
        row.title !== data.title ||
        row.type !== data.type ||
        (row.category ?? null) !== (data.category ?? null) ||
        row.source !== providerId ||
        row.sourceKey !== data.sourceKey ||
        row.estimate !== data.estimate
      if (changed) {
        await tx.holiday.update({ where: { id: row.id }, data })
        diff.updated++
        // title/category changes do not alter engine semantics — only removals/additions do
      } else {
        await tx.holiday.update({ where: { id: row.id }, data: { fetchedAt: now, jYear } })
        diff.unchanged++
      }
    }

    // provider rows of this year that the payload no longer contains → remove
    for (const row of existing) {
      if (row.origin !== 'PROVIDER' || row.source !== providerId) continue
      if (payloadKeys.has(markerKey(row.date))) continue
      await tx.holiday.delete({ where: { id: row.id } })
      diff.removed++
      diff.changedDates.push(row.date)
    }
  })

  return diff
}

// ---------------------------------------------------------------------------
// occasion upsert (idempotent by the natural key)
// ---------------------------------------------------------------------------

interface OccasionDiff {
  added: number
  updated: number
  removed: number
  unchanged: number
}

async function upsertOccasions(
  providerId: string,
  jYear: number,
  events: ProviderEvent[],
  yearStart: Date,
  yearEnd: Date,
): Promise<OccasionDiff> {
  const now = new Date()
  const diff: OccasionDiff = { added: 0, updated: 0, removed: 0, unchanged: 0 }

  const existing = await db.calendarOccasion.findMany({
    where: { date: { gte: yearStart, lte: yearEnd }, origin: 'PROVIDER', source: providerId },
  })
  const existingByKey = new Map(
    existing.map((o) => [`${markerKey(o.date)}|${o.sourceKey}`, o]),
  )
  const payloadKeys = new Set<string>()

  await db.$transaction(async (tx) => {
    for (const ev of events) {
      const k = `${markerKey(ev.date)}|${ev.sourceKey}`
      payloadKeys.add(k)
      const row = existingByKey.get(k)
      if (!row) {
        await tx.calendarOccasion.create({
          data: {
            date: ev.date,
            jYear,
            title: ev.title,
            category: ev.category,
            origin: 'PROVIDER',
            source: providerId,
            sourceKey: ev.sourceKey,
            estimate: ev.estimate,
            fetchedAt: now,
          },
        })
        diff.added++
        continue
      }
      if (row.title !== ev.title || row.category !== ev.category || row.estimate !== ev.estimate) {
        await tx.calendarOccasion.update({
          where: { id: row.id },
          data: { title: ev.title, category: ev.category, estimate: ev.estimate, fetchedAt: now, jYear },
        })
        diff.updated++
      } else {
        await tx.calendarOccasion.update({ where: { id: row.id }, data: { fetchedAt: now } })
        diff.unchanged++
      }
    }
    for (const row of existing) {
      if (payloadKeys.has(`${markerKey(row.date)}|${row.sourceKey}`)) continue
      await tx.calendarOccasion.delete({ where: { id: row.id } })
      diff.removed++
    }
  })

  return diff
}

// ---------------------------------------------------------------------------
// content hash — change detection between syncs
// ---------------------------------------------------------------------------

function hashEvents(events: ProviderEvent[]): string {
  const normalized = events
    .map((e) => `${markerKey(e.date)}|${e.sourceKey}|${e.title}|${e.category}|${e.isHoliday ? 1 : 0}|${e.estimate ? 1 : 0}`)
    .sort()
    .join('\n')
  return createHash('sha256').update(normalized, 'utf-8').digest('hex')
}

async function previousSuccessHash(source: string, kind: string, jYear: number): Promise<string | null> {
  const prev = await db.calendarSyncLog.findFirst({
    where: { source, kind, jYear, status: { in: ['SUCCESS', 'PARTIAL'] }, contentHash: { not: null } },
    orderBy: { startedAt: 'desc' },
    select: { contentHash: true },
  })
  return prev?.contentHash ?? null
}

// ---------------------------------------------------------------------------
// per-year sync
// ---------------------------------------------------------------------------

export interface YearSyncResult {
  jYear: number
  holidays: {
    status: 'SUCCESS' | 'FAILED'
    added: number
    updated: number
    removed: number
    unchanged: number
    skippedManual: number
    changed: boolean
    error?: string
    anomalies: string[]
  }
  occasions: {
    status: 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'UNAVAILABLE'
    added: number
    updated: number
    removed: number
    unchanged: number
    changed: boolean
    failedMonths: number
    error?: string
    anomalies: string[]
  }
}

/** Recalculate attendance ONLY for dates whose holiday-ness changed. */
async function recalcChangedDates(dates: Date[]): Promise<void> {
  if (!dates.length) return
  const persons = await db.personnel.findMany({ where: { status: 'ACTIVE' }, select: { id: true } })
  if (!persons.length) return
  for (const d of dates) {
    try {
      await recalcRange(persons.map((p) => p.id), d, d)
    } catch (err) {
      // non-fatal by design: the next punch/recalc pass heals the day; the
      // sync log already carries the fetch-level truth.
      console.error(`[calendar] recalc of ${markerKey(d)} failed:`, (err as Error)?.message)
    }
  }
}

async function syncOneYear(
  providerId: string,
  provider: NonNullable<Awaited<ReturnType<typeof resolveProvider>>['provider']>,
  jYear: number,
  trigger: string,
  triggeredBy?: string,
): Promise<YearSyncResult> {
  const { start, end } = jalaliYearRange(jYear)
  const result: YearSyncResult = {
    jYear,
    holidays: { status: 'FAILED', added: 0, updated: 0, removed: 0, unchanged: 0, skippedManual: 0, changed: false, anomalies: [] },
    occasions: { status: 'UNAVAILABLE', added: 0, updated: 0, removed: 0, unchanged: 0, changed: false, failedMonths: 0, anomalies: [] },
  }

  // ---- holidays ----
  const hLog = await db.calendarSyncLog.create({
    data: { source: providerId, kind: 'HOLIDAYS', jYear, trigger, triggeredBy },
  })
  try {
    const payload = await provider.fetchYear(jYear)
    const hash = hashEvents(payload.events)
    const prevHash = await previousSuccessHash(providerId, 'HOLIDAYS', jYear)
    const diff = await upsertHolidays(providerId, jYear, payload.events, start, end)
    const changed = prevHash !== null && prevHash !== hash
    const { changedDates: _engineOnly, ...diffPublic } = diff
    void _engineOnly // engine-only field — NOT leaked into the API result
    result.holidays = {
      status: 'SUCCESS',
      ...diffPublic,
      changed,
      anomalies: payload.anomalies,
    }
    await db.calendarSyncLog.update({
      where: { id: hLog.id },
      data: {
        finishedAt: new Date(),
        status: 'SUCCESS',
        contentHash: hash,
        changed,
        added: diff.added,
        updated: diff.updated,
        removed: diff.removed,
        skippedManual: diff.skippedManual,
        errorCount: payload.anomalies.length,
      },
    })
    // engine effects: recalc ONLY days whose holiday-ness actually changed
    await recalcChangedDates(diff.changedDates)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    result.holidays.error = message
    await db.calendarSyncLog.update({
      where: { id: hLog.id },
      data: { finishedAt: new Date(), status: 'FAILED', error: message, errorCount: 1 },
    })
    return result // holidays are the core — occasions make no sense without them
  }

  // ---- occasions (per month; failures degrade gracefully) ----
  if (!provider.fetchMonthOccasions) {
    await db.calendarSyncLog.update({
      where: { id: hLog.id },
      data: { error: 'منبع دادهٔ مناسبت‌ها ندارد' },
    })
    result.occasions.status = 'UNAVAILABLE'
    return result
  }
  const oLog = await db.calendarSyncLog.create({
    data: { source: providerId, kind: 'OCCASIONS', jYear, trigger, triggeredBy },
  })
  const allEvents: ProviderEvent[] = []
  const anomalies: string[] = []
  let failedMonths = 0
  let lastError = ''
  let occasionsUnavailable = false // the provider answered "no occasion data"
  for (let m = 1; m <= 12; m++) {
    try {
      const payload = await provider.fetchMonthOccasions(jYear, m)
      if (!payload) {
        occasionsUnavailable = true
        break
      }
      allEvents.push(...payload.events)
      anomalies.push(...payload.anomalies)
    } catch (err) {
      failedMonths++
      lastError = err instanceof Error ? err.message : String(err)
    }
  }

  if (occasionsUnavailable) {
    result.occasions.status = 'UNAVAILABLE'
    await db.calendarSyncLog.update({
      where: { id: oLog.id },
      data: { finishedAt: new Date(), status: 'FAILED', error: 'منبع دادهٔ مناسبت‌ها ندارد' },
    })
    return result
  }

  if (failedMonths === 12) {
    result.occasions.status = 'FAILED'
    result.occasions.error = lastError
    await db.calendarSyncLog.update({
      where: { id: oLog.id },
      data: { finishedAt: new Date(), status: 'FAILED', error: lastError, errorCount: 12 },
    })
    return result
  }

  const hash = hashEvents(allEvents)
  const prevHash = await previousSuccessHash(providerId, 'OCCASIONS', jYear)
  const diff = await upsertOccasions(providerId, jYear, allEvents, start, end)
  const changed = prevHash !== null && prevHash !== hash
  const status = failedMonths > 0 ? 'PARTIAL' : 'SUCCESS'
  result.occasions = {
    status,
    ...diff,
    changed,
    failedMonths,
    ...(failedMonths > 0 ? { error: `${failedMonths} ماه ناموفق — آخرین خطا: ${lastError}` } : {}),
    anomalies,
  }
  await db.calendarSyncLog.update({
    where: { id: oLog.id },
    data: {
      finishedAt: new Date(),
      status,
      contentHash: hash,
      changed,
      added: diff.added,
      updated: diff.updated,
      removed: diff.removed,
      errorCount: failedMonths,
      ...(failedMonths > 0 ? { error: `${failedMonths} ماه ناموفق — آخرین خطا: ${lastError}` } : {}),
    },
  })

  return result
}

// ---------------------------------------------------------------------------
// public entry points
// ---------------------------------------------------------------------------

export interface SyncOptions {
  years?: number[]
  trigger?: 'MANUAL' | 'SCHEDULED' | 'BOOTSTRAP'
  triggeredBy?: string
}

/**
 * Sync the given Jalali years (default: current + next). Concurrent calls are
 * serialized — a second call while one runs returns the same in-flight result
 * (no interleaved writes, no duplicate log spam).
 */
export function syncCalendar(opts: SyncOptions = {}): Promise<YearSyncResult[]> {
  const years = (opts.years && opts.years.length ? opts.years : defaultSyncYears())
    .filter((y) => Number.isInteger(y) && y >= 1300 && y <= 1500)
    .slice(0, 5)
  const trigger = opts.trigger ?? 'MANUAL'
  if (syncInFlight) return syncInFlight
  syncInFlight = (async () => {
    try {
      const { id, provider, fallback } = await resolveProvider()
      const active = provider ?? fallback
      if (!active) throw new Error(`منبع تقویم «${id}» پیکربندی شده اما در دسترس نیست`)
      const results: YearSyncResult[] = []
      for (const y of years) {
        results.push(await syncOneYear(id, active, y, trigger, opts.triggeredBy))
      }
      return results
    } finally {
      syncInFlight = null
    }
  })()
  return syncInFlight
}

export function isCalendarSyncRunning(): boolean {
  return syncInFlight !== null
}

export { recalcChangedDates }
