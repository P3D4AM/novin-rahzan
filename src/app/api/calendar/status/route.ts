import { NextResponse } from 'next/server'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { calendarStatus } from '@/lib/calendar/queries'
import { isCalendarSyncRunning } from '@/lib/calendar/sync'

/**
 * v1.9.0 — calendar management summary for the settings tab (ADMIN):
 * provider, periodic-refresh flag, per-year data + last sync results
 * (incl. change detection and errors). All read-only.
 */
export async function GET() {
  try {
    (await requirePerm('calendar.manage'))
    const status = await calendarStatus()
    return NextResponse.json({ ...status, running: isCalendarSyncRunning() })
  } catch (err) {
    return fail(err)
  }
}
