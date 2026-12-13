import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { addDaysMarker, jalaliOfMarker, parseDayParam, parseJalaliStringToMarker } from '@/lib/time'

/**
 * v1.9.0 — MANUAL occasion (مناسبت) management (ADMIN).
 * Occasions NEVER affect attendance calculations (the engine does not read
 * CalendarOccasion) — they are display information only.
 *
 * POST   { dateJalali: "1405/05/01" | date: "2026-07-23", title, category? }
 * DELETE ?id=
 */
const CATEGORIES = ['NATIONAL', 'RELIGIOUS', 'CULTURAL', 'INTERNATIONAL']

export async function POST(req: NextRequest) {
  try {
    const user = (await requirePerm('calendar.manage')).user
    const b = (await req.json()) as { dateJalali?: unknown; date?: unknown; title?: unknown; category?: unknown }
    let date = b.dateJalali ? parseJalaliStringToMarker(String(b.dateJalali)) : b.date ? parseDayParam(String(b.date)) : null
    if (!date) throw new ApiError(400, 'تاریخ نامعتبر است')
    const title = typeof b.title === 'string' ? b.title.trim() : ''
    if (!title || title.length > 200) throw new ApiError(400, 'عنوان مناسبت الزامی است (حداکثر ۲۰۰ نویسه)')
    const category = typeof b.category === 'string' && CATEGORIES.includes(b.category) ? b.category : 'CULTURAL'
    const jYear = jalaliOfMarker(date).jy
    const occasion = await db.calendarOccasion.create({
      data: { date, jYear, title, category, origin: 'MANUAL', createdBy: user.username },
    })
    await db.auditLog.create({
      data: {
        userId: user.id,
        action: 'OCCASION_CREATE',
        entity: 'CalendarOccasion',
        entityId: occasion.id,
        details: JSON.stringify({ date: date.toISOString().slice(0, 10), title, category }),
      },
    })
    return NextResponse.json({ occasion })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = (await requirePerm('calendar.manage')).user
    const id = req.nextUrl.searchParams.get('id') || ''
    const o = await db.calendarOccasion.findUnique({ where: { id } })
    if (!o) throw new ApiError(404, 'یافت نشد')
    await db.calendarOccasion.delete({ where: { id } })
    await db.auditLog.create({
      data: {
        userId: user.id,
        action: 'OCCASION_DELETE',
        entity: 'CalendarOccasion',
        entityId: id,
        details: JSON.stringify({ date: o.date.toISOString().slice(0, 10), title: o.title, origin: o.origin }),
      },
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
