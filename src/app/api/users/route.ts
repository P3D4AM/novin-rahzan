import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError, hashPassword } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, can, auditSensitive, ALL_PERMISSION_KEYS } from '@/lib/rbac'

/**
 * v1.10.0 (§2) — user management with row-level SUPER_ADMIN protection + audit.
 *
 * SECURITY FIXES over v1.9.3 (which had NONE of these):
 *   * an ADMIN can no longer create/edit/delete SUPER_ADMIN accounts (that
 *     was silent privilege escalation — see docs/AUDIT-v1.10.0.md A5);
 *   * nobody can deactivate or delete THEMSELVES;
 *   * assigning the SUPER_ADMIN role requires BEING SUPER_ADMIN;
 *   * every create/edit/delete writes an AuditLog row with old→new values.
 *
 * v1.10.1 (final-audit §6):
 *   * the audit log block is now gated by its OWN permission (`audit.view`)
 *     instead of riding on `users.view` (the registry key finally means
 *     something server-side);
 *   * LAST-SUPER-ADMIN PROTECTION extended to demotion: a SUPER_ADMIN can no
 *     longer switch their own (or the last remaining) SUPER_ADMIN role to a
 *     lower rank — that path used to leave the system with zero super admins
 *     and NO way back (system roles are locked; creating/editing a SUPER_ADMIN
 *     account requires being one).
 */
const RANKISH = new Set(['SUPER_ADMIN', 'ADMIN', 'APPROVER', 'EMPLOYEE'])

function isSuperRole(role: string) {
  return role === 'SUPER_ADMIN'
}

async function roleSlugExists(slug: string): Promise<boolean> {
  return !!(await db.role.findUnique({ where: { slug } }))
}

/** v1.10.1: number of ACTIVE SUPER_ADMIN accounts (the lockout-guard basis). */
async function activeSuperCount(): Promise<number> {
  return db.user.count({ where: { role: 'SUPER_ADMIN', active: true } })
}

export async function GET() {
  try {
    const ctx = await requirePerm('users.view')
    const users = await db.user.findMany({
      select: { id: true, username: true, role: true, fullName: true, active: true, personnelId: true, createdAt: true, phone: true },
      orderBy: { username: 'asc' },
    })
    // v1.10.1 (§6): the audit trail rides on its OWN permission — users.view
    // alone no longer discloses the full sensitive audit history.
    const logs = can(ctx, 'audit.view')
      ? await db.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 100 })
      : []
    return NextResponse.json({ users, logs, canViewAudit: can(ctx, 'audit.view'), actingRole: ctx.roleSlug })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('users.create')
    const b = await req.json()
    if (!b.username || !b.password || !b.role) throw new ApiError(400, 'نام کاربری، رمز و نقش الزامی است')
    if (!await roleSlugExists(String(b.role))) throw new ApiError(400, 'نقش انتخاب‌شده وجود ندارد')
    // SUPER_ADMIN accounts can only be created BY a SUPER_ADMIN
    if (isSuperRole(String(b.role)) && ctx.roleSlug !== 'SUPER_ADMIN') {
      throw new ApiError(403, 'فقط مدیر ارشد می‌تواند کاربر مدیر ارشد بسازد')
    }
    const dup = await db.user.findUnique({ where: { username: b.username } })
    if (dup) throw new ApiError(400, 'نام کاربری تکراری است')
    const user = await db.user.create({
      data: {
        username: b.username, passwordHash: hashPassword(b.password), role: b.role,
        fullName: b.fullName || b.username, personnelId: b.personnelId || null,
        phone: b.phone || null, active: true,
      },
      select: { id: true, username: true, role: true, fullName: true, active: true, personnelId: true },
    })
    await auditSensitive({
      userId: ctx.user.id, action: 'USER_CREATE', entity: 'User', entityId: user.id,
      new: { username: b.username, role: b.role, fullName: b.fullName, personnelId: b.personnelId || null },
      reason: 'ایجاد کاربر',
    })
    return NextResponse.json({ user })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('users.edit')
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه لازم است')
    const target = await db.user.findUnique({ where: { id: b.id } })
    if (!target) throw new ApiError(404, 'کاربر یافت نشد')
    // row-level protection: touching a SUPER_ADMIN account requires being one
    if (isSuperRole(target.role) && ctx.roleSlug !== 'SUPER_ADMIN') {
      throw new ApiError(403, 'حساب مدیر ارشد فقط توسط مدیر ارشد قابل ویرایش است')
    }
    // nobody edits themselves into SUPER_ADMIN unless they already are one
    if (b.role && isSuperRole(String(b.role)) && ctx.roleSlug !== 'SUPER_ADMIN') {
      throw new ApiError(403, 'فقط مدیر ارشد می‌تواند نقش مدیر ارشد بدهد')
    }
    // nobody deactivates/deletes THEMSELVES (locked-out-admin protection)
    if (b.active === false && b.id === ctx.user.id) {
      throw new ApiError(400, 'نمی‌توانید حساب خودتان را غیرفعال کنید')
    }
    if (b.role && String(b.role) !== target.role && !await roleSlugExists(String(b.role))) {
      throw new ApiError(400, 'نقش انتخاب‌شده وجود ندارد')
    }
    // v1.10.1 (final-audit §6): LAST-SUPER-ADMIN DEMOTION GUARD — switching
    // the role of the final active SUPER_ADMIN (including your own) to any
    // lower rank is rejected; otherwise the system ends with zero super
    // admins and no way back (system roles are locked; creating/editing a
    // SUPER_ADMIN account requires being one).
    if (
      isSuperRole(target.role) && b.role && !isSuperRole(String(b.role)) &&
      target.active && (await activeSuperCount()) <= 1
    ) {
      throw new ApiError(400, 'آخرین مدیر ارشد فعال نمی‌تواند به نقش پایین‌تر تنزل یابد — ابتدا یک مدیر ارشد دیگر بسازید')
    }
    // v1.10.1: deactivating the last active SUPER_ADMIN is equally final.
    if (
      isSuperRole(target.role) && b.active === false && target.active &&
      (await activeSuperCount()) <= 1
    ) {
      throw new ApiError(400, 'آخرین مدیر ارشد فعال را نمی‌توان غیرفعال کرد')
    }
    const data: Record<string, unknown> = {}
    if (b.password) data.passwordHash = hashPassword(b.password)
    if (b.role) data.role = b.role
    if (b.fullName) data.fullName = b.fullName
    if (b.phone !== undefined) data.phone = b.phone || null
    if (b.personnelId !== undefined) data.personnelId = b.personnelId || null
    if (b.active !== undefined) data.active = !!b.active
    const user = await db.user.update({
      where: { id: b.id }, data,
      select: { id: true, username: true, role: true, fullName: true, active: true, personnelId: true },
    })
    await auditSensitive({
      userId: ctx.user.id, action: 'USER_UPDATE', entity: 'User', entityId: b.id,
      old: { username: target.username, role: target.role, fullName: target.fullName, active: target.active, personnelId: target.personnelId },
      new: { role: user.role, fullName: user.fullName, active: user.active, personnelId: user.personnelId, password: b.password ? '(changed)' : undefined },
      reason: 'ویرایش کاربر',
    })
    return NextResponse.json({ user })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await requirePerm('users.delete')
    const id = req.nextUrl.searchParams.get('id') || ''
    if (id === ctx.user.id) throw new ApiError(400, 'نمی‌توانید خودتان را حذف کنید')
    const target = await db.user.findUnique({ where: { id } })
    if (!target) throw new ApiError(404, 'کاربر یافت نشد')
    // v1.10.0: deleting a SUPER_ADMIN requires being one
    if (isSuperRole(target.role) && ctx.roleSlug !== 'SUPER_ADMIN') {
      throw new ApiError(403, 'حساب مدیر ارشد فقط توسط مدیر ارشد قابل حذف است')
    }
    // v1.10.1 (final-audit §6): deleting the LAST ACTIVE super admin is
    // rejected — same lockout class as self-demotion.
    if (isSuperRole(target.role) && target.active && (await activeSuperCount()) <= 1) {
      throw new ApiError(400, 'آخرین مدیر ارشد فعال حذف نمی‌شود — ابتدا یک مدیر ارشد دیگر بسازید')
    }
    await db.session.deleteMany({ where: { userId: id } })
    await db.user.delete({ where: { id } })
    await auditSensitive({
      userId: ctx.user.id, action: 'USER_DELETE', entity: 'User', entityId: id,
      old: { username: target.username, role: target.role },
      reason: 'حذف کاربر',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
