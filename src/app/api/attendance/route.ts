import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { addDays } from '@/lib/jalali'
import { parseDayParam } from '@/lib/time'
import { recalcRange } from '@/lib/attendance'

export async function GET(req: NextRequest) {
  try {
    await requireRole('EMPLOYEE')
    const sp = req.nextUrl.searchParams
    // v1.6.0 (phase 1 stage 3): from/to are DATE-ONLY business days → UTC-midnight
    // markers (never timezone-shifted); identical values to the legacy parse for
    // valid input, clean 400 for junk.
    const from = parseDayParam(sp.get('from'))
    const to = parseDayParam(sp.get('to'))
    const departmentId = sp.get('departmentId') || ''
    const personId = sp.get('personId') || ''
    const status = sp.get('status') || ''
    if (!from || !to) throw new ApiError(400, 'بازه تاریخ نامعتبر')

    const where: Record<string, unknown> = {
      date: { gte: from, lte: to },
    }
    if (personId) where.personId = personId
    if (status) where.status = status
    if (departmentId) where.person = { departmentId }

    const records = await db.dailyAttendance.findMany({
      where,
      include: {
        person: {
          select: {
            id: true, firstName: true, lastName: true, personnelCode: true,
            department: { select: { name: true } },
            jobTitle: { select: { name: true } },
          },
        },
        shift: { select: { id: true, name: true, color: true } },
      },
      // v1.9.3 (task 2): default order = NEWEST first (dates descend).
      orderBy: [{ date: 'desc' }, { person: { personnelCode: 'asc' } }],
      take: 5000,
    })
    return NextResponse.json({ records })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    await requireRole('ADMIN')
    const b = await req.json()
    const from = parseDayParam(String(b.from))
    const to = parseDayParam(String(b.to))
    if (!from || !to || to < from) throw new ApiError(400, 'بازه تاریخ نامعتبر')
    const personIds: string[] = b.personIds?.length
      ? b.personIds
      : (await db.personnel.findMany({ where: { status: 'ACTIVE' }, select: { id: true } })).map((p) => p.id)
    const count = await recalcRange(personIds, from, addDays(to, 1))
    return NextResponse.json({ ok: true, count })
  } catch (err) {
    return fail(err)
  }
}

/**
 * v1.9.3 (§4) — manager review of an abnormal day: record the review
 * conclusion (free text + a suggested OUTCOME CATEGORY chosen by the
 * manager — never auto-diagnosed). The engine's recalculation keeps this
 * decision (a RESOLVED row is never flipped back to NEEDED by a recalc);
 * clearing the review returns the row to the engine's derived state.
 */
export async function PUT(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه ردیف لازم است')
    const row = await db.dailyAttendance.findUnique({ where: { id: b.id } })
    if (!row) throw new ApiError(404, 'ردیف کارکرد یافت نشد')

    if (b.action === 'review') {
      const outcome = b.outcome ?? null
      if (outcome !== null && !['WRONG_FINGER', 'REAL_EXIT_RETURN', 'RE_REGISTER', 'INCOMPLETE_PUNCH', 'OTHER'].includes(outcome)) {
        throw new ApiError(400, 'نتیجهٔ بازبینی نامعتبر است')
      }
      const updated = await db.dailyAttendance.update({
        where: { id: b.id },
        data: {
          reviewStatus: 'RESOLVED',
          reviewNote: b.note ?? null,
          reviewOutcome: outcome,
          reviewedBy: user.username,
          reviewedAt: new Date(),
        },
      })
      await db.auditLog.create({
        data: {
          userId: user.id,
          action: 'DAILY_REVIEW_RESOLVE',
          entity: 'DailyAttendance',
          entityId: b.id,
          details: JSON.stringify({ outcome, note: b.note ?? null }),
        },
      })
      return NextResponse.json({ record: updated })
    }

    if (b.action === 'clear-review') {
      // return to the engine's DERIVED state: the stored note still carries
      // the pairing anomaly codes, so review-needed is re-derivable from them
      // (exactly what recalcRange would write on the next pass).
      const needsReview = /DUPLICATE_IN|OUT_WITHOUT_IN|DUPLICATE_OUT|IN_WITHOUT_OUT|SIMULTANEOUS/.test(row.note ?? '')
      const updated = await db.dailyAttendance.update({
        where: { id: b.id },
        data: {
          reviewStatus: needsReview ? 'NEEDED' : 'NONE',
          reviewNote: null,
          reviewOutcome: null,
          reviewedBy: null,
          reviewedAt: null,
        },
      })
      await db.auditLog.create({
        data: { userId: user.id, action: 'DAILY_REVIEW_CLEAR', entity: 'DailyAttendance', entityId: b.id },
      })
      return NextResponse.json({ record: updated })
    }

    throw new ApiError(400, 'اکشن نامعتبر — review یا clear-review')
  } catch (err) {
    return fail(err)
  }
}
