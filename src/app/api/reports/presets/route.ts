import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'

/**
 * v1.9.3 (§8) — saved report presets (گزارش‌های پرکاربرد).
 * Per-user: everyone sees and manages only their own presets.
 *
 * GET                     → my presets
 * POST  { name, type, filters }  → save
 * DELETE ?id=             → remove
 */
export async function GET() {
  try {
    const user = (await requirePerm('reports.manage_presets')).user
    const items = await db.reportPreset.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
    })
    return NextResponse.json({ items })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = (await requirePerm('reports.manage_presets')).user
    const b = await req.json()
    if (!b.name || !String(b.name).trim()) throw new ApiError(400, 'نام پیش‌تنظیم الزامی است')
    const type = ['attendance', 'workday', 'payroll'].includes(b.type) ? b.type : 'attendance'
    const filters = JSON.stringify(b.filters ?? {})
    const item = await db.reportPreset.create({
      data: { userId: user.id, name: String(b.name).trim(), type, filtersJson: filters },
    })
    return NextResponse.json({ item })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = (await requirePerm('reports.manage_presets')).user
    const id = req.nextUrl.searchParams.get('id') || ''
    const item = await db.reportPreset.findUnique({ where: { id } })
    if (!item) throw new ApiError(404, 'پیش‌تنظیم یافت نشد')
    if (item.userId !== user.id) throw new ApiError(403, 'این پیش‌تنظیم متعلق به شما نیست')
    await db.reportPreset.delete({ where: { id } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
