/**
 * v1.9.0 — calendar background jobs (server-side, non-blocking).
 *
 * 1) BOOTSTRAP ensure: on server start, if the CURRENT Jalali year has no
 *    provider holiday rows and no sync attempt in the last 6 hours, one
 *    best-effort sync runs (trigger=BOOTSTRAP). A fresh install therefore
 *    gets its calendar automatically (internet is required at install time
 *    anyway); a failed attempt is logged and NEVER retried more often than
 *    every 6 hours — the app keeps working offline regardless.
 *
 * 2) PERIODIC refresh: an hourly tick checks (a) the `calendar_auto_refresh`
 *    setting (default on) and (b) the last SUCCESSFUL sync age; when older
 *    than 7 days it refreshes current + next year (trigger=SCHEDULED).
 *    Manual rows are always protected (see sync.ts) — a refresh can never
 *    delete admin-entered company holidays or manual corrections.
 *
 * Env switches (tests/CI): CALENDAR_SYNC_DISABLED=1 turns everything off.
 */

import { db } from '../db'
import { syncCalendar, currentJalaliYear } from './sync'

const TICK_MS = 60 * 60 * 1000 // hourly tick
const REFRESH_EVERY_MS = 7 * 24 * 60 * 60 * 1000 // weekly refresh
const BOOTSTRAP_RETRY_MS = 6 * 60 * 60 * 1000 // bootstrap backoff

interface CalendarSchedulerGlobal {
  __hozorplus_calendar_scheduler_started?: boolean
  __hozorplus_calendar_tick?: ReturnType<typeof setInterval>
}

const g = globalThis as CalendarSchedulerGlobal

async function readSetting(id: string): Promise<string | null> {
  const row = await db.setting.findUnique({ where: { id } })
  return row?.value ?? null
}

/** ms since the newest finished sync row for the given years (null = none). */
async function msSinceLastFinishedSync(jYears: number[]): Promise<number | null> {
  const last = await db.calendarSyncLog.findFirst({
    where: { jYear: { in: jYears }, finishedAt: { not: null } },
    orderBy: { finishedAt: 'desc' },
    select: { finishedAt: true },
  })
  if (!last?.finishedAt) return null
  return Date.now() - last.finishedAt.getTime()
}

/** true when the current year has at least one PROVIDER holiday row. */
async function hasProviderHolidaysForCurrentYear(): Promise<boolean> {
  const jy = currentJalaliYear()
  const n = await db.holiday.count({ where: { jYear: jy, origin: 'PROVIDER' } })
  return n > 0
}

async function tick(): Promise<void> {
  try {
    const auto = await readSetting('calendar_auto_refresh')
    if (auto === 'false') return // admin turned periodic refresh off
    const years = [currentJalaliYear(), currentJalaliYear() + 1]
    const age = await msSinceLastFinishedSync(years)
    if (age !== null && age < REFRESH_EVERY_MS) return
    const results = await syncCalendar({ years, trigger: 'SCHEDULED' })
    const failed = results.filter((r) => r.holidays.status === 'FAILED')
    if (failed.length) {
      console.error(
        `[calendar] به‌روزرسانی دوره‌ای ناموفق برای سال‌های ${failed.map((r) => r.jYear).join(', ')} — داده‌های موجود دست نخورده ماندند`,
      )
    }
  } catch (err) {
    console.error('[calendar] periodic tick failed:', (err as Error)?.message)
  }
}

export function startCalendarScheduler(): void {
  if (process.env.CALENDAR_SYNC_DISABLED === '1') return
  if (g.__hozorplus_calendar_scheduler_started) return
  g.__hozorplus_calendar_scheduler_started = true

  // bootstrap ensure — deferred so server start is never blocked
  setTimeout(() => {
    void (async () => {
      try {
        if (await hasProviderHolidaysForCurrentYear()) return
        const jy = currentJalaliYear()
        const lastAttemptAge = await msSinceLastFinishedSync([jy])
        if (lastAttemptAge !== null && lastAttemptAge < BOOTSTRAP_RETRY_MS) return
        const results = await syncCalendar({ years: [jy, jy + 1], trigger: 'BOOTSTRAP' })
        const ok = results.filter((r) => r.holidays.status === 'SUCCESS').length
        console.log(`[calendar] bootstrap sync: ${ok}/${results.length} سال با موفقیت همگام شد`)
      } catch (err) {
        console.error('[calendar] bootstrap sync failed (app keeps working):', (err as Error)?.message)
      }
    })()
  }, 30_000).unref?.()

  // hourly periodic tick
  g.__hozorplus_calendar_tick = setInterval(() => void tick(), TICK_MS)
  g.__hozorplus_calendar_tick.unref?.()
}

export function isCalendarSchedulerRunning(): boolean {
  return g.__hozorplus_calendar_scheduler_started === true
}
