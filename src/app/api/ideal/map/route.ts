import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, auditSensitive } from '@/lib/rbac'

/**
 * v1.10.0 (§9) — DURABLE person-ID mapping (نگاشت پایدار، نه تطبیق نامی).
 *   GET                    → mappings + UNMAPPED local personnel (helper list)
 *   POST { personnelId, idealGuid?, idealCode?, idealName? }
 *   PUT  { id, idealGuid?, idealCode?, status? }  (status ACTIVE|UNLINKED only)
 *   DELETE ?id=           → remove the mapping (unmapped local person stays)
 * Permission: ideal.map. Every mutation audited.
 */
export async function GET() {
  try {
    await requirePerm('ideal.map')
    const [maps, persons] = await Promise.all([
      db.idealPersonMap.findMany({
        include: { personnel: { select: { personnelCode: true, firstName: true, lastName: true } } },
        orderBy: { mappedAt: 'desc' },
      }),
      db.personnel.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true, personnelCode: true, firstName: true, lastName: true },
        orderBy: { personnelCode: 'asc' },
      }),
    ])
    return NextResponse.json({
      maps: maps.map((m) => ({
        id: m.id,
        personnelId: m.personnelId,
        personCode: m.personnel.personnelCode,
        personName: `${m.personnel.firstName} ${m.personnel.lastName}`,
        idealGuid: m.idealGuid,
        idealCode: m.idealCode,
        idealName: m.idealName,
        status: m.status,
        mappedBy: m.mappedBy,
        mappedAt: m.mappedAt,
        lastSeenAt: m.lastSeenAt,
      })),
      unmapped: persons.filter((p) => !maps.some((m) => m.personnelId === p.id)),
    })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('ideal.map')
    const b = await req.json()
    if (!b.personnelId) throw new ApiError(400, 'پرسنل الزامی است')
    if (!b.idealGuid && !b.idealCode) throw new ApiError(400, 'حداقل یکی از شناسه‌های ایده‌آل (GUID یا کد) الزامی است')
    const person = await db.personnel.findUnique({ where: { id: b.personnelId } })
    if (!person) throw new ApiError(404, 'پرسنل یافت نشد')
    const dupLocal = await db.idealPersonMap.findUnique({ where: { personnelId: b.personnelId } })
    if (dupLocal) throw new ApiError(400, 'این پرسنل قبلاً نگاشت شده است')
    if (b.idealGuid) {
      const dupGuid = await db.idealPersonMap.findFirst({ where: { idealGuid: String(b.idealGuid) } })
      if (dupGuid) throw new ApiError(400, 'این GUID ایده‌آل قبلاً به پرسنل دیگری نگاشت شده است')
    }
    const created = await db.idealPersonMap.create({
      data: {
        personnelId: b.personnelId,
        idealGuid: b.idealGuid ? String(b.idealGuid).trim() : null,
        idealCode: b.idealCode ? String(b.idealCode).trim() : null,
        idealName: b.idealName ? String(b.idealName).trim() : null,
        status: 'ACTIVE',
        mappedBy: ctx.user.username,
      },
    })
    await auditSensitive({
      userId: ctx.user.id, action: 'IDEAL_MAP_CREATE', entity: 'IdealPersonMap', entityId: created.id,
      new: { personnelId: b.personnelId, idealGuid: created.idealGuid, idealCode: created.idealCode },
      reason: 'نگاشت پایدار شناسهٔ پرسنل با ایده‌آل', source: 'IDEAL',
    })
    return NextResponse.json({ map: created })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('ideal.map')
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
    const row = await db.idealPersonMap.findUnique({ where: { id: b.id } })
    if (!row) throw new ApiError(404, 'نگاشت یافت نشد')
    const data: Record<string, unknown> = {}
    if (b.idealGuid !== undefined) data.idealGuid = b.idealGuid ? String(b.idealGuid).trim() : null
    if (b.idealCode !== undefined) data.idealCode = b.idealCode ? String(b.idealCode).trim() : null
    if (b.idealName !== undefined) data.idealName = b.idealName ? String(b.idealName).trim() : null
    if (b.status !== undefined) {
      if (!['ACTIVE', 'UNLINKED'].includes(b.status)) throw new ApiError(400, 'وضعیت نامعتبر است (ACTIVE | UNLINKED)')
      data.status = b.status
    }
    const updated = await db.idealPersonMap.update({ where: { id: b.id }, data })
    await auditSensitive({
      userId: ctx.user.id, action: 'IDEAL_MAP_UPDATE', entity: 'IdealPersonMap', entityId: b.id,
      old: { idealGuid: row.idealGuid, idealCode: row.idealCode, status: row.status },
      new: { idealGuid: updated.idealGuid, idealCode: updated.idealCode, status: updated.status },
      reason: 'ویرایش نگاشت ایده‌آل', source: 'IDEAL',
    })
    return NextResponse.json({ map: updated })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await requirePerm('ideal.map')
    const id = req.nextUrl.searchParams.get('id') || ''
    const row = await db.idealPersonMap.findUnique({ where: { id } })
    if (!row) throw new ApiError(404, 'نگاشت یافت نشد')
    await db.idealPersonMap.delete({ where: { id } })
    await auditSensitive({
      userId: ctx.user.id, action: 'IDEAL_MAP_DELETE', entity: 'IdealPersonMap', entityId: id,
      old: { personnelId: row.personnelId, idealGuid: row.idealGuid, idealCode: row.idealCode },
      reason: 'حذف نگاشت (پرسنل محلی دست‌نخورده می‌ماند)', source: 'IDEAL',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
