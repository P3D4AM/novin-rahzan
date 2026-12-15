import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm, can, resolveScope, auditSensitive } from '@/lib/rbac'
import { fail } from '@/lib/api'

/**
 * v1.9.3 (§10) — sick-leave medical certificate files.
 * =====================================================================
 * ACCESS CONTROL (medical data — the task's privacy rule): a certificate is
 * downloadable ONLY by
 *   * ADMIN / SUPER_ADMIN / APPROVER, or
 *   * the employee's OWN linked user account (their own certificate).
 * Certificates never appear in reports, exports or SMS texts.
 *
 * POST   multipart/form-data { leaveRequestId, file }  → upload (EMPLOYEE+)
 * GET    ?id=<certificateId>                            → download (gated)
 * DELETE ?id=<certificateId>                            → remove (ADMIN)
 */

const MAX_CERTIFICATE_BYTES = 5 * 1024 * 1024 // 5 MB

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('leave.view_own')
    const form = await req.formData()
    const leaveRequestId = String(form.get('leaveRequestId') || '')
    const file = form.get('file')
    if (!leaveRequestId || !(file instanceof File)) throw new ApiError(400, 'شناسه درخواست و فایل الزامی است')
    if (file.size <= 0) throw new ApiError(400, 'فایل خالی است')
    if (file.size > MAX_CERTIFICATE_BYTES) throw new ApiError(400, 'حجم فایل گواهی بیش از حد مجاز است (حداکثر ۵ مگابایت)')

    const row = await db.leaveRequest.findUnique({ where: { id: leaveRequestId }, include: { leaveType: true } })
    if (!row) throw new ApiError(404, 'درخواست مرخصی یافت نشد')
    if (!row.leaveType.isSick) throw new ApiError(400, 'بارگذاری گواهی فقط برای مرخصی استعلاجی مجاز است')
    const own = ctx.user.personId === row.personId
    const canSeeAll = can(ctx, 'leave.view_all')
    if (!own && !canSeeAll) throw new ApiError(403, 'اجازه بارگذاری گواهی برای این درخواست را ندارید')
    if (!own && canSeeAll) {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(row.personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
    }

    const buf = Buffer.from(await file.arrayBuffer())
    const cert = await db.leaveCertificateFile.create({
      data: {
        leaveRequestId,
        fileName: file.name || 'certificate',
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: buf.byteLength,
        dataBase64: buf.toString('base64'),
        uploadedBy: ctx.user.username,
      },
    })
    // a certificate file marks the request's certificate as SUBMITTED
    if (row.certificateStatus === 'NONE') {
      await db.leaveRequest.update({ where: { id: leaveRequestId }, data: { certificateStatus: 'SUBMITTED' } })
    }
    await db.auditLog.create({
      data: {
        userId: ctx.user.id,
        action: 'LEAVE_CERTIFICATE_UPLOAD',
        entity: 'LeaveCertificateFile',
        entityId: cert.id,
        details: JSON.stringify({ leaveRequestId, fileName: cert.fileName, sizeBytes: cert.sizeBytes }),
      },
    })
    return NextResponse.json({ certificate: { id: cert.id, fileName: cert.fileName, sizeBytes: cert.sizeBytes, createdAt: cert.createdAt } })
  } catch (err) {
    return fail(err)
  }
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await requirePerm('leave.view_own')
    const id = req.nextUrl.searchParams.get('id') || ''
    const cert = await db.leaveCertificateFile.findUnique({
      where: { id },
      include: { leaveRequest: { select: { personId: true } } },
    })
    if (!cert) throw new ApiError(404, 'گواهی یافت نشد')
    const own = ctx.user.personId === cert.leaveRequest.personId
    const canSeeAll = can(ctx, 'leave.view_all')
    if (!own && !canSeeAll) throw new ApiError(403, 'دسترسی به این گواهی ندارید')
    if (!own && canSeeAll) {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(cert.leaveRequest.personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
    }

    const buf = Buffer.from(cert.dataBase64, 'base64')
    return new NextResponse(new Uint8Array(buf), {
      headers: {
        'Content-Type': cert.mimeType,
        'Content-Disposition': `attachment; filename="${encodeURIComponent(cert.fileName)}"`,
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await requirePerm('leave.delete')
    const id = req.nextUrl.searchParams.get('id') || ''
    const cert = await db.leaveCertificateFile.findUnique({ where: { id }, include: { leaveRequest: { select: { personId: true } } } })
    if (!cert) throw new ApiError(404, 'گواهی یافت نشد')
    // v1.10.1 (final-audit §6): the certificate belongs to a person's leave —
    // the person must be inside the acting user's scope (404-never-reveal).
    {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(cert.leaveRequest.personId)) throw new ApiError(404, 'گواهی یافت نشد')
    }
    await db.leaveCertificateFile.delete({ where: { id } })
    await db.auditLog.create({
      data: { userId: ctx.user.id, action: 'LEAVE_CERTIFICATE_DELETE', entity: 'LeaveCertificateFile', entityId: id, reason: 'حذف فایل گواهی' },
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
