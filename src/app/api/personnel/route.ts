import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, can, resolveScope, auditSensitive } from '@/lib/rbac'
import { rematchRawPunches } from '@/lib/raw-import'
import { recordDefaultShiftChange } from '@/lib/default-shift'
import { parseDayParam, tehranTodayMarker } from '@/lib/time'

export async function GET(req: NextRequest) {
  try {
    // v1.10.0 (§2): personnel.view (was requireRole('EMPLOYEE')) + ORG SCOPE:
    // a manager sees their subset, an employee the basic colleague directory
    // masked (sensitive fields need personnel.view_sensitive AND scope).
    const ctx = await requirePerm('personnel.view')
    const scope = await resolveScope(ctx)
    const sp = req.nextUrl.searchParams
    const q = sp.get('q')?.trim() || ''
    const departmentId = sp.get('departmentId') || ''
    const status = sp.get('status') || ''
    const all = sp.get('all') === '1'

    const where: Record<string, unknown> = {}
    if (q) {
      where.OR = [
        { firstName: { contains: q } },
        { lastName: { contains: q } },
        { personnelCode: { contains: q } },
        { nationalId: { contains: q } },
      ]
    }
    // scope FIRST — a scoped viewer can never widen via the department filter
    if (!scope.all) {
      const ids = [...scope.ids]
      where.id = { in: ids.length ? ids : ['___NONE___'] }
    }
    if (departmentId) where.departmentId = departmentId
    if (status) where.status = status

    const personnel = await db.personnel.findMany({
      where,
      include: {
        department: { select: { name: true } },
        jobTitle: { select: { name: true } },
        employmentType: { select: { name: true } },
        defaultShift: { select: { id: true, name: true, color: true } },
      },
      orderBy: [{ status: 'asc' }, { personnelCode: 'asc' }],
      ...(all ? {} : { take: 500 }),
    })
    const canSeeSensitive = can(ctx, 'personnel.view_sensitive')
    return NextResponse.json({
      personnel: personnel.map((p) => ({
        ...p,
        nationalId: canSeeSensitive ? p.nationalId : undefined,
        phone: canSeeSensitive ? p.phone : undefined,
        address: canSeeSensitive ? p.address : undefined,
        annualLeaveDays: p.annualLeaveDays,
      })),
    })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('personnel.create')
    const b = await req.json()
    if (!b.personnelCode || !b.firstName || !b.lastName) throw new ApiError(400, 'کد پرسنلی، نام و نام خانوادگی الزامی است')
    const dup = await db.personnel.findFirst({ where: { OR: [{ personnelCode: b.personnelCode }, ...(b.pin ? [{ pin: b.pin }] : [])] } })
    if (dup) throw new ApiError(400, 'کد پرسنلی یا پین تکراری است')
    // v1.10.0 (§2): cycle-safe direct-manager chain — A→B→A is impossible.
    if (b.directManagerId) {
      if (b.directManagerId === 'SAME_ID_BEFORE_CREATE') throw new ApiError(400, 'مدیر مستقیم نامعتبر است')
      // checked after create (the new row's id) via a walk-up guard below
    }
    const { id, createdAt, updatedAt, defaultShiftEffectiveFrom, directManagerId, ...rest } = b
    const p = await db.personnel.create({ data: { ...rest } })
    // direct manager set AFTER create (id needed) with a cycle walk-up guard
    if (b.directManagerId && typeof b.directManagerId === 'string' && b.directManagerId !== p.id) {
      let cursor: string | null = b.directManagerId
      const seen = new Set<string>([p.id])
      let depth = 0
      let cycle = false
      while (cursor && depth < 100) {
        if (seen.has(cursor)) { cycle = true; break }
        seen.add(cursor)
        const row = await db.personnel.findUnique({ where: { id: cursor }, select: { directManagerId: true } })
        cursor = row?.directManagerId ?? null
        depth++
      }
      if (cycle) {
        await db.personnel.delete({ where: { id: p.id } })
        throw new ApiError(400, 'زنجیرهٔ مدیر مستقیم حلقه می‌سازد — این انتخاب مجاز نیست')
      }
      await db.personnel.update({ where: { id: p.id }, data: { directManagerId: b.directManagerId } })
    }
    // Phase 2 S3 review fix 1: the initial default shift gets a DATED history
    // row (baseline) — effective today, or the explicitly passed day marker —
    // so later changes never move the pre-effective-date past.
    if (p.defaultShiftId) {
      const effectiveFrom = parseDayParam(defaultShiftEffectiveFrom) ?? tehranTodayMarker()
      await recordDefaultShiftChange({ personId: p.id, shiftId: p.defaultShiftId, effectiveFrom, note: 'ایجاد پرسنل', previousShiftId: null })
    }
    // v1.3.0 (Phase 1): a new personnel member may match previously UNMATCHED
    // device punches (deviceUserId / personnelCode) — rematch them now.
    // v1.3.1 (fix 3): the acting admin is recorded in the AuditLog rows; a
    // rematch failure no longer hides behind a null (per-row failures are
    // reported and the rows stay UNMATCHED + recoverable).
    const rematch = await rematchRawPunches({ userId: ctx.user.id }).catch(() => null)
    await auditSensitive({
      userId: ctx.user.id, action: 'PERSONNEL_CREATE', entity: 'Personnel', entityId: p.id,
      new: { personnelCode: p.personnelCode, firstName: p.firstName, lastName: p.lastName, departmentId: p.departmentId },
      reason: 'ایجاد پرسنل',
    })
    return NextResponse.json({ personnel: p, ...(rematch ? { rematch } : {}) })
  } catch (err) {
    return fail(err)
  }
}
