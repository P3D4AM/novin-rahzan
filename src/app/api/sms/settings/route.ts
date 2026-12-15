import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, auditSensitive } from '@/lib/rbac'
import { parsgreenSendSms, readSmsApiKey, SMS_SETTING_DEFAULTS } from '@/lib/sms'
import { encryptSecret, isEncryptedSecret, secretUnreadable } from '@/lib/secret-box'

/**
 * v1.9.3 (§9.2) / v1.10.0 (§6) — SMS connection settings (تنظیمات پیامک).
 *
 * GET   → settings with the API key MASKED (a server-side secret) — users
 *         with sms.view; sms_key_unreadable=1 tells the UI the stored key
 *         cannot be decrypted (lost key file) and must be re-entered.
 * PUT   { settings: { sms_enabled, sms_sender, sms_api_key?, sms_template_in,
 *        sms_template_out, sms_max_attempts } } — sms.edit_settings;
 *        sms_api_key is ONLY rewritten for a NEW value (the "•••" sentinel and
 *        empty string keep the stored secret) and is stored ENCRYPTED AT REST
 *        (AES-256-GCM enc:v1:) — the plaintext never returns to the DB.
 * POST  { action: 'test', phone }  → send ONE real test message (sms.test;
 *        uses the stored credentials — an honest live test, never faked).
 */
const EDITABLE_KEYS = ['sms_enabled', 'sms_sender', 'sms_api_key', 'sms_template_in', 'sms_template_out', 'sms_max_attempts'] as const

export async function GET() {
  try {
    await requirePerm('sms.view')
    const rows = await db.setting.findMany({ where: { id: { in: [...EDITABLE_KEYS, 'sms_provider'] } } })
    const map: Record<string, string> = {}
    for (const k of [...EDITABLE_KEYS, 'sms_provider']) map[k] = ''
    for (const r of rows) map[r.id] = r.id === 'sms_api_key' && r.value ? '•••' : r.value
    // v1.10.1 (final-audit §5-item2): the entry/exit templates arrive PRE-FILLED
    // with the real Persian defaults on a FRESH INSTALL (previously the UI
    // showed empty textareas and saving them stored '' — blank SMS). A missing
    // or EMPTY stored row falls back to the default; the masked key never does.
    for (const k of ['sms_template_in', 'sms_template_out'] as const) {
      if (!String(map[k] ?? '').trim()) map[k] = SMS_SETTING_DEFAULTS[k]
    }
    const storedKey = rows.find((r) => r.id === 'sms_api_key')?.value
    if (storedKey && secretUnreadable(storedKey)) map['sms_key_unreadable'] = '1'
    return NextResponse.json({ settings: map })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('sms.edit_settings')
    const b = await req.json()
    if (!b.settings || typeof b.settings !== 'object') throw new ApiError(400, 'داده نامعتبر')
    const changed: string[] = []
    for (const [id, value] of Object.entries(b.settings as Record<string, unknown>)) {
      if (!(EDITABLE_KEYS as readonly string[]).includes(id)) continue
      if (id === 'sms_api_key') {
        // mask sentinel / empty → keep the stored secret
        if (String(value) === '•••' || value === '') continue
        // v1.10.0 (§6): ENCRYPT AT REST — never store the plaintext again
        // (a legacy plaintext row from v1.9.3 is transparently upgraded too).
        const enc = isEncryptedSecret(String(value)) ? String(value) : encryptSecret(String(value))
        await db.setting.upsert({ where: { id }, create: { id, value: enc }, update: { value: enc } })
        changed.push('sms_api_key(encrypted)')
        continue
      }
      if (id === 'sms_enabled' && String(value) !== 'true' && String(value) !== 'false') {
        throw new ApiError(400, 'وضعیت پیامک باید true یا false باشد')
      }
      // v1.10.1 (final-audit §5-item2): an EMPTY template is never stored — the
      // admin UI pre-fills the real Persian default; clearing the field is a
      // mistake (blank SMS), not a feature.
      if ((id === 'sms_template_in' || id === 'sms_template_out') && !String(value ?? '').trim()) {
        throw new ApiError(400, 'متن قالب نمی‌تواند خالی باشد — قالب پیش‌فرض از قبل پر شده است')
      }
      if (id === 'sms_max_attempts') {
        const n = Number(String(value).trim())
        if (!/^\d+$/.test(String(value).trim()) || n < 1 || n > 10) throw new ApiError(400, 'حداکثر تلاش پیامک باید عدد صحیح بین 1 و 10 باشد')
      }
      await db.setting.upsert({ where: { id }, create: { id, value: String(value) }, update: { value: String(value) } })
      changed.push(id)
    }
    await auditSensitive({
      userId: ctx.user.id, action: 'SMS_SETTINGS_UPDATE', entity: 'Setting',
      new: { keys: changed }, reason: 'ویرایش تنظیمات پیامک (مقادیر ماسک شدند)',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('sms.test')
    const b = await req.json()
    if (b.action !== 'test') throw new ApiError(400, 'اکشن نامعتبر — test')
    const phone = String(b.phone || '').trim()
    if (!/^09\d{9}$/.test(phone)) throw new ApiError(400, 'شماره موبایل معتبر نیست (09xxxxxxxxx)')
    const rows = await db.setting.findMany({ where: { id: { in: ['sms_api_key', 'sms_sender'] } } })
    const map: Record<string, string> = { sms_api_key: '', sms_sender: '' }
    for (const r of rows) map[r.id] = r.id === 'sms_api_key' ? readSmsApiKey(r.value) : r.value
    if (!map.sms_api_key) {
      throw new ApiError(400, 'کلید API قابل خواندن نیست — کلید را دوباره در تنظیمات ذخیره کنید (فایل کلید رمزنگاری ممکن است جابه‌جا شده باشد)')
    }
    // A REAL send to the given phone (the honest test the task asks for);
    // automated suites use the mock server (HOZOR_SMS_URL), never this path.
    const result = await parsgreenSendSms({
      apiKey: map.sms_api_key,
      sender: map.sms_sender || undefined,
      body: `پیامک آزمایشی ${'حضور+'} — ${new Date().toLocaleString('fa-IR')}`,
      phones: [phone],
    })
    await auditSensitive({
      userId: ctx.user.id, action: 'SMS_TEST_SEND', entity: 'Setting',
      new: { ok: result.ok, error: result.error, phone }, reason: 'ارسال پیامک آزمایشی',
    })
    return NextResponse.json(result)
  } catch (err) {
    return fail(err)
  }
}
