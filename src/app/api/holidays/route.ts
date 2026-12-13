import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { addDaysMarker, jalaliOfMarker, parseDayParam, parseJalaliStringToMarker } from '@/lib/time'
import { recalcRange } from '@/lib/attendance'

/**
 * Holidays API (v1.9.0 — company holidays, manual corrections, audit trail).
 *
 * GET    ?from=&to=          — list (EMPLOYEE)
 * POST   { dateJalali|date, title, type: OFFICIAL|COMPANY }  — create or
 *        manually CORRECT (ADMIN). A provider row that is manually written
 *        becomes origin=MANUAL → permanently protected from provider syncs;
 *        every write lands in AuditLog with the old values.
 * PUT    { id, title }       — edit the title of an existing holiday (ADMIN);
 *        editing a PROVIDER row flips it to MANUAL (protected) and records
 *        the change. Type and date are NOT editable (delete + recreate).
 * DELETE ?id=                 — remove (ADMIN) + audit + recalc of that day.
 */

async function recalcDay(date: Date) {
  const persons = await db.personnel.findMany({ where: { status: 'ACTIVE' }, select: { id: true } })
  if (persons.length) await recalcRange(persons.map((p) => p.id), date, date)
}

export async function GET(req: NextRequest) {
  try {
    (await requirePerm('calendar.view'))
    const sp = req.nextUrl.searchParams
    // v1.6.0 (phase 1 stage 3): explicit date-only day params — UTC-midnight markers, never tz-shifted
    const from = parseDayParam(sp.get('from'))
    const to = parseDayParam(sp.get('to'))
    if ((sp.get('from') && !from) || (sp.get('to') && !to)) throw new ApiError(400, 'بازه تاریخ نامعتبر')
    const holidays = await db.holiday.findMany({
      where: { ...(from && to ? { date: { gte: from, lte: to } } : {}) },
      orderBy: { date: 'asc' },
    })
    return NextResponse.json({ holidays })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = (await requirePerm('calendar.manage')).user
    const b = (await req.json()) as { dateJalali?: unknown; date?: unknown; title?: unknown; type?: unknown }
    // v1.6.0 (phase 1 stage 3): Jalali string → marker via the central module;
    // date-only values → UTC-midnight marker (no tz shift). Identical results to
    // the legacy path for valid input; junk now yields a clean 400 instead of NaN.
    let date = b.dateJalali ? parseJalaliStringToMarker(String(b.dateJalali)) : b.date ? parseDayParam(String(b.date)) : null
    if (!date) throw new ApiError(400, 'تاریخ نامعتبر')
    const title = typeof b.title === 'string' && b.title.trim() ? b.title.trim() : 'تعطیل'
    if (title.length > 300) throw new ApiError(400, 'عنوان تعطیلی بیش از حد بلند است')
    const type = b.type === 'COMPANY' ? 'COMPANY' : 'OFFICIAL'

    const existing = await db.holiday.findFirst({ where: { date } })
    if (existing && existing.type !== type) {
      throw new ApiError(
        400,
        existing.type === 'OFFICIAL'
          ? 'این تاریخ از قبل تعطیل رسمی است — تعطیلی اختصاصی شرکت روی آن معنا ندارد (روز از قبل تعطیل است). برای تغییر، ابتدا ردیف رسمی را حذف کنید.'
          : 'این تاریخ از قبل تعطیلی اختصاصی شرکت است. برای تبدیل به تعطیل رسمی، ابتدا ردیف شرکتی را حذف کنید.',
      )
    }

    const jYear = jalaliOfMarker(date).jy
    const now = new Date()
    // A manual write on a PROVIDER row = the admin's correction: the row
    // becomes MANUAL (permanently protected from provider syncs) while the
    // original provenance (source/sourceKey/estimate) is PRESERVED for audit.
    const holiday = existing
      ? await db.holiday.update({
          where: { id: existing.id },
          data: {
            title,
            type,
            origin: 'MANUAL',
            editedAt: now,
            createdBy: user.username,
            fetchedAt: existing.fetchedAt,
            jYear,
          },
        })
      : await db.holiday.create({
          data: {
            date,
            title,
            type,
            origin: 'MANUAL',
            category: type === 'COMPANY' ? 'COMPANY' : null,
            createdBy: user.username,
            jYear,
          },
        })

    await db.auditLog.create({
      data: {
        userId: user.id,
        action: existing ? 'HOLIDAY_MANUAL_CORRECTION' : 'HOLIDAY_CREATE',
        entity: 'Holiday',
        entityId: holiday.id,
        details: JSON.stringify({
          date: date.toISOString().slice(0, 10),
          new: { title, type },
          old: existing ? { title: existing.title, type: existing.type, origin: existing.origin } : null,
        }),
      },
    })

    await recalcDay(date)
    return NextResponse.json({ holiday })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = (await requirePerm('calendar.manage')).user
    const b = (await req.json()) as { id?: unknown; title?: unknown }
    const id = typeof b.id === 'string' ? b.id : ''
    const title = typeof b.title === 'string' ? b.title.trim() : ''
    if (!id) throw new ApiError(400, 'شناسه لازم است')
    if (!title || title.length > 300) throw new ApiError(400, 'عنوان تعطیلی الزامی است (حداکثر ۳۰۰ نویسه)')
    const h = await db.holiday.findUnique({ where: { id } })
    if (!h) throw new ApiError(404, 'یافت نشد')
    if (h.title === title) return NextResponse.json({ holiday: h })

    const updated = await db.holiday.update({
      where: { id },
      data: {
        title,
        // editing a provider row = manual correction → protected from syncs
        origin: 'MANUAL',
        editedAt: new Date(),
        createdBy: user.username,
        jYear: h.jYear ?? jalaliOfMarker(h.date).jy,
      },
    })
    await db.auditLog.create({
      data: {
        userId: user.id,
        action: 'HOLIDAY_UPDATE',
        entity: 'Holiday',
        entityId: id,
        details: JSON.stringify({ date: h.date.toISOString().slice(0, 10), old: { title: h.title }, new: { title } }),
      },
    })
    // title-only change — holiday-ness unchanged, no recalc needed
    return NextResponse.json({ holiday: updated })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = (await requirePerm('calendar.manage')).user
    const id = req.nextUrl.searchParams.get('id') || ''
    const h = await db.holiday.findUnique({ where: { id } })
    if (!h) throw new ApiError(404, 'یافت نشد')
    await db.holiday.delete({ where: { id } })
    await db.auditLog.create({
      data: {
        userId: user.id,
        action: 'HOLIDAY_DELETE',
        entity: 'Holiday',
        entityId: id,
        details: JSON.stringify({
          date: h.date.toISOString().slice(0, 10),
          deleted: { title: h.title, type: h.type, origin: h.origin, source: h.source },
        }),
      },
    })
    await recalcDay(h.date)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
