import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm, can, resolveScope, auditSensitive } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { parseDayParam } from '@/lib/time'
import { recalcRange, parsePositiveRequestMinutes } from '@/lib/attendance'

/** Phase 2 S3 (min_excess): recompute the workday after an overtime request
 * decision so payableOvertimeMinutes reflects the change immediately. */
async function recalcOvertimeDay(personId: string, date: Date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  await recalcRange([personId], day, day)
}

export async function GET(req: NextRequest) {
  try {
    // v1.10.0 (§2): overtime.view_own entry guard; overtime.view_all widens the
    // list — always intersected with the acting user's ORG SCOPE.
    const ctx = await requirePerm('overtime.view_own')
    const scope = await resolveScope(ctx)
    const wide = can(ctx, 'overtime.view_all')
    const sp = req.nextUrl.searchParams
    const status = sp.get('status') || ''
    const personId = sp.get('personId') || ''
    const where: Record<string, unknown> = {}
    if (status) where.status = status
    if (!wide) {
      where.personId = ctx.user.personId ?? 'none'
    } else if (personId) {
      where.personId = personId
    }
    if (!scope.all) {
      const ids = [...scope.ids]
      const cur = where.personId
      where.personId = typeof cur === 'string'
        ? (ids.includes(cur) ? cur : '___NONE___')
        : { in: ids.length ? ids : ['___NONE___'] }
    }
    const items = await db.overtimeRequest.findMany({
      where,
      include: { person: { select: { id: true, firstName: true, lastName: true, personnelCode: true } } },
      orderBy: { date: 'desc' },
      take: 500,
    })
    return NextResponse.json({ items })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('overtime.create_own')
    const b = await req.json()
    const canAny = can(ctx, 'overtime.create_any')
    const personId = canAny && b.personId ? b.personId : ctx.user.personId
    if (!personId) throw new ApiError(400, 'کاربر به پرسنلی متصل نیست')
    // v1.10.0 (§2): creating for SOMEONE ELSE requires the target INSIDE scope
    if (canAny && b.personId && personId !== ctx.user.personId) {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
    }
    if (!b.date) throw new ApiError(400, 'تاریخ الزامی است')
    // Phase 2 S3 review fix 5: POST and PUT share ONE contract — minutes must
    // be a POSITIVE integer (number or digit-string); negative, zero, decimal,
    // NaN and non-numeric values are rejected BEFORE any row is written, so a
    // bogus request can never poison the day's approved-overtime sum.
    const minutes = parsePositiveRequestMinutes(b.minutes)
    if (minutes === null) throw new ApiError(400, 'دقیقه‌های درخواست باید عدد صحیح مثبت باشد')
    // v1.6.0 (phase 1 stage 3): explicit date-only contract (YYYY-MM-DD or marker ISO)
    // — parsed as a UTC-midnight marker, never timezone-shifted
    const day = parseDayParam(String(b.date))
    if (!day) throw new ApiError(400, 'تاریخ نامعتبر است')
    const item = await db.overtimeRequest.create({
      data: { personId, date: day, minutes, reason: b.reason || null, status: 'PENDING' },
    })
    return NextResponse.json({ item })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('overtime.approve')
    const b = await req.json()
    if (!b.id || !b.status) throw new ApiError(400, 'شناسه و وضعیت الزامی است')
    const req0 = await db.overtimeRequest.findUnique({ where: { id: b.id } })
    if (!req0) throw new ApiError(404, 'درخواست یافت نشد')
    // v1.10.0 (§2): scoped approvers decide only their own people
    {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(req0.personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
    }
    // Phase 2 S3: optional minutes edit — the request amount is part of the
    // payable calculation (min(actual, approved)), so a value change must be
    // validated server-side and followed by a recalc of that workday.
    // Phase 2 S3 review fix 5: same shared contract as POST (positive integer;
    // the route-level check and parsePositiveRequestMinutes are one rule).
    const data: Record<string, unknown> = { status: b.status, approverId: ctx.user.id, decidedAt: new Date() }
    if (b.minutes !== undefined) {
      const minutes = parsePositiveRequestMinutes(b.minutes)
      if (minutes === null) throw new ApiError(400, 'دقیقه‌های درخواست باید عدد صحیح مثبت باشد')
      data.minutes = minutes
    }
    const item = await db.overtimeRequest.update({
      where: { id: b.id },
      data,
    })
    // recompute the affected workday (approve / reject / amount change)
    await recalcOvertimeDay(item.personId, item.date)
    // v1.10.0 (§10): decisions are audited
    await auditSensitive({
      userId: ctx.user.id, action: 'OVERTIME_DECISION', entity: 'OvertimeRequest', entityId: b.id,
      old: { status: req0.status, minutes: req0.minutes }, new: { status: item.status, minutes: item.minutes }, reason: 'تعیین تکلیف اضافه‌کاری',
    })
    return NextResponse.json({ item })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await requirePerm('overtime.view_own')
    const id = req.nextUrl.searchParams.get('id') || ''
    const item = await db.overtimeRequest.findUnique({ where: { id } })
    if (!item) throw new ApiError(404, 'یافت نشد')
    const isAdminDelete = can(ctx, 'overtime.delete')
    if (!isAdminDelete && ctx.user.personId !== item.personId) throw new ApiError(403, 'اجازه حذف ندارید')
    if (isAdminDelete && ctx.user.personId !== item.personId) {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(item.personId)) throw new ApiError(404, 'یافت نشد')
    }
    await db.overtimeRequest.delete({ where: { id } })
    // Phase 2 S3: a deleted request no longer contributes approved minutes —
    // recompute the workday so payableOvertimeMinutes stays truthful.
    await recalcOvertimeDay(item.personId, item.date)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
