import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, can, PUBLIC_SETTING_KEYS, auditSensitive } from '@/lib/rbac'
import { encryptSecret, isEncryptedSecret, decryptSecret, secretUnreadable } from '@/lib/secret-box'

/**
 * v1.10.0 (§2+§6): settings are permission-filtered server-side.
 *   * GET  — users WITHOUT settings.edit see only the non-sensitive policy
 *     whitelist (the v1.9.3 route returned the WHOLE Setting table to any
 *     logged-in user). sms_api_key is ALWAYS masked; when the stored key is
 *     encrypted but unreadable (key file lost) the UI is told to re-enter it.
 *   * PUT  — settings.edit + audit entry (the v1.9.3 route had none).
 *   * sms_api_key — stored AES-256-GCM encrypted at rest (enc:v1:) since
 *     v1.10.0; the plaintext NEVER enters the DB again, logs, or responses.
 */
export async function GET() {
  try {
    const ctx = await requirePerm('settings.view')
    const items = await db.setting.findMany()
    const full = can(ctx, 'settings.edit')
    const map: Record<string, string> = {}
    for (const s of items) {
      if (s.id === 'sms_api_key') {
        if (secretUnreadable(s.value)) map['sms_key_unreadable'] = '1'
        map[s.id] = '•••'
        continue
      }
      if (!full && !PUBLIC_SETTING_KEYS.includes(s.id)) continue
      map[s.id] = s.value
    }
    return NextResponse.json({ settings: map })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('settings.edit')
    const b = await req.json()
    if (!b.settings || typeof b.settings !== 'object') throw new ApiError(400, 'داده نامعتبر')
    const changed: string[] = []
    for (const [id, value] of Object.entries(b.settings)) {
      // Phase 2 S3 (min_excess): the overtime threshold Setting is consumed by
      // the calculation engine — an invalid value must be REJECTED here, never
      // silently stored (the engine also re-validates on read and falls back
      // to the documented default 30).
      if (id === 'ot_threshold_minutes') {
        const raw = String(value).trim()
        const n = Number(raw)
        if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 0) {
          throw new ApiError(400, 'آستانه اضافه‌کاری باید عدد صحیح و نامنفی (دقیقه) باشد')
        }
      }
      // v1.9.3 (9): the masked sentinel means "keep the stored secret" — it can
      // never overwrite the real key with the mask itself.
      if (id === 'sms_api_key' && String(value) === '•••') continue
      // v1.10.0 (§6): the API key is ENCRYPTED AT REST (AES-256-GCM). The old
      // plaintext row (pre-v1.10.0 install) is transparently upgraded here.
      if (id === 'sms_api_key' && !isEncryptedSecret(String(value)) && String(value)) {
        const enc = encryptSecret(String(value))
        await db.setting.upsert({ where: { id }, create: { id, value: enc }, update: { value: enc } })
        changed.push('sms_api_key(encrypted)')
        continue
      }
      // v1.9.3 (5/9): bounded/validated numeric policy keys.
      if (id === 'sms_max_attempts') {
        const n = Number(String(value).trim())
        if (!/^\d+$/.test(String(value).trim()) || !Number.isInteger(n) || n < 1 || n > 10) {
          throw new ApiError(400, 'حداکثر تلاش پیامک باید عدد صحیح بین 1 و 10 باشد')
        }
      }
      await db.setting.upsert({ where: { id }, create: { id, value: String(value) }, update: { value: String(value) } })
      changed.push(id)
    }
    // v1.10.0 (§10): every settings change is audited (values redacted — secrets
    // never enter the log; only WHICH keys changed).
    await auditSensitive({
      userId: ctx.user.id, action: 'SETTINGS_UPDATE', entity: 'Setting',
      new: { keys: changed }, reason: 'ویرایش تنظیمات',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
