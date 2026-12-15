import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm, resolveScope } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { parseInstantParam, parseDayParam } from '@/lib/time'

/**
 * v1.9.3 (§7.4) — effective-dated per-employee salary profiles.
 * A mid-year change creates a NEW row effective from its date; the previous
 * row is closed (effectiveTo) — history is never rewritten, so past payroll
 * periods keep resolving the profile AS OF their time.
 *
 * GET   ?personnelId=  → that person's profile history (current first)
 * POST  { personnelId, effectiveFrom, ...fields } → new profile (closes the previous)
 * PUT   { id, ...fields } → edit a profile that no FINALIZED line references
 * DELETE ?id= → remove a profile nothing references (guarded)
 *
 * v1.10.1 (final-audit §6): ORG SCOPE enforced — a scoped profile manager only
 * reads/writes profiles of people inside their scope (404-never-reveal; a
 * salary profile is as sensitive as a payslip).
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requirePerm('payroll.manage_profiles')
    const scope = await resolveScope(ctx)
    const personnelId = req.nextUrl.searchParams.get('personnelId') || ''
    if (personnelId && !scope.all && !scope.ids.has(personnelId)) {
      throw new ApiError(404, 'پرسنل یافت نشد')
    }
    const where = personnelId ? { personnelId } : scope.all ? undefined : { personnelId: { in: [...scope.ids] } }
    const profiles = await db.salaryProfile.findMany({
      where,
      orderBy: [{ personnelId: 'asc' }, { effectiveFrom: 'desc' }],
    })
    return NextResponse.json({ profiles, scopeLimited: !scope.all })
  } catch (err) {
    return fail(err)
  }
}

const NUM_FIELDS = [
  'baseSalaryMonthly',
  'housingAllowance',
  'foodAllowance',
  'childAllowance',
  'childCount',
  'baseSeniority',
  'otFixedHourly',
] as const
const FLOAT_FIELDS = ['otWageMultiplier'] as const
const STR_FIELDS = [
  'contractType',
  'insuranceStatus',
  'taxStatus',
  'paymentMethod',
  'bankAccount',
  'note',
  'otPayMethod',
] as const

function validateBody(b: Record<string, unknown>) {
  const data: Record<string, unknown> = {}
  for (const f of NUM_FIELDS) {
    if (b[f] !== undefined) {
      const n = Number(b[f])
      if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `مقدار ${f} باید عدد نامنفی باشد`)
      data[f] = Math.round(n)
    }
  }
  for (const f of FLOAT_FIELDS) {
    if (b[f] !== undefined) {
      const n = Number(b[f])
      if (!Number.isFinite(n) || n <= 0) throw new ApiError(400, `مقدار ${f} باید عدد مثبت باشد`)
      data[f] = n
    }
  }
  for (const f of STR_FIELDS) {
    if (b[f] !== undefined) data[f] = b[f] === null ? null : String(b[f])
  }
  if (b.dailyWage !== undefined) {
    if (b.dailyWage === null || b.dailyWage === '') data.dailyWage = null
    else {
      const n = Number(b.dailyWage)
      if (!Number.isFinite(n) || n < 0) throw new ApiError(400, 'مزد روزانه باید عدد نامنفی باشد')
      data.dailyWage = Math.round(n)
    }
  }
  for (const jsonField of ['otherAllowancesJson', 'otherDeductionsJson'] as const) {
    if (b[jsonField] !== undefined) {
      if (b[jsonField] === null || b[jsonField] === '') data[jsonField] = null
      else {
        const v = typeof b[jsonField] === 'string' ? b[jsonField] : JSON.stringify(b[jsonField])
        try {
          const parsed = JSON.parse(v)
          if (!Array.isArray(parsed)) throw new Error('not array')
          data[jsonField] = v
        } catch {
          throw new ApiError(400, `ساختار ${jsonField} باید آرایهٔ JSON باشد`)
        }
      }
    }
  }
  for (const dtField of ['contractStart', 'contractEnd'] as const) {
    if (b[dtField] !== undefined) {
      data[dtField] = b[dtField] ? parseInstantParam(String(b[dtField])) ?? parseDayParam(String(b[dtField])) : null
    }
  }
  return data
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('payroll.manage_profiles')
    const user = ctx.user
    const b = await req.json()
    if (!b.personnelId) throw new ApiError(400, 'شناسه پرسنل الزامی است')
    const person = await db.personnel.findUnique({ where: { id: b.personnelId } })
    if (!person) throw new ApiError(404, 'پرسنل یافت نشد')
    // v1.10.1 (§6): the target person must be inside the acting scope.
    {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(b.personnelId)) throw new ApiError(404, 'پرسنل یافت نشد')
    }
    const effectiveFrom = parseDayParam(String(b.effectiveFrom ?? ''))
    if (!effectiveFrom) throw new ApiError(400, 'تاریخ اعتبار (YYYY-MM-DD) الزامی است')

    const data = validateBody(b)
    // close the previous current profile the day before + create the new one
    const profile = await db.$transaction(async (tx) => {
      const prev = await tx.salaryProfile.findFirst({
        where: { personnelId: b.personnelId, effectiveTo: null },
        orderBy: { effectiveFrom: 'desc' },
      })
      if (prev) {
        if (prev.effectiveFrom >= effectiveFrom) {
          throw new ApiError(400, 'تاریخ اعتبار جدید باید بعد از تاریخ اعتبار پروفایل فعلی باشد')
        }
        await tx.salaryProfile.update({
          where: { id: prev.id },
          data: { effectiveTo: new Date(effectiveFrom.getTime() - 86400000) },
        })
      }
      return tx.salaryProfile.create({
        data: {
          personnelId: b.personnelId,
          effectiveFrom,
          ...data,
          changedBy: user.username,
        },
      })
    })
    await db.auditLog.create({
      data: { userId: user.id, action: 'SALARY_PROFILE_CREATE', entity: 'SalaryProfile', entityId: profile.id, details: JSON.stringify({ personnelId: b.personnelId, effectiveFrom: effectiveFrom.toISOString() }) },
    })
    return NextResponse.json({ profile })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('payroll.manage_profiles')
    const user = ctx.user
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
    const existing = await db.salaryProfile.findUnique({ where: { id: b.id } })
    if (!existing) throw new ApiError(404, 'پروفایل یافت نشد')
    // v1.10.1 (§6): the profile's person must be inside the acting scope.
    {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(existing.personnelId)) throw new ApiError(404, 'پروفایل یافت نشد')
    }
    // a profile referenced by a FINALIZED run must not be silently edited —
    // the frozen lines keep their snapshot anyway, but flag it as a new profile
    const ref = await db.payrollLine.findFirst({ where: { salaryProfileId: b.id }, include: { run: { select: { status: true } } } })
    if (ref?.run.status === 'FINALIZED') {
      throw new ApiError(400, 'این پروفایل در دورهٔ نهایی‌شده استفاده شده است — یک پروفایل جدید با تاریخ اعتبار جدید ثبت کنید')
    }
    const data = validateBody(b)
    const profile = await db.salaryProfile.update({
      where: { id: b.id },
      data: { ...data, changedBy: user.username },
    })
    await db.auditLog.create({
      data: { userId: user.id, action: 'SALARY_PROFILE_EDIT', entity: 'SalaryProfile', entityId: b.id },
    })
    return NextResponse.json({ profile })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await requirePerm('payroll.manage_profiles')
    const user = ctx.user
    const id = req.nextUrl.searchParams.get('id') || ''
    const existing = await db.salaryProfile.findUnique({ where: { id } })
    if (!existing) throw new ApiError(404, 'پروفایل یافت نشد')
    // v1.10.1 (§6): the profile's person must be inside the acting scope.
    {
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(existing.personnelId)) throw new ApiError(404, 'پروفایل یافت نشد')
    }
    const ref = await db.payrollLine.findFirst({ where: { salaryProfileId: id } })
    if (ref) throw new ApiError(400, 'این پروفایل در محاسبات حقوق استفاده شده و حذف نمی‌شود')
    await db.salaryProfile.delete({ where: { id } })
    await db.auditLog.create({ data: { userId: user.id, action: 'SALARY_PROFILE_DELETE', entity: 'SalaryProfile', entityId: id } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
