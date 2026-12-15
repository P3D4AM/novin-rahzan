import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, can, resolveScope, auditSensitive } from '@/lib/rbac'
import { onLeaveRequest, notifyUser } from '@/lib/notify'
import { recalcRange } from '@/lib/attendance'
import { dayMarkerOf, addDaysMarker, parseInstantParam } from '@/lib/time'
import { idealLinkOfLeave, recordLocalOverride } from '@/lib/ideal-adapter'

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
    // v1.10.0 (§2): leave.view_own as the entry guard; leave.view_all grants
    // the wider list — BUT always intersected with the acting user's ORG SCOPE
    // (a department manager sees only their people's requests).
    const ctx = await requirePerm('leave.view_own')
    const scope = await resolveScope(ctx)
    const wide = can(ctx, 'leave.view_all')
    const sp = req.nextUrl.searchParams
    const status = sp.get('status') || ''
    const personId = sp.get('personId') || ''
    const mine = sp.get('mine') === '1'
    const where: Record<string, unknown> = {}
    if (status) where.status = status
    if (!wide || mine) {
      where.personId = ctx.user.personId ?? 'none'
    } else if (personId) {
      where.personId = personId
    }
    // scope push-down (managers/subset)
    if (!scope.all) {
      const ids = [...scope.ids]
      const cur = where.personId
      where.personId = typeof cur === 'string'
        ? (ids.includes(cur) ? cur : '___NONE___')
        : { in: ids.length ? ids : ['___NONE___'] }
    }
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
    const ctx = await requirePerm('leave.create_own')
    const b = await req.json()
    const canAny = can(ctx, 'leave.create_any')
    const personId = canAny && b.personId ? b.personId : ctx.user.personId
    if (!personId) throw new ApiError(400, 'کاربر به پرسنلی متصل نیست')
    // v1.10.0 (§2): creating a leave for SOMEONE ELSE requires the target to
    // be INSIDE the acting user's org scope (404 — never reveal existence).
    if (canAny && b.personId && personId !== ctx.user.personId) {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
    }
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
        status: type.requiresApproval && !canAny ? 'PENDING' : canAny ? 'APPROVED' : 'PENDING',
        ...(canAny ? { approverId: ctx.user.id, decidedAt: new Date() } : {}),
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
    const ctx = await requirePerm('leave.approve')
    const b = await req.json()

    // v1.9.3 (10): certificate verification / compensation bookkeeping —
    // INDEPENDENT of the request's APPROVED/REJECTED decision.
    if (b.action === 'certificate') {
      if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
      const row = await db.leaveRequest.findUnique({ where: { id: b.id }, include: { leaveType: true } })
      if (!row) throw new ApiError(404, 'درخواست یافت نشد')
      // v1.10.0 (§2): scoped approvers verify only their own people
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(row.personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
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
        data: { userId: ctx.user.id, action: 'LEAVE_CERTIFICATE_UPDATE', entity: 'LeaveRequest', entityId: b.id, details: JSON.stringify({ certificateStatus: certStatus, sickCompensationStatus: compStatus }), reason: 'وضعیت گواهی استعلاجی' },
      })
      return NextResponse.json({ item })
    }

    if (!b.id || !b.status) throw new ApiError(400, 'شناسه و وضعیت الزامی است')
    const req0 = await db.leaveRequest.findUnique({ where: { id: b.id } })
    if (!req0) throw new ApiError(404, 'درخواست یافت نشد')
    // v1.10.0 (§2): scoped approvers decide only their own people
    {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(req0.personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
    }
    if (req0.status !== 'PENDING' && b.status !== 'CANCELLED') throw new ApiError(400, 'این درخواست قبلاً بررسی شده است')
    const item = await db.leaveRequest.update({
      where: { id: b.id },
      data: { status: b.status, approverId: ctx.user.id, decidedAt: new Date(), decisionNote: b.note || null },
    })
    // v1.10.0 (§10): decisions are sensitive — audited with old→new
    await auditSensitive({
      userId: ctx.user.id, action: 'LEAVE_DECISION', entity: 'LeaveRequest', entityId: b.id,
      old: { status: req0.status }, new: { status: item.status, note: b.note || null }, reason: 'تعیین تکلیف درخواست مرخصی',
    })
    // notify requester
    const req2 = await db.user.findFirst({ where: { personnelId: req0.personId } })
    if (req2) {
      const msg = b.status === 'APPROVED' ? 'درخواست مرخصی شما تأیید شد' : b.status === 'REJECTED' ? 'درخواست مرخصی شما رد شد' : 'درخواست مرخصی شما لغو شد'
      await notifyUser({ userId: req2.id, title: 'نتیجه درخواست مرخصی', body: msg, type: b.status, dedupeKey: `LEAVE_DECISION|${b.id}|${req2.id}`, source: 'RULE' })
    }
    // v1.10.0-audit (§2): a local decision on an Ideal-synced leave/mission is
    // an OVERRIDE — record it so the NEXT sync flags CONFLICT for an admin
    // decision instead of silently overwriting what was just decided here.
    {
      const link = await idealLinkOfLeave(item.id)
      if (link) {
        await recordLocalOverride({
          personnelId: req0.personId,
          entity: link.kind,
          localId: item.id,
          localValue: { status: item.status, decidedBy: ctx.user.username, note: b.note || null },
          idealValue: JSON.parse(link.idealValueJson),
          reason: `تصمیم محلی مدیر (${item.status === 'APPROVED' ? 'تأیید' : item.status === 'REJECTED' ? 'رد' : 'لغو'} درخواست همگام‌شده از ایده‌آل)`,
          changedBy: ctx.user.username,
        })
      }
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
    const ctx = await requirePerm('leave.view_own')
    const id = req.nextUrl.searchParams.get('id') || ''
    const item = await db.leaveRequest.findUnique({ where: { id } })
    if (!item) throw new ApiError(404, 'یافت نشد')
    const isAdminDelete = can(ctx, 'leave.delete')
    const canDelete = isAdminDelete || (ctx.user.personId === item.personId && item.status === 'PENDING')
    if (!canDelete) throw new ApiError(403, 'اجازه حذف ندارید')
    // v1.10.0 (§2): a scoped admin deletes only inside their scope
    if (isAdminDelete && ctx.user.personId !== item.personId) {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(item.personId)) throw new ApiError(404, 'یافت نشد')
    }
    await db.leaveRequest.delete({ where: { id } })
    await auditSensitive({
      userId: ctx.user.id, action: 'LEAVE_DELETE', entity: 'LeaveRequest', entityId: id,
      old: { status: item.status, personId: item.personId }, reason: 'حذف درخواست مرخصی',
    })
    // v1.10.0-audit (§2): deleting an Ideal-synced row is an admin decision —
    // record the override so the next sync raises a CONFLICT (the delete is
    // never silently resurrected) and the Ideal value stays comparable.
    {
      const link = await idealLinkOfLeave(id)
      if (link) {
        await recordLocalOverride({
          personnelId: item.personId,
          entity: link.kind,
          localId: id,
          localValue: { deleted: true, deletedBy: ctx.user.username },
          idealValue: JSON.parse(link.idealValueJson),
          reason: 'حذف محلی درخواست همگام‌شده از ایده‌آل — تصمیم مدیر',
          changedBy: ctx.user.username,
        })
      }
    }
    const span = affectedWorkdayRange(item.startDateTime, item.endDateTime)
    await recalcRange([item.personId], span.from, span.to)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
