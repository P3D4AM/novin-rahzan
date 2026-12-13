import { NextRequest, NextResponse } from 'next/server'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { parseDayParam } from '@/lib/time'
import { calendarRange } from '@/lib/calendar/queries'

/**
 * v1.9.0 — merged LOCAL calendar view of a day range (official holidays,
 * company holidays, occasions, Friday flag). Read-only, works offline.
 * GET /api/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD  (day params; to defaults
 * to from; cap: 400 days per call — the UI paginates by month/range anyway).
 */
export async function GET(req: NextRequest) {
  try {
    (await requirePerm('calendar.view'))
    const sp = req.nextUrl.searchParams
    const from = parseDayParam(sp.get('from'))
    if (!from) throw new ApiError(400, 'بازه تاریخ نامعتبر')
    const to = parseDayParam(sp.get('to')) ?? from
    if (to < from) throw new ApiError(400, 'پایان بازه پیش از آغاز آن است')
    const dayCount = Math.round((to.getTime() - from.getTime()) / 86400000) + 1
    if (dayCount > 400) throw new ApiError(400, 'بازهٔ درخواستی بیش از حد بزرگ است (حداکثر ۴۰۰ روز)')
    const days = await calendarRange(from, to)
    return NextResponse.json({ days })
  } catch (err) {
    return fail(err)
  }
}
