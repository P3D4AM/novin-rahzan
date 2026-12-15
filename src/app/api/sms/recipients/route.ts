import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, resolveScope, auditSensitive } from '@/lib/rbac'

/**
 * v1.10.0 (§6) — SMS RECIPIENTS ARE SYSTEM USERS (گیرندگان پیامک = کاربران سیستم).
 *
 *   GET                     → list recipients (with resolved user names)
 *   POST  { userId?, phones[], onIn, onOut, watchMode, watchIds[], note }
 *   PUT   { id, … }         → edit (link a user to legacy rows, phones, watch…)
 *   DELETE ?id=             → remove
 *
 * watchMode: SELF | ALL | DEPARTMENTS | PERSONS — whose punches notify.
 * RBAC interlock: a user whose role scope is DEPARTMENTS/MANAGED/SELF can
 * only watch INSIDE their scope (ALL collapses to their visible subset — the
 * manager-limited-subset rule, enforced server-side at write time AND at
 * enqueue time).
 */

const PHONE_RE = /^09\d{9}$/

function parsePhones(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || !raw.length) return null
  const phones = [...new Set(raw.map((p) => String(p).trim()))]
  if (!phones.length || phones.some((p) => !PHONE_RE.test(p))) return null
  return phones
}

function parseWatch(mode: string, raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.map(String).filter(Boolean)
}

export async function GET() {
  try {
    await requirePerm('sms.manage_recipients')
    const recipients = await db.smsRecipient.findMany({
      include: { user: { select: { id: true, username: true, fullName: true, personnelId: true } } },
      orderBy: { createdAt: 'asc' },
    })
    return NextResponse.json({
      recipients: recipients.map((r) => ({
        id: r.id,
        userId: r.userId,
        username: r.user?.username ?? null,
        fullName: r.user?.fullName ?? null,
        phones: JSON.parse(r.phonesJson || '[]'),
        onIn: r.onIn,
        onOut: r.onOut,
        enabled: r.enabled,
        watchMode: r.watchMode,
        watchIds: JSON.parse(r.watchJson || '[]'),
        note: r.note,
        legacy: r.legacy,
        createdAt: r.createdAt,
      })),
    })
  } catch (err) {
    return fail(err)
  }
}

/** Intersect the recipient's requested watch set with the recipient user's
 *  OWN RBAC visibility — a scoped user can never subscribe outside their scope. */
async function interlockWatch(watchMode: string, watchIds: string[], userId: string | null) {
  if (!userId) return { watchMode, watchIds } // legacy row without a user — kept as-is
  const user = await db.user.findUnique({ where: { id: userId } })
  if (!user) throw new ApiError(400, 'کاربر گیرنده یافت نشد')
  const { getAccess } = await import('@/lib/rbac')
  const ctx = await getAccess({ id: user.id, username: user.username, role: user.role as 'SUPER_ADMIN' | 'ADMIN' | 'APPROVER' | 'EMPLOYEE', fullName: user.fullName, personId: user.personnelId })
  if (ctx.scopeType === 'ALL') return { watchMode, watchIds }
  const scope = await resolveScope(ctx)
  const visible = [...scope.ids]
  if (watchMode === 'ALL') {
    // scoped user's "everyone" collapses to their own visible subset
    if (!visible.length) throw new ApiError(400, 'دامنهٔ سازمانی کاربر گیرنده خالی است — نمی‌تواند گیرنده باشد')
    return { watchMode: 'PERSONS', watchIds: visible }
  }
  if (watchMode === 'PERSONS') {
    const kept = watchIds.filter((id) => visible.includes(id))
    if (!kept.length) throw new ApiError(400, 'هیچ‌کدام از پرسنل انتخاب‌شده در دامنهٔ سازمانی کاربر گیرنده نیست')
    return { watchMode, watchIds: kept }
  }
  if (watchMode === 'DEPARTMENTS') {
    // keep only departments that have at least one visible member
    const kept: string[] = []
    for (const d of watchIds) {
      const members = await db.personnel.findMany({ where: { departmentId: d }, select: { id: true } })
      if (members.some((m) => visible.includes(m.id))) kept.push(d)
    }
    if (!kept.length) throw new ApiError(400, 'هیچ‌کدام از بخش‌های انتخاب‌شده در دامنهٔ سازمانی کاربر گیرنده نیست')
    return { watchMode, watchIds: kept }
  }
  return { watchMode, watchIds } // SELF — always within scope
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('sms.manage_recipients')
    const b = await req.json()
    // v1.10.1 (final-audit §5-item7): ROLE-BASED recipients — the task requires
    // recipients be selectable from users AND ROLES. A role selection expands
    // to ONE recipient row per ACTIVE user of that role (users who already have
    // a row are skipped, honestly counted). Each user then maintains their own
    // phone numbers; a row without phones simply sends nothing until filled.
    if (b.roleSlug) {
      const role = await db.role.findUnique({ where: { slug: String(b.roleSlug) } })
      if (!role) throw new ApiError(400, 'نقش انتخاب‌شده وجود ندارد')
      if (role.active === false) throw new ApiError(400, 'نقش غیرفعال نمی‌تواند گیرنده بسازد')
      const users = await db.user.findMany({ where: { role: role.slug, active: true } })
      if (!users.length) throw new ApiError(400, 'کاربر فعالی با این نقش نیست')
      const watchMode = ['SELF', 'ALL', 'DEPARTMENTS', 'PERSONS'].includes(b.watchMode) ? b.watchMode : 'SELF'
      const watchIds = parseWatch(watchMode, b.watchIds)
      const existing = await db.smsRecipient.findMany({ where: { userId: { in: users.map((u) => u.id) } }, select: { userId: true } })
      const taken = new Set(existing.map((r) => r.userId))
      const created: string[] = []
      let skippedScope = 0
      for (const u of users) {
        if (taken.has(u.id)) continue
        // one user with a too-narrow scope is SKIPPED (counted), never aborts
        // the whole role expansion
        let interlocked: { watchMode: string; watchIds: string[] }
        try {
          interlocked = await interlockWatch(watchMode, watchIds, u.id)
        } catch {
          skippedScope++
          continue
        }
        const row = await db.smsRecipient.create({
          data: {
            userId: u.id,
            phonesJson: '[]',
            onIn: b.onIn !== false,
            onOut: b.onOut !== false,
            enabled: b.enabled !== false,
            watchMode: interlocked.watchMode,
            watchJson: JSON.stringify(interlocked.watchIds),
            note: `نقش: ${role.name}${b.note ? ' — ' + String(b.note) : ''}`,
            legacy: false,
            createdBy: ctx.user.username,
          },
        })
        created.push(row.id)
      }
      await auditSensitive({
        userId: ctx.user.id, action: 'SMS_RECIPIENT_CREATE_ROLE', entity: 'SmsRecipient',
        new: { roleSlug: role.slug, users: users.length, created: created.length, skippedExisting: taken.size, skippedScope, watchMode },
        reason: 'ایجاد گیرندهٔ پیامک بر پایهٔ نقش',
      })
      return NextResponse.json({ ok: true, created: created.length, skippedExisting: users.length - created.length - skippedScope, skippedScope })
    }
    const phones = parsePhones(b.phones)
    if (!phones) throw new ApiError(400, 'حداقل یک شمارهٔ موبایل معتبر لازم است (09xxxxxxxxx)')
    const watchMode = ['SELF', 'ALL', 'DEPARTMENTS', 'PERSONS'].includes(b.watchMode) ? b.watchMode : 'SELF'
    const watchIds = parseWatch(watchMode, b.watchIds)
    if (watchMode === 'DEPARTMENTS' && !watchIds.length) throw new ApiError(400, 'برای دامنهٔ بخش‌ها باید دست‌کم یک بخش انتخاب شود')
    if (watchMode === 'PERSONS' && !watchIds.length) throw new ApiError(400, 'برای دامنهٔ اشخاص باید دست‌کم یک پرسنل انتخاب شود')
    const userId = b.userId || null
    if (userId) {
      const u = await db.user.findUnique({ where: { id: userId } })
      if (!u) throw new ApiError(400, 'کاربر گیرنده یافت نشد')
    }
    const interlocked = await interlockWatch(watchMode, watchIds, userId)
    const created = await db.smsRecipient.create({
      data: {
        userId,
        phonesJson: JSON.stringify(phones),
        onIn: b.onIn !== false,
        onOut: b.onOut !== false,
        enabled: b.enabled !== false,
        watchMode: interlocked.watchMode,
        watchJson: JSON.stringify(interlocked.watchIds),
        note: b.note || null,
        legacy: false,
        createdBy: ctx.user.username,
      },
    })
    await auditSensitive({
      userId: ctx.user.id, action: 'SMS_RECIPIENT_CREATE', entity: 'SmsRecipient', entityId: created.id,
      new: { userId, phones, watchMode: interlocked.watchMode, watchIds: interlocked.watchIds, onIn: created.onIn, onOut: created.onOut },
      reason: 'ایجاد گیرندهٔ پیامک',
    })
    return NextResponse.json({ recipient: created })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('sms.manage_recipients')
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
    const row = await db.smsRecipient.findUnique({ where: { id: b.id } })
    if (!row) throw new ApiError(404, 'گیرنده یافت نشد')
    const data: Record<string, unknown> = {}
    if (b.userId !== undefined) {
      if (b.userId) {
        const u = await db.user.findUnique({ where: { id: b.userId } })
        if (!u) throw new ApiError(400, 'کاربر گیرنده یافت نشد')
      }
      data.userId = b.userId || null
      data.legacy = false // linking a user to a legacy row upgrades it
    }
    if (b.phones !== undefined) {
      const phones = parsePhones(b.phones)
      if (!phones) throw new ApiError(400, 'حداقل یک شمارهٔ موبایل معتبر لازم است (09xxxxxxxxx)')
      data.phonesJson = JSON.stringify(phones)
    }
    if (b.onIn !== undefined) data.onIn = !!b.onIn
    if (b.onOut !== undefined) data.onOut = !!b.onOut
    if (b.enabled !== undefined) data.enabled = !!b.enabled
    if (b.note !== undefined) data.note = b.note || null
    if (b.watchMode !== undefined || b.watchIds !== undefined) {
      const watchMode = ['SELF', 'ALL', 'DEPARTMENTS', 'PERSONS'].includes(b.watchMode) ? b.watchMode : row.watchMode
      const watchIds = parseWatch(watchMode, b.watchIds ?? JSON.parse(row.watchJson || '[]'))
      if (watchMode === 'DEPARTMENTS' && !watchIds.length) throw new ApiError(400, 'برای دامنهٔ بخش‌ها باید دست‌کم یک بخش انتخاب شود')
      if (watchMode === 'PERSONS' && !watchIds.length) throw new ApiError(400, 'برای دامنهٔ اشخاص باید دست‌کم یک پرسنل انتخاب شود')
      const effectiveUserId = (b.userId !== undefined ? b.userId || null : row.userId)
      const interlocked = await interlockWatch(watchMode, watchIds, effectiveUserId)
      data.watchMode = interlocked.watchMode
      data.watchJson = JSON.stringify(interlocked.watchIds)
    }
    const updated = await db.smsRecipient.update({ where: { id: b.id }, data })
    await auditSensitive({
      userId: ctx.user.id, action: 'SMS_RECIPIENT_UPDATE', entity: 'SmsRecipient', entityId: b.id,
      old: { userId: row.userId, watchMode: row.watchMode, phones: JSON.parse(row.phonesJson || '[]'), enabled: row.enabled },
      new: { userId: updated.userId, watchMode: updated.watchMode, phones: JSON.parse(updated.phonesJson || '[]'), enabled: updated.enabled },
      reason: 'ویرایش گیرندهٔ پیامک',
    })
    return NextResponse.json({ recipient: updated })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await requirePerm('sms.manage_recipients')
    const id = req.nextUrl.searchParams.get('id') || ''
    const row = await db.smsRecipient.findUnique({ where: { id } })
    if (!row) throw new ApiError(404, 'گیرنده یافت نشد')
    await db.smsRecipient.delete({ where: { id } })
    await auditSensitive({
      userId: ctx.user.id, action: 'SMS_RECIPIENT_DELETE', entity: 'SmsRecipient', entityId: id,
      old: { userId: row.userId, phones: JSON.parse(row.phonesJson || '[]'), watchMode: row.watchMode },
      reason: 'حذف گیرندهٔ پیامک',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
