import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'

/** Shared minimal shape of the three org tables (the union of the concrete
 * Prisma delegates is not callable; behavior is unchanged by this cast). */
interface OrgModel {
  findMany: (args: { orderBy: { name: 'asc' } }) => Promise<Array<Record<string, unknown>>>
  create: (args: { data: { name: string; description?: string } }) => Promise<Record<string, unknown>>
  delete: (args: { where: { id: string } }) => Promise<unknown>
}

const TABLES: Record<string, { model: OrgModel; label: string }> = {
  dept: { model: db.department as unknown as OrgModel, label: 'دپارتمان' },
  job: { model: db.jobTitle as unknown as OrgModel, label: 'عنوان شغلی' },
  emptype: { model: db.employmentType as unknown as OrgModel, label: 'نوع استخدام' }
}

export async function GET(req: NextRequest) {
  try {
    (await requirePerm('org.view'))
    const type = req.nextUrl.searchParams.get('type') || 'dept'
    const t = TABLES[type]
    if (!t) throw new ApiError(400, 'نوع نامعتبر')
    const items = await t.model.findMany({ orderBy: { name: 'asc' } })
    return NextResponse.json({ items })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    (await requirePerm('org.manage'))
    const { type, name, description } = await req.json()
    const t = TABLES[type]
    if (!t || !name) throw new ApiError(400, 'نام الزامی است')
    const item = await t.model.create({ data: { name, ...(description ? { description } : {}) } })
    return NextResponse.json({ item })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    (await requirePerm('org.manage'))
    const sp = req.nextUrl.searchParams
    const type = sp.get('type') || ''
    const id = sp.get('id') || ''
    const t = TABLES[type]
    if (!t || !id) throw new ApiError(400, 'پارامتر نامعتبر')
    await t.model.delete({ where: { id } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
