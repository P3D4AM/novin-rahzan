import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'

export async function GET() {
  try {
    await requireRole('EMPLOYEE')
    const items = await db.setting.findMany()
    const map: Record<string, string> = {}
    for (const s of items) {
      // v1.9.3 (9): the SMS API key is a server-side SECRET — it is returned
      // MASKED to every client (admins included). The UI sends the mask back
      // unchanged when it does not want to change the key.
      map[s.id] = s.id === 'sms_api_key' && s.value ? '•••' : s.value
    }
    return NextResponse.json({ settings: map })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    await requireRole('ADMIN')
    const b = await req.json()
    if (!b.settings || typeof b.settings !== 'object') throw new ApiError(400, 'داده نامعتبر')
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
      // v1.9.3 (5/9): bounded/validated numeric policy keys.
      if (id === 'sms_max_attempts') {
        const n = Number(String(value).trim())
        if (!/^\d+$/.test(String(value).trim()) || !Number.isInteger(n) || n < 1 || n > 10) {
          throw new ApiError(400, 'حداکثر تلاش پیامک باید عدد صحیح بین 1 و 10 باشد')
        }
      }
      await db.setting.upsert({ where: { id }, create: { id, value: String(value) }, update: { value: String(value) } })
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
