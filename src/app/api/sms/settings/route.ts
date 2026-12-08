import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { parsgreenSendSms } from '@/lib/sms'

/**
 * v1.9.3 (§9.2) — SMS connection settings (تنظیمات پیامک).
 *
 * GET   → settings with the API key MASKED (a server-side secret)
 * PUT   { settings: { sms_enabled, sms_sender, sms_api_key?, sms_template_in, sms_template_out, sms_max_attempts } }
 *        — sms_api_key is only rewritten when a NEW value is sent (the mask
 *          sentinel "•••" keeps the stored key).
 * POST  { action: 'test', phone }  → send ONE real test message (admin-only,
 *        uses the stored credentials — an honest live test, never faked)
 */
const EDITABLE_KEYS = ['sms_enabled', 'sms_sender', 'sms_api_key', 'sms_template_in', 'sms_template_out', 'sms_max_attempts'] as const

export async function GET() {
  try {
    await requireRole('ADMIN')
    const rows = await db.setting.findMany({ where: { id: { in: [...EDITABLE_KEYS, 'sms_provider'] } } })
    const map: Record<string, string> = {}
    for (const k of [...EDITABLE_KEYS, 'sms_provider']) map[k] = ''
    for (const r of rows) map[r.id] = r.id === 'sms_api_key' && r.value ? '•••' : r.value
    return NextResponse.json({ settings: map })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const b = await req.json()
    if (!b.settings || typeof b.settings !== 'object') throw new ApiError(400, 'داده نامعتبر')
    for (const [id, value] of Object.entries(b.settings as Record<string, unknown>)) {
      if (!(EDITABLE_KEYS as readonly string[]).includes(id)) continue
      if (id === 'sms_api_key' && (String(value) === '•••' || value === '')) continue // keep the stored secret
      if (id === 'sms_enabled' && String(value) !== 'true' && String(value) !== 'false') {
        throw new ApiError(400, 'وضعیت پیامک باید true یا false باشد')
      }
      if (id === 'sms_max_attempts') {
        const n = Number(String(value).trim())
        if (!/^\d+$/.test(String(value).trim()) || n < 1 || n > 10) throw new ApiError(400, 'حداکثر تلاش پیامک باید عدد صحیح بین 1 و 10 باشد')
      }
      await db.setting.upsert({ where: { id }, create: { id, value: String(value) }, update: { value: String(value) } })
    }
    await db.auditLog.create({ data: { userId: user.id, action: 'SMS_SETTINGS_UPDATE', entity: 'Setting', details: 'sms settings updated (values redacted)' } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const b = await req.json()
    if (b.action !== 'test') throw new ApiError(400, 'اکشن نامعتبر — test')
    const phone = String(b.phone || '').trim()
    if (!/^09\d{9}$/.test(phone)) throw new ApiError(400, 'شماره موبایل معتبر نیست (09xxxxxxxxx)')
    const rows = await db.setting.findMany({ where: { id: { in: ['sms_api_key', 'sms_sender'] } } })
    const map: Record<string, string> = { sms_api_key: '', sms_sender: '' }
    for (const r of rows) map[r.id] = r.value
    if (!map.sms_api_key) throw new ApiError(400, 'کلید API تنظیم نشده است — ابتدا اطلاعات اتصال را ذخیره کنید')
    // A REAL send to the given phone (the honest test the task asks for);
    // automated suites use the mock server (HOZOR_SMS_URL), never this path.
    const result = await parsgreenSendSms({
      apiKey: map.sms_api_key,
      sender: map.sms_sender || undefined,
      body: `پیامک آزمایشی ${'حضور+'} — ${new Date().toLocaleString('fa-IR')}`,
      phones: [phone],
    })
    await db.auditLog.create({
      data: { userId: user.id, action: 'SMS_TEST_SEND', entity: 'Setting', details: JSON.stringify({ ok: result.ok, error: result.error, phone }) },
    })
    return NextResponse.json(result)
  } catch (err) {
    return fail(err)
  }
}
