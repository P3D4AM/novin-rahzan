import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError, hasRole } from '@/lib/auth'
import { fail } from '@/lib/api'
import { onLeaveRequest, notifyUser } from '@/lib/notify'
import { recalcRange } from '@/lib/attendance'
import { dayMarkerOf, addDaysMarker, parseInstantParam } from '@/lib/time'

/** Phase 2 S3: the workdays a leave/mission span can affect are
 * [Tehran day of start − 1, Tehran day of end] (a night mission's tail
 * attributes to the shift-start workday; coverage windows reach one day
 * back). recalcRange fetches its own assignment context for that span. */
function affectedWorkdayRange(startDateTime: Date, endDateTime: Date): { from: Date; to: Date } {
  return {
    from: addDaysMarker(dayMarkerOf(startDateTime), -1),
    to: dayMarkerOf(endDateTime),
  }
}

export async function GET(req: NextRequest) {
  try {
    const user = await requireRole('EMPLOYEE')
    const sp = req.nextUrl.searchParams
    const status = sp.get('status') || ''
    const personId = sp.get('personId') || ''
    const mine = sp.get('mine') === '1'
    const where: Record<string, unknown> = {}
    if (status) where.status = status
    if (personId) where.personId = personId
    if (mine || user.role === 'EMPLOYEE') where.personId = user.personId ?? 'none'
    const items = await db.leaveRequest.findMany({
      where,
      include: {
        person: { select: { id: true, firstName: true, lastName: true, personnelCode: true } },
        leaveType: { select: { id: true, name: true, color: true, paid: true, isSick: true, isMission: true } },
        // v1.9.3 (10): certificate presence (the FILE itself is served by the
        // access-controlled /api/leave/certificate endpoint, never embedded).
        certificates: { select: { id: true, fileName: true, sizeBytes: true, createdAt: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    })
    return NextResponse.json({ items })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole('EMPLOYEE')
    const b = await req.json()
    const personId = hasRole(user, 'ADMIN') && b.personId ? b.personId : user.personId
    if (!personId) throw new ApiError(400, 'کاربر به پرسنلی متصل نیست')
    if (!b.leaveTypeId || !b.startDateTime || !b.endDateTime) throw new ApiError(400, 'نوع مرخصی و بازه زمانی الزامی است')
    // Phase 2 S5 (host-tz independence): leave spans are INSTANTS and must carry
    // an explicit timezone (full ISO with Z/±HH:MM). Timezone-less datetimes
    // parsed host-locally before, silently shifting the whole leave span with
    // the server's timezone (docs/API-DATE-CONTRACTS.md, docs/PHASE2-S5-AUDIT.md
    // item S5-A4).
    const start = parseInstantParam(String(b.startDateTime))
    const end = parseInstantParam(String(b.endDateTime))
    if (!start || !end) throw new ApiError(400, 'قالب زمان نامعتبر — شروع/پایان باید ISO کامل با منطقهٔ زمانی باشد (مثال: 2026-11-17T08:00:00+03:30)')
    if (end <= start) throw new ApiError(400, 'پایان مرخصی باید بعد از شروع باشد')
    const durationMinutes = Math.round((end.getTime() - start.getTime()) / 60000)
    const type = await db.leaveType.findUnique({ where: { id: b.leaveTypeId } })
    if (!type) throw new ApiError(404, 'نوع مرخصی یافت نشد')

    // overlap check
    const overlap = await db.leaveRequest.findFirst({
      where: { personId, status: { in: ['PENDING', 'APPROVED'] }, startDateTime: { lt: end }, endDateTime: { gt: start } },
    })
    if (overlap) throw new ApiError(400, 'با درخواست مرخصی دیگری هم‌پوشانی دارد')

    const item = await db.leaveRequest.create({
      data: {
        personId, leaveTypeId: b.leaveTypeId, kind: b.kind || (durationMinutes < 1440 ? 'HOURLY' : 'DAILY'),
        startDateTime: start, endDateTime: end, durationMinutes,
        reason: b.reason || null,
        status: type.requiresApproval && !hasRole(user, 'ADMIN') ? 'PENDING' : hasRole(user, 'ADMIN') ? 'APPROVED' : 'PENDING',
        ...(hasRole(user, 'ADMIN') ? { approverId: user.id, decidedAt: new Date() } : {}),
        // v1.9.3 (10): sick-leave certificate metadata. The certificate STATUS
        // starts SUBMITTED when a number/file is provided (the manager verifies
        // separately); compensation status is deliberately UNKNOWN — the
        // software never assumes the Social-Security outcome.
        ...(type.isSick
          ? {
              certificateNumber: b.certificateNumber ? String(b.certificateNumber).trim() : null,
              certificateIssuedAt: parseInstantParam(String(b.certificateIssuedAt ?? '')) ?? null,
              certificateStatus: b.certificateNumber || b.certificateIssuedAt ? 'SUBMITTED' : 'NONE',
              sickCompensationStatus: 'UNKNOWN',
            }
          : {}),
      },
    })
    await onLeaveRequest(item.id)
    if (item.status === 'APPROVED') {
      const span = affectedWorkdayRange(start, end)
      await recalcRange([personId], span.from, span.to)
    }
    return NextResponse.json({ item })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = await requireRole('APPROVER')
    const b = await req.json()

    // v1.9.3 (10): certificate verification / compensation bookkeeping —
    // INDEPENDENT of the request's APPROVED/REJECTED decision.
    if (b.action === 'certificate') {
      if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
      const row = await db.leaveRequest.findUnique({ where: { id: b.id }, include: { leaveType: true } })
      if (!row) throw new ApiError(404, 'درخواست یافت نشد')
      if (!row.leaveType.isSick) throw new ApiError(400, 'این درخواست از نوع استعلاجی نیست')
      const certStatus = ['NONE', 'SUBMITTED', 'VERIFIED', 'REJECTED'].includes(b.certificateStatus) ? b.certificateStatus : null
      const compStatus = ['UNKNOWN', 'PENDING_SOCIAL_SECURITY', 'APPROVED_SOCIAL_SECURITY', 'REJECTED_SOCIAL_SECURITY', 'PAID_BY_EMPLOYER'].includes(b.sickCompensationStatus) ? b.sickCompensationStatus : null
      if (!certStatus && !compStatus) throw new ApiError(400, 'مقدار وضعیت نامعتبر است')
      const item = await db.leaveRequest.update({
        where: { id: b.id },
        data: {
          ...(certStatus ? { certificateStatus: certStatus } : {}),
          ...(compStatus ? { sickCompensationStatus: compStatus } : {}),
          ...(b.certificateNumber !== undefined ? { certificateNumber: b.certificateNumber ? String(b.certificateNumber).trim() : null } : {}),
          ...(b.certificateIssuedAt !== undefined ? { certificateIssuedAt: parseInstantParam(String(b.certificateIssuedAt ?? '')) ?? null } : {}),
        },
      })
      await db.auditLog.create({
        data: { userId: user.id, action: 'LEAVE_CERTIFICATE_UPDATE', entity: 'LeaveRequest', entityId: b.id, details: JSON.stringify({ certificateStatus: certStatus, sickCompensationStatus: compStatus }) },
      })
      return NextResponse.json({ item })
    }

    if (!b.id || !b.status) throw new ApiError(400, 'شناسه و وضعیت الزامی است')
    const req0 = await db.leaveRequest.findUnique({ where: { id: b.id } })
    if (!req0) throw new ApiError(404, 'درخواست یافت نشد')
    if (req0.status !== 'PENDING' && b.status !== 'CANCELLED') throw new ApiError(400, 'این درخواست قبلاً بررسی شده است')
    const item = await db.leaveRequest.update({
      where: { id: b.id },
      data: { status: b.status, approverId: user.id, decidedAt: new Date(), decisionNote: b.note || null },
    })
    // notify requester
    const req2 = await db.user.findFirst({ where: { personnelId: req0.personId } })
    if (req2) {
      const msg = b.status === 'APPROVED' ? 'درخواست مرخصی شما تأیید شد' : b.status === 'REJECTED' ? 'درخواست مرخصی شما رد شد' : 'درخواست مرخصی شما لغو شد'
      await notifyUser(req2.id, 'نتیجه درخواست مرخصی', msg, b.status)
    }
    const span = affectedWorkdayRange(req0.startDateTime, req0.endDateTime)
    await recalcRange([req0.personId], span.from, span.to)
    return NextResponse.json({ item })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = await requireRole('EMPLOYEE')
    const id = req.nextUrl.searchParams.get('id') || ''
    const item = await db.leaveRequest.findUnique({ where: { id } })
    if (!item) throw new ApiError(404, 'یافت نشد')
    const canDelete = hasRole(user, 'ADMIN') || (user.personId === item.personId && item.status === 'PENDING')
    if (!canDelete) throw new ApiError(403, 'اجازه حذف ندارید')
    await db.leaveRequest.delete({ where: { id } })
    const span = affectedWorkdayRange(item.startDateTime, item.endDateTime)
    await recalcRange([item.personId], span.from, span.to)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
