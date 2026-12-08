import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'

/**
 * v1.9.3 (§9.3) — SMS subscriptions: who receives IN/OUT notifications
 * about which employee. ADMIN manages; several phones per employee and one
 * phone watching several employees are both normal.
 *
 * GET                          → all subscriptions (with person names)
 * POST   { personnelId, targetPhone, onIn?, onOut?, enabled?, note? }
 * PUT    { id, ...patch }
 * DELETE ?id=
 */
export async function GET() {
  try {
    await requireRole('ADMIN')
    const items = await db.smsSubscription.findMany({
      include: { personnel: { select: { id: true, firstName: true, lastName: true, personnelCode: true } } },
      orderBy: [{ personnel: { personnelCode: 'asc' } }, { createdAt: 'asc' }],
    })
    return NextResponse.json({ items })
  } catch (err) {
    return fail(err)
  }
}

function validatePhone(v: unknown): string {
  const phone = String(v ?? '').trim()
  if (!/^09\d{9}$/.test(phone)) throw new ApiError(400, 'شماره موبایل معتبر نیست (09xxxxxxxxx)')
  return phone
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const b = await req.json()
    if (!b.personnelId) throw new ApiError(400, 'شناسه پرسنل الزامی است')
    const person = await db.personnel.findUnique({ where: { id: b.personnelId } })
    if (!person) throw new ApiError(404, 'پرسنل یافت نشد')
    const item = await db.smsSubscription.create({
      data: {
        personnelId: b.personnelId,
        targetPhone: validatePhone(b.targetPhone),
        onIn: b.onIn !== false,
        onOut: b.onOut !== false,
        enabled: b.enabled !== false,
        note: b.note ? String(b.note) : null,
      },
    })
    await db.auditLog.create({
      data: { userId: user.id, action: 'SMS_SUBSCRIPTION_CREATE', entity: 'SmsSubscription', entityId: item.id, details: JSON.stringify({ personnelId: b.personnelId }) },
    })
    return NextResponse.json({ item })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
    const existing = await db.smsSubscription.findUnique({ where: { id: b.id } })
    if (!existing) throw new ApiError(404, 'اشتراک یافت نشد')
    const item = await db.smsSubscription.update({
      where: { id: b.id },
      data: {
        ...(b.targetPhone !== undefined ? { targetPhone: validatePhone(b.targetPhone) } : {}),
        ...(b.onIn !== undefined ? { onIn: !!b.onIn } : {}),
        ...(b.onOut !== undefined ? { onOut: !!b.onOut } : {}),
        ...(b.enabled !== undefined ? { enabled: !!b.enabled } : {}),
        ...(b.note !== undefined ? { note: b.note ? String(b.note) : null } : {}),
      },
    })
    await db.auditLog.create({ data: { userId: user.id, action: 'SMS_SUBSCRIPTION_EDIT', entity: 'SmsSubscription', entityId: b.id } })
    return NextResponse.json({ item })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const id = req.nextUrl.searchParams.get('id') || ''
    const existing = await db.smsSubscription.findUnique({ where: { id } })
    if (!existing) throw new ApiError(404, 'اشتراک یافت نشد')
    await db.smsSubscription.delete({ where: { id } })
    await db.auditLog.create({ data: { userId: user.id, action: 'SMS_SUBSCRIPTION_DELETE', entity: 'SmsSubscription', entityId: id } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
