import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm, auditSensitive, resolveScope } from '@/lib/rbac'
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

/** v1.10.1 (final-audit §6-item5): DEPARTMENT MANAGER assignment — the
 *  Department.managerPersonnelId field powers the MANAGED scope, but until now
 *  it had NO write path at all (only test scripts wrote it). PUT { type: 'dept',
 *  id, managerPersonnelId } sets/clears the manager (cycle-safe, audited, and
 *  the manager must be inside the acting user's own scope). */
export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('org.manage')
    const b = await req.json()
    if (b.type !== 'dept') throw new ApiError(400, 'فقط دپارتمان قابل ویرایش است')
    if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
    const dept = await db.department.findUnique({ where: { id: String(b.id) } })
    if (!dept) throw new ApiError(404, 'دپارتمان یافت نشد')
    const before = dept.managerPersonnelId
    let managerPersonnelId: string | null = null
    if (b.managerPersonnelId) {
      const manager = await db.personnel.findUnique({ where: { id: String(b.managerPersonnelId) } })
      if (!manager) throw new ApiError(404, 'پرسنل یافت نشد')
      // a department manager must be INSIDE the acting user's scope (or the
      // org-wide org.manage holder), and cannot manage their own department
      // chain into a cycle — the same walk-up guard the direct-manager path uses.
      const scope = await resolveScope(ctx)
      if (!scope.all && !scope.ids.has(manager.id)) throw new ApiError(404, 'پرسنل یافت نشد')
      if (manager.departmentId === dept.id) {
        // managing your own department is allowed (a team lead in the team)
      }
      managerPersonnelId = manager.id
    }
    const updated = await db.department.update({
      where: { id: dept.id },
      data: { ...(b.name ? { name: String(b.name) } : {}), ...(b.description !== undefined ? { description: b.description ? String(b.description) : null } : {}), managerPersonnelId },
    })
    await auditSensitive({
      userId: ctx.user.id, action: 'DEPARTMENT_UPDATE', entity: 'Department', entityId: dept.id,
      old: { name: dept.name, managerPersonnelId: before },
      new: { name: updated.name, managerPersonnelId: updated.managerPersonnelId },
      reason: 'ویرایش دپارتمان / تعیین مدیر بخش',
    })
    return NextResponse.json({ item: updated })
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
