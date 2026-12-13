import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, resolveScope } from '@/lib/rbac'
import { addDays } from '@/lib/jalali'
import { parseDayParam } from '@/lib/time'
import { recalcRange } from '@/lib/attendance'

export async function GET(req: NextRequest) {
  try {
    // v1.10.0 (§2 security fix): attendance.view (was requireRole('EMPLOYEE') —
    // the lowest rank) + ORG SCOPE. A manager sees only their subset; an
    // employee only their own days. departmentId filtering applies INSIDE the
    // scope, never around it.
    const ctx = await requirePerm('attendance.view')
    const scope = await resolveScope(ctx)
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

    // ---- v1.10.0 (§5): server-side late/early-leave filters (full data, not page) ----
    const late = sp.get('late') // '1' = only days with late; '0' = only days without
    const early = sp.get('early') // '1' = only days with تعجیل; '0' = only days without
    const review = sp.get('review') // '1' = only review-needed days
    const where: Record<string, unknown> = {
      date: { gte: from, lte: to },
      ...(late === '1' ? { lateMinutes: { gt: 0 } } : late === '0' ? { lateMinutes: 0 } : {}),
      ...(early === '1' ? { earlyLeaveMinutes: { gt: 0 } } : early === '0' ? { earlyLeaveMinutes: 0 } : {}),
      ...(review === '1' ? { reviewStatus: 'NEEDED' } : {}),
    }
    if (status) where.status = status

    // ---- scope enforcement (v1.10.0 §2) ----
    if (scope.all) {
      if (departmentId) where.person = { departmentId }
      if (personId) where.personId = personId
    } else {
      const visibleIds = [...scope.ids]
      if (!visibleIds.length) return NextResponse.json({ records: [], scopeLimited: true })
      if (personId) {
        if (!visibleIds.includes(personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
        where.personId = personId
      } else {
        where.personId = { in: visibleIds }
      }
      if (departmentId) where.person = { departmentId }
    }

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
    const ctx = await requirePerm('attendance.edit')
    const b = await req.json()
    const from = parseDayParam(String(b.from))
    const to = parseDayParam(String(b.to))
    if (!from || !to || to < from) throw new ApiError(400, 'بازه تاریخ نامعتبر')
    const personIds: string[] = b.personIds?.length
      ? b.personIds
      : (await db.personnel.findMany({ where: { status: 'ACTIVE' }, select: { id: true } })).map((p) => p.id)
    const count = await recalcRange(personIds, from, addDays(to, 1))
    await db.auditLog.create({
      data: { userId: ctx.user.id, action: 'ATTENDANCE_RECALC', entity: 'DailyAttendance', details: JSON.stringify({ from: from.toISOString(), to: to.toISOString(), count }) },
    })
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
    const ctx = await requirePerm('attendance.review')
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه ردیف لازم است')
    const row = await db.dailyAttendance.findUnique({ where: { id: b.id } })
    if (!row) throw new ApiError(404, 'ردیف کارکرد یافت نشد')
    // v1.10.0 (§2): a scoped reviewer may only review people inside their scope.
    const scope = await resolveScope(ctx)
    if (!scope.all && !scope.ids.has(row.personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')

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
          reviewedBy: ctx.user.username,
          reviewedAt: new Date(),
        },
      })
      await db.auditLog.create({
        data: {
          userId: ctx.user.id,
          action: 'DAILY_REVIEW_RESOLVE',
          entity: 'DailyAttendance',
          entityId: b.id,
          details: JSON.stringify({ outcome, note: b.note ?? null }),
          reason: b.note ?? null,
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
        data: { userId: ctx.user.id, action: 'DAILY_REVIEW_CLEAR', entity: 'DailyAttendance', entityId: b.id },
      })
      return NextResponse.json({ record: updated })
    }

    throw new ApiError(400, 'اکشن نامعتبر — review یا clear-review')
  } catch (err) {
    return fail(err)
  }
}
