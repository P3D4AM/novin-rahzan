import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, auditSensitive, ALL_PERMISSION_KEYS, PERMISSIONS, PERMISSION_MODULES, PERMISSION_ACTIONS, SYSTEM_ROLES } from '@/lib/rbac'

/**
 * v1.10.0 (§2) — custom roles + permission matrix + org scope management.
 *
 *   GET                    → roles (+ user counts) + the permission registry
 *   POST  { slug?, name, description, permissions[], scopeType, scopeDepartmentIds[] }
 *   PUT   { id, name?, description?, permissions?, scopeType?, scopeDepartmentIds?, active? }
 *   DELETE ?id=            → only when NO user carries the slug (system roles
 *                            are undeletable; SUPER_ADMIN undeletable always)
 *
 * Every mutation is audited (old→new permission sets included). The four
 * SYSTEM roles keep their slugs; their permission sets stay EDITABLE except
 * SUPER_ADMIN ("*" — hard-guarded).
 */
const SCOPE_TYPES = ['ALL', 'SELF', 'DEPARTMENTS', 'MANAGED'] as const

function validPermList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const list = raw.map(String)
  for (const p of list) {
    if (p === '*') return null // "*" only via SUPER_ADMIN system role
    if (!ALL_PERMISSION_KEYS.includes(p)) return null
  }
  return [...new Set(list)]
}

function parseDeptIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.map(String).filter(Boolean)
}

export async function GET() {
  try {
    await requirePerm('users.roles')
    const roles = await db.role.findMany({ orderBy: { createdAt: 'asc' } })
    const users = await db.user.groupBy({ by: ['role'], _count: { _all: true } })
    const counts = new Map(users.map((u) => [u.role, u._count._all]))
    return NextResponse.json({
      roles: roles.map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        description: r.description,
        permissions: JSON.parse(r.permissionsJson || '[]'),
        isSystem: r.isSystem,
        scopeType: r.scopeType,
        scopeDepartmentIds: JSON.parse(r.scopeDepartmentIds || '[]'),
        active: r.active,
        userCount: counts.get(r.slug) ?? 0,
      })),
      registry: { permissions: PERMISSIONS, modules: PERMISSION_MODULES, actions: PERMISSION_ACTIONS },
    })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('users.roles')
    const b = await req.json()
    if (!b.name || typeof b.name !== 'string') throw new ApiError(400, 'نام نقش الزامی است')
    const perms = validPermList(b.permissions)
    if (!perms) throw new ApiError(400, 'فهرست مجوزها نامعتبر است (کلیدهای مجاز از رجیستری؛ «*» فقط برای مدیر ارشد)')
    const scopeType = (SCOPE_TYPES as readonly string[]).includes(b.scopeType) ? b.scopeType : 'SELF'
    if (scopeType === 'DEPARTMENTS') {
      const depts = parseDeptIds(b.scopeDepartmentIds)
      if (!depts.length) throw new ApiError(400, 'برای دامنهٔ بخش‌ها باید دست‌کم یک بخش انتخاب شود')
      for (const d of depts) {
        if (!await db.department.findUnique({ where: { id: d } })) throw new ApiError(400, 'بخش انتخاب‌شده وجود ندارد')
      }
    }
    // slug: explicit or derived from the name; must not collide with system slugs
    let slug = String(b.slug || '').trim()
    if (!slug) {
      slug = 'role-' + Math.random().toString(36).slice(2, 8)
    }
    if (!/^[A-Za-z0-9_-]{2,40}$/.test(slug)) throw new ApiError(400, 'شناسهٔ نقش باید ۲ تا ۴۰ نویسهٔ انگلیسی/عدد/خط تیره باشد')
    if (SYSTEM_ROLES.some((r) => r.slug === slug)) throw new ApiError(400, 'این شناسهٔ نقش سیستمی است و قابل استفاده مجدد نیست')
    if (await db.role.findUnique({ where: { slug } })) throw new ApiError(400, 'این شناسهٔ نقش قبلاً ثبت شده است')
    const created = await db.role.create({
      data: {
        slug,
        name: b.name,
        description: b.description || null,
        permissionsJson: JSON.stringify(perms),
        isSystem: false,
        scopeType,
        scopeDepartmentIds: JSON.stringify(scopeType === 'DEPARTMENTS' ? parseDeptIds(b.scopeDepartmentIds) : []),
        active: true,
      },
    })
    await auditSensitive({
      userId: ctx.user.id, action: 'ROLE_CREATE', entity: 'Role', entityId: created.id,
      new: { slug, name: b.name, permissions: perms, scopeType },
      reason: 'ایجاد نقش سفارشی',
    })
    return NextResponse.json({ role: created })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('users.roles')
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه لازم است')
    const role = await db.role.findUnique({ where: { id: b.id } })
    if (!role) throw new ApiError(404, 'نقش یافت نشد')
    // SUPER_ADMIN system role: completely locked
    if (role.slug === 'SUPER_ADMIN') throw new ApiError(400, 'نقش مدیر ارشد سیستمی است و قابل ویرایش نیست')
    const data: Record<string, unknown> = {}
    if (b.name !== undefined) {
      if (!String(b.name).trim()) throw new ApiError(400, 'نام نقش نمی‌تواند خالی باشد')
      data.name = String(b.name).trim()
    }
    if (b.description !== undefined) data.description = b.description || null
    if (b.permissions !== undefined) {
      const perms = validPermList(b.permissions)
      if (!perms) throw new ApiError(400, 'فهرست مجوزها نامعتبر است (کلیدهای مجاز از رجیستری؛ «*» فقط برای مدیر ارشد)')
      // a system role must keep minimal sanity: it cannot lose permissions that
      // would lock out every admin from role management (users.roles)
      if (role.isSystem && role.slug === 'ADMIN' && !perms.includes('users.roles')) {
        throw new ApiError(400, 'نقش سیستمی «مدیر» نمی‌تواند مجوز مدیریت نقش‌ها را از دست بدهد')
      }
      data.permissionsJson = JSON.stringify(perms)
    }
    if (b.scopeType !== undefined) {
      if (!(SCOPE_TYPES as readonly string[]).includes(b.scopeType)) throw new ApiError(400, 'نوع دامنه نامعتبر است')
      if (role.slug === 'SUPER_ADMIN') throw new ApiError(400, 'نقش مدیر ارشد سیستمی است و قابل ویرایش نیست')
      data.scopeType = b.scopeType
    }
    if (b.scopeDepartmentIds !== undefined) {
      const depts = parseDeptIds(b.scopeDepartmentIds)
      if (b.scopeType === 'DEPARTMENTS' && !depts.length) throw new ApiError(400, 'برای دامنهٔ بخش‌ها باید دست‌کم یک بخش انتخاب شود')
      data.scopeDepartmentIds = JSON.stringify(depts)
    }
    if (b.active !== undefined) {
      if (role.isSystem && b.active === false) throw new ApiError(400, 'نقش‌های سیستمی را نمی‌توان غیرفعال کرد')
      data.active = !!b.active
    }
    const updated = await db.role.update({ where: { id: b.id }, data })
    await auditSensitive({
      userId: ctx.user.id, action: 'ROLE_UPDATE', entity: 'Role', entityId: b.id,
      old: { slug: role.slug, permissions: JSON.parse(role.permissionsJson || '[]'), scopeType: role.scopeType, active: role.active },
      new: { permissions: JSON.parse(updated.permissionsJson || '[]'), scopeType: updated.scopeType, active: updated.active, name: updated.name },
      reason: 'ویرایش نقش/مجوزها — اثر آن بلافاصله روی همهٔ کاربران این نقش اعمال می‌شود',
    })
    return NextResponse.json({ role: updated })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await requirePerm('users.roles')
    const id = req.nextUrl.searchParams.get('id') || ''
    const role = await db.role.findUnique({ where: { id } })
    if (!role) throw new ApiError(404, 'نقش یافت نشد')
    if (role.isSystem) throw new ApiError(400, 'نقش‌های سیستمی حذف نمی‌شوند')
    const inUse = await db.user.count({ where: { role: role.slug } })
    if (inUse > 0) throw new ApiError(400, `این نقش به ${inUse} کاربر داده شده است — ابتدا نقش کاربران را تغییر دهید`)
    await db.role.delete({ where: { id } })
    await auditSensitive({
      userId: ctx.user.id, action: 'ROLE_DELETE', entity: 'Role', entityId: id,
      old: { slug: role.slug, permissions: JSON.parse(role.permissionsJson || '[]') },
      reason: 'حذف نقش سفارشی (بدون کاربر)',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
