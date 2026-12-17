import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm } from '@/lib/rbac'
import { syncDeviceClock, recordClockSync, CLOCK_SYNC_DEFAULT_THRESHOLD_SEC, CLOCK_SYNC_DEFAULT_INTERVAL_HOURS, isClockSyncDue } from '@/lib/fk-clock'

/**
 * v1.10.3 (§7.4/§7.5/§7.7) — the NP756+ device-clock endpoints.
 * GET    — the clock panel state (device time, server time, drift, last
 *          check/sync, status, last error) + per-device sync settings.
 * POST   — «همگام‌سازی ساعت اکنون»: run the §7.5 algorithm NOW (manual
 *          trigger, audited with the acting user).
 * PUT    — update the per-device sync settings (§7.4). Auto-sync stays a
 *          per-device flag that ships OFF (§7.6); enabling it is explicit.
 *
 * FKATTEND only — the ZKTeco family is OUT OF SCOPE for this feature
 * (mission rule): non-FKATTEND devices get a 400 with a clear message.
 */

// GET is a read-only panel state; the sync itself needs devices.sync.
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    await requirePerm('devices.view')
    const device = await db.device.findUnique({ where: { id } })
    if (!device) throw new ApiError(404, 'دستگاه یافت نشد')
    if (device.protocolFamily !== 'FKATTEND') {
      return NextResponse.json({ supported: false, message: 'همگام‌سازی ساعت فقط برای دستگاه‌های خانوادهٔ FKAttend (NP756+) پشتیبانی می‌شود' })
    }
    // the SERVER reference (Asia/Tehran parts — never the browser clock)
    const now = new Date()
    const gate = await db.setting.findUnique({ where: { id: 'np756_hw_clock_verified' } })
    return NextResponse.json({
      supported: true,
      serverTime: now.toISOString(),
      autoSyncHardwareVerified: gate?.value === 'true', // §5: the honest UI hint
      settings: {
        clockSyncEnabled: device.clockSyncEnabled,
        clockSyncThresholdSec: device.clockSyncThresholdSec,
        clockSyncIntervalHours: device.clockSyncIntervalHours,
      },
      last: {
        checkAt: device.clockLastCheckAt?.toISOString() ?? null,
        syncAt: device.clockLastSyncAt?.toISOString() ?? null,
        status: device.clockLastStatus ?? null,
        error: device.clockLastError ?? null,
      },
    })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    const actx = await requirePerm('devices.sync')
    const device = await db.device.findUnique({ where: { id } })
    if (!device) throw new ApiError(404, 'دستگاه یافت نشد')
    if (device.protocolFamily !== 'FKATTEND') {
      throw new ApiError(400, 'همگام‌سازی ساعت فقط برای دستگاه‌های خانوادهٔ FKAttend (NP756+) تعریف شده است — برای سایر دستگاه‌ها انجام نمی‌شود')
    }
    const threshold = device.clockSyncThresholdSec ?? CLOCK_SYNC_DEFAULT_THRESHOLD_SEC
    const outcome = await syncDeviceClock(device, { thresholdSec: threshold, trigger: 'manual' })
    await recordClockSync(device, outcome, { id: actx.user.id, username: actx.user.username })
    // the response carries the FULL honest outcome — the UI never infers
    // success from anything less than the status field
    return NextResponse.json({
      ok: outcome.status === 'SUCCESS' || outcome.status === 'NO_CHANGE',
      outcome: {
        status: outcome.status,
        referenceTime: outcome.referenceInstant.toISOString(),
        beforeDeviceTime: outcome.beforeDeviceTime ?? null,
        beforeDiffSec: outcome.beforeDiffSec ?? null,
        wroteTime: outcome.wroteTime ?? null,
        afterDeviceTime: outcome.afterDeviceTime ?? null,
        afterDiffSec: outcome.afterDiffSec ?? null,
        error: outcome.error ?? null,
        trigger: outcome.trigger,
      },
    })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    await requirePerm('devices.manage')
    const device = await db.device.findUnique({ where: { id } })
    if (!device) throw new ApiError(404, 'دستگاه یافت نشد')
    if (device.protocolFamily !== 'FKATTEND') {
      throw new ApiError(400, 'تنظیمات همگام‌سازی ساعت فقط برای دستگاه‌های خانوادهٔ FKAttend (NP756+) تعریف شده است')
    }
    const b = await req.json()
    const data: Record<string, unknown> = {}
    if (b.clockSyncEnabled !== undefined) {
      if (typeof b.clockSyncEnabled !== 'boolean') throw new ApiError(400, 'مقدار همگام‌سازی خودکار نامعتبر است')
      if (b.clockSyncEnabled === true) {
        // fix-mission §5: the AUTO capability stays server-side LOCKED until a
        // real-hardware verification is RECORDED (Setting np756_hw_clock_verified
        // = true). A UI toggle alone can NEVER enable the automatic cycle —
        // mock-test results are never accepted as hardware validation.
        const gate = await db.setting.findUnique({ where: { id: 'np756_hw_clock_verified' } })
        if (gate?.value !== 'true') {
          throw new ApiError(403, 'همگام‌سازی خودکار ساعت تا پیش از ثبت تأیید سخت‌افزاری معتبر (تست واقعی NP756+) فعال نمی‌شود — دکمهٔ «همگام‌سازی ساعت اکنون» همیشه در دسترس است')
        }
      }
      data.clockSyncEnabled = b.clockSyncEnabled
    }
    if (b.clockSyncThresholdSec !== undefined) {
      const v = Number(b.clockSyncThresholdSec)
      if (!Number.isInteger(v) || v < 5 || v > 86400) throw new ApiError(400, 'آستانهٔ اختلاف باید عدد صحیح بین ۵ و ۸۶۴۰۰ ثانیه باشد')
      data.clockSyncThresholdSec = v
    }
    if (b.clockSyncIntervalHours !== undefined) {
      const v = Number(b.clockSyncIntervalHours)
      if (!Number.isInteger(v) || v < 1 || v > 168) throw new ApiError(400, 'فاصلهٔ بررسی خودکار باید عدد صحیح بین ۱ و ۱۶۸ ساعت باشد')
      data.clockSyncIntervalHours = v
    }
    if (!Object.keys(data).length) throw new ApiError(400, 'تغییری ارسال نشده است')
    const updated = await db.device.update({ where: { id }, data, select: { clockSyncEnabled: true, clockSyncThresholdSec: true, clockSyncIntervalHours: true } })
    await db.auditLog.create({
      data: {
        userId: (await requirePerm('devices.manage')).user.id,
        action: 'DEVICE_CLOCK_SETTINGS',
        entity: 'Device',
        entityId: id,
        details: JSON.stringify({ device: device.name, changes: data }),
      },
    })
    return NextResponse.json({ ok: true, settings: updated })
  } catch (err) {
    return fail(err)
  }
}
