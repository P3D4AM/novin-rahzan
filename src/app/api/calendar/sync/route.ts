import { NextRequest, NextResponse } from 'next/server'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { syncCalendar, isCalendarSyncRunning, defaultSyncYears } from '@/lib/calendar/sync'

/**
 * v1.9.0 — manual calendar refresh (ADMIN). Server-side fetch from the
 * configured provider into the LOCAL database; manual rows are always
 * protected (never overwritten — see sync.ts). Body (optional):
 *   { "years": [1405, 1406] }   — default: current + next Jalali year
 */
export async function POST(req: NextRequest) {
  try {
    const user = (await requirePerm('calendar.manage')).user
    if (isCalendarSyncRunning()) {
      throw new ApiError(409, 'یک همگام‌سازی تقویم همین الان در حال اجراست — چند لحظه بعد دوباره تلاش کنید')
    }
    let years: number[] | undefined
    try {
      const b = (await req.json()) as { years?: unknown }
      if (Array.isArray(b?.years)) {
        years = b.years.map(Number).filter((y) => Number.isInteger(y) && y >= 1300 && y <= 1500)
        if (!years.length) throw new Error('empty')
      }
    } catch {
      throw new ApiError(400, 'بدنهٔ درخواست نامعتبر است')
    }
    const results = await syncCalendar({ years: years ?? defaultSyncYears(), trigger: 'MANUAL', triggeredBy: user.username })
    const ok = results.every((r) => r.holidays.status === 'SUCCESS')
    return NextResponse.json({ ok, results })
  } catch (err) {
    return fail(err)
  }
}
