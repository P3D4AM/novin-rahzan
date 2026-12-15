import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { PAYROLL_RULE_KEYS } from '@/lib/payroll'
import { seedPayrollYearRules } from '@/lib/payroll-seed'

/**
 * v1.9.3 (§7.1–7.3) — annual payroll rules (قوانین سالانه).
 * ADMIN-only (payroll data is sensitive). Every value carries its source,
 * fetched-at, status (DRAFT/APPROVED/REJECTED) and audit trail; the engine
 * consumes APPROVED rows only. Rules of one year never touch another year.
 *
 * GET   ?jYear=1405            → registry + stored rows grouped by year
 * POST  { jYear, key, value, unit?, source?, note?, valueJson? } → upsert DRAFT
 * PUT   { id, action: 'approve' | 'reject' | 'revert' }          → status change
 * PUT   { id, value, source?, note?, valueJson? }                → edit (DRAFT only by default)
 * POST  { action: 'seed', jYear }  → seed DRAFT proposals from researched sources
 */
export async function GET(req: NextRequest) {
  try {
    (await requirePerm('payroll.manage_rules'))
    const jYear = Number(req.nextUrl.searchParams.get('jYear') || 0)
    const rows = await db.payrollYearRule.findMany({
      where: jYear ? { jYear } : undefined,
      orderBy: [{ jYear: 'desc' }, { key: 'asc' }],
    })
    return NextResponse.json({ registry: PAYROLL_RULE_KEYS, rules: rows })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = (await requirePerm('payroll.manage_rules')).user
    const b = await req.json()

    // seed DRAFT proposals for a year (only missing keys; never overwrites)
    if (b.action === 'seed') {
      const jYear = Number(b.jYear)
      if (!Number.isInteger(jYear) || jYear < 1300 || jYear > 1500) throw new ApiError(400, 'سال نامعتبر است')
      const r = await seedPayrollYearRules(jYear, db)
      await db.auditLog.create({
        data: { userId: user.id, action: 'PAYROLL_RULE_SEED', entity: 'PayrollYearRule', details: JSON.stringify({ jYear, created: r.created }) },
      })
      return NextResponse.json({ ...r })
    }

    if (!b.jYear || !b.key) throw new ApiError(400, 'سال و کلید قانون الزامی است')
    const def = PAYROLL_RULE_KEYS.find((k) => k.key === b.key)
    if (!def) throw new ApiError(400, 'کلید قانون ناشناخته است — از فهرست رجیستری انتخاب کنید')
    let value: number | null = null
    if (b.value !== null && b.value !== undefined && b.value !== '') {
      const n = Number(b.value)
      if (!Number.isFinite(n) || n < 0) throw new ApiError(400, 'مقدار باید عدد نامنفی باشد (یا خالی = نامشخص)')
      value = n
    }
    let valueJson: string | null = null
    if (b.valueJson !== undefined && b.valueJson !== null) {
      if (typeof b.valueJson === 'string') {
        try {
          JSON.parse(b.valueJson)
          valueJson = b.valueJson
        } catch {
          throw new ApiError(400, 'ساختار JSON نامعتبر است')
        }
      } else {
        valueJson = JSON.stringify(b.valueJson)
      }
    }
    const row = await db.payrollYearRule.upsert({
      where: { jYear_key: { jYear: Number(b.jYear), key: String(b.key) } },
      create: {
        jYear: Number(b.jYear),
        key: String(b.key),
        value,
        unit: def.unit,
        valueJson,
        source: b.source ? String(b.source) : null,
        fetchedAt: new Date(),
        status: 'DRAFT',
        note: b.note ? String(b.note) : null,
        editedBy: user.username,
        editedAt: new Date(),
      },
      update: {
        value,
        valueJson,
        source: b.source !== undefined ? (b.source ? String(b.source) : null) : undefined,
        note: b.note !== undefined ? (b.note ? String(b.note) : null) : undefined,
        // an edit after approval puts the row back to DRAFT (re-review)
        status: 'DRAFT',
        // v1.10.1 (final-audit §9-R2): a RE-ENTERED value gets a fresh
        // retrieval date — "fetchedAt" must not go stale relative to the
        // data it describes.
        fetchedAt: new Date(),
        editedBy: user.username,
        editedAt: new Date(),
      },
    })
    await db.auditLog.create({
      data: { userId: user.id, action: 'PAYROLL_RULE_UPSERT', entity: 'PayrollYearRule', entityId: row.id, details: JSON.stringify({ jYear: row.jYear, key: row.key, value: row.value, status: row.status }) },
    })
    return NextResponse.json({ rule: row })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = (await requirePerm('payroll.manage_rules')).user
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
    const row = await db.payrollYearRule.findUnique({ where: { id: b.id } })
    if (!row) throw new ApiError(404, 'قانون یافت نشد')

    if (b.action === 'approve' || b.action === 'reject' || b.action === 'revert') {
      // v1.10.1 (final-audit §9-R1): an APPROVE requires a NON-EMPTY source —
      // the mission demands every annual figure be traceable to an official
      // source (وزارت تعاون/تأمین اجتماعی/مالیاتی); an unsourced number can be
      // REJECTED or kept DRAFT, but never becomes a "legal" APPROVED value.
      if (b.action === 'approve' && !(row.source ?? '').trim()) {
        throw new ApiError(400, 'تأیید قانون بدون ذکر منبع مجاز نیست — نشانی منبع رسمی را در فیلد «منبع» وارد کنید')
      }
      const status = b.action === 'approve' ? 'APPROVED' : b.action === 'reject' ? 'REJECTED' : 'DRAFT'
      const updated = await db.payrollYearRule.update({
        where: { id: b.id },
        data: { status, editedBy: user.username, editedAt: new Date() },
      })
      await db.auditLog.create({
        data: { userId: user.id, action: 'PAYROLL_RULE_STATUS', entity: 'PayrollYearRule', entityId: b.id, details: JSON.stringify({ from: row.status, to: status }) },
      })
      return NextResponse.json({ rule: updated })
    }

    throw new ApiError(400, 'اکشن نامعتبر — approve | reject | revert')
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = (await requirePerm('payroll.manage_rules')).user
    const id = req.nextUrl.searchParams.get('id') || ''
    const row = await db.payrollYearRule.findUnique({ where: { id } })
    if (!row) throw new ApiError(404, 'قانون یافت نشد')
    await db.payrollYearRule.delete({ where: { id } })
    await db.auditLog.create({
      data: { userId: user.id, action: 'PAYROLL_RULE_DELETE', entity: 'PayrollYearRule', entityId: id, details: JSON.stringify({ jYear: row.jYear, key: row.key }) },
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
