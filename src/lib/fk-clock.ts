/**
 * v1.10.3 (§7.4–§7.7) — NP756+ device-clock synchronization (FKAttend only).
 * =====================================================================
 * Reads and sets the clock of a Novin Pardaz NP756+ through the supervised
 * FK623 bridge. The reference clock is ALWAYS this server's time in the
 * `Asia/Tehran` timezone (never the browser's / the operating user's
 * machine), converted with the shared DST-correct tz-database helpers of
 * src/lib/time.ts.
 *
 * The operation model (mission §7.5, exactly in order):
 *   1. connect (via the bridge; bridge serializes all device calls)
 *   2. read the device clock
 *   3. take the reference time from the SERVER
 *   4. compute the REAL difference
 *   5. |diff| ≤ threshold  → NO_CHANGE (the clock is NOT written)
 *   6. |diff| > threshold  → write the reference time
 *   7. re-read the device clock
 *   8. compare the re-read value with a FRESH reference
 *   9. only a REAL confirmation records SUCCESS
 *
 * Honest statuses — a bare success of the write command is NEVER reported
 * as a verified sync:
 *   SUCCESS     — written AND the re-read confirms (within tolerance)
 *   NO_CHANGE   — difference within the threshold; nothing was written
 *   FAILED      — an operation failed (connect/read/write)
 *   UNVERIFIED  — the write was sent but the verification read-back was
 *                 not possible (e.g. re-read failed)
 *   UNSUPPORTED — the SDK/bridge does not expose the needed operation
 *
 * Device semantics note (§7.3): the FK623 clock API speaks wall-clock
 * components (y/m/d h:mi:s). The value we compare is the DEVICE-REPORTED
 * wall clock interpreted on the SAME wall-clock convention as the Tehran
 * reference — both converted to instants via the tz database, so DST
 * transitions and offset changes are handled by the same code path that
 * the punch pipeline already uses (fkWallClockToUTC semantics).
 */

import type { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { getDevicePassword } from '@/lib/device-secret-store'
import { ensureBridge } from '@/lib/bridge-supervisor'
import { tehranParts, tehranInstant } from '@/lib/time'

/** §7.4 defaults (per-device overridable): 60s drift threshold, 6h check interval. */
export const CLOCK_SYNC_DEFAULT_THRESHOLD_SEC = 60
export const CLOCK_SYNC_DEFAULT_INTERVAL_HOURS = 6
/** Tolerance of the verification read-back (network latency margin), seconds. */
export const VERIFY_TOLERANCE_SEC = 25

export type ClockSyncStatus = 'SUCCESS' | 'NO_CHANGE' | 'FAILED' | 'UNVERIFIED' | 'UNSUPPORTED'

export interface ClockReading {
  /** the device-reported wall clock, exactly as reported */
  deviceTime: string // "yyyy-MM-dd HH:mm:ss"
  /** the same value parsed to an instant (Tehran wall-clock convention) */
  deviceInstant: Date
}

export interface ClockSyncOutcome {
  status: ClockSyncStatus
  deviceId: string
  deviceName?: string
  /** server reference at comparison time */
  referenceInstant: Date
  /** device clock BEFORE any write (null when the first read failed) */
  beforeDeviceTime?: string | null
  beforeDiffSec?: number | null
  /** what was written (only when a write happened) */
  wroteTime?: string | null
  /** device clock AFTER the write (the verification read) */
  afterDeviceTime?: string | null
  afterDiffSec?: number | null
  /** failure detail (Persian, sanitized) */
  error?: string
  /** automatic (scheduler) or manual (a user pressed the button) */
  trigger: 'manual' | 'auto'
  /** operation durations (ms) */
  durationMs?: number
}

/** Per-device sync settings (§7.4) — stored as Device columns via migration. */
export interface DeviceClockSettings {
  clockSyncEnabled: boolean
  clockSyncThresholdSec: number
  clockSyncIntervalHours: number
}

/* ------------------------------------------------------------------ */
/* Transport — the same bridge POST the rest of fkattend.ts uses       */
/* ------------------------------------------------------------------ */

interface BridgeCfg {
  bridgeUrl: string
  bridgeToken: string | null
  machine: number
  ip: string
  port: number
  timeoutMs: number
  password: number
  license: number
}

type DeviceLike = Prisma.DeviceGetPayload<Record<string, never>>

async function bridgeConfigFor(device: DeviceLike): Promise<BridgeCfg> {
  if (!device.ipAddress?.trim()) {
    throw new Error('آدرس IP دستگاه تنظیم نشده است — IP دستگاه (مثل 192.168.1.75) را در پرونده دستگاه وارد کنید')
  }
  const ep = await ensureBridge()
  return {
    bridgeUrl: ep.baseUrl,
    bridgeToken: ep.token,
    machine: device.machineNumber || 1,
    ip: device.ipAddress.trim(),
    port: device.port || 4238,
    timeoutMs: device.connTimeoutMs || 5000,
    password: (await getDevicePassword(device)) ?? 0,
    license: device.sdkLicense ?? 1261,
  }
}

async function bridgeClockPost<T>(cfg: BridgeCfg, path: string, extra: Record<string, unknown>): Promise<T> {
  const u = new URL(cfg.bridgeUrl)
  let res: Response
  try {
    res = await fetch(new URL(path, u.origin), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.bridgeToken ? { 'x-bridge-token': cfg.bridgeToken } : {}),
      },
      body: JSON.stringify({
        machine: cfg.machine,
        ip: cfg.ip,
        port: cfg.port,
        timeoutMs: cfg.timeoutMs,
        protocolType: 0,
        password: cfg.password,
        license: cfg.license,
        ...extra,
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs + 30_000),
      cache: 'no-store',
    })
  } catch {
    throw new Error('ارتباط با سرویس ارتباط دستگاه برقرار نشد — لطفاً دوباره تلاش کنید')
  }
  if (!res.ok) throw new Error(`خطای سرویس ارتباط دستگاه (HTTP ${res.status})`)
  return (await res.json()) as T
}

/* ------------------------------------------------------------------ */
/* Time helpers                                                        */
/* ------------------------------------------------------------------ */

/** "yyyy-MM-dd HH:mm:ss" → instant, Tehran wall-clock convention (DST-correct). */
export function deviceWallClockToInstant(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s?.trim() ?? '')
  if (!m) return null
  const [y, mo, d, h, mi, sec] = m.slice(1).map(Number)
  if (y < 2000 || y > 2999 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) return null
  return tehranInstant(y, mo, d, h, mi, sec)
}

/** Tehran wall-clock string of a reference instant (what we send to the device). */
export function referenceWallClock(instant: Date): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p = tehranParts(instant)
  return { y: p.y, mo: p.m, d: p.d, h: p.hh, mi: p.mi, s: p.ss }
}

export function diffSec(a: Date, b: Date): number {
  return Math.round((a.getTime() - b.getTime()) / 1000)
}

/* ------------------------------------------------------------------ */
/* The core operation (§7.5)                                           */
/* ------------------------------------------------------------------ */

interface ClockTransport {
  read(): Promise<{ ok: true; deviceTime: string } | { ok: false; error: string }>
  set(components: { y: number; mo: number; d: number; h: number; mi: number; s: number }): Promise<{ ok: true } | { ok: false; error: string }>
}
export type { ClockTransport }

async function bridgeTransport(device: DeviceLike): Promise<{ cfg: BridgeCfg; t: ClockTransport }> {
  const cfg = await bridgeConfigFor(device)
  return {
    cfg,
    t: {
      async read() {
        const r = await bridgeClockPost<{ ok: boolean; deviceTime?: string; error?: string }>(cfg, '/device/clock/get', {})
        return r.ok && r.deviceTime ? { ok: true, deviceTime: r.deviceTime } : { ok: false, error: r.error ?? 'خواندن ساعت دستگاه ناموفق بود' }
      },
      async set(c) {
        const r = await bridgeClockPost<{ ok: boolean; error?: string }>(cfg, '/device/clock/set', c)
        return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'تنظیم ساعت دستگاه ناموفق بود' }
      },
    },
  }
}

/**
 * Run the §7.5 algorithm against a device. `nowFn` is injectable for tests
 * (defaults to the REAL server clock — the mission's reference).
 */
export async function syncDeviceClock(
  device: DeviceLike,
  opts: { thresholdSec: number; trigger: 'manual' | 'auto'; nowFn?: () => Date; transport?: ClockTransport },
): Promise<ClockSyncOutcome> {
  const now = opts.nowFn ?? (() => new Date())
  const t0 = Date.now()
  const base: ClockSyncOutcome = {
    status: 'FAILED',
    deviceId: device.id,
    deviceName: device.name,
    referenceInstant: now(),
    trigger: opts.trigger,
  }

  let transport = opts.transport
  if (!transport) {
    try {
      transport = (await bridgeTransport(device)).t
    } catch (err) {
      return { ...base, status: 'FAILED', error: (err as Error).message, durationMs: Date.now() - t0 }
    }
  }

  // 1+2) read the current device clock
  const first = await transport.read()
  if (!first.ok) {
    return { ...base, status: 'FAILED', error: first.error, durationMs: Date.now() - t0 }
  }
  const beforeInstant = deviceWallClockToInstant(first.deviceTime)
  if (!beforeInstant) {
    return { ...base, status: 'FAILED', beforeDeviceTime: first.deviceTime, error: 'ساعت خوانده‌شدهٔ دستگاه قابل تفسیر نیست', durationMs: Date.now() - t0 }
  }

  // 3+4) reference + REAL difference
  const ref1 = now()
  const beforeDiff = diffSec(beforeInstant, ref1)
  const base2: ClockSyncOutcome = { ...base, beforeDeviceTime: first.deviceTime, beforeDiffSec: beforeDiff, referenceInstant: ref1 }

  // 5) within the threshold → NO write, NO_CHANGE
  if (Math.abs(beforeDiff) <= opts.thresholdSec) {
    return { ...base2, status: 'NO_CHANGE', afterDeviceTime: first.deviceTime, afterDiffSec: beforeDiff, durationMs: Date.now() - t0 }
  }

  // 6) write the REFERENCE time (fresh, at the moment of the write)
  const refWrite = now()
  const comps = referenceWallClock(refWrite)
  const write = await transport.set(comps)
  if (!write.ok) {
    return { ...base2, status: 'FAILED', error: write.error, durationMs: Date.now() - t0 }
  }
  const wroteWall = `${String(comps.y).padStart(4, '0')}-${String(comps.mo).padStart(2, '0')}-${String(comps.d).padStart(2, '0')} ${String(comps.h).padStart(2, '0')}:${String(comps.mi).padStart(2, '0')}:${String(comps.s).padStart(2, '0')}`

  // 7+8) re-read and compare with a FRESH reference
  const verify = await transport.read()
  if (!verify.ok) {
    return { ...base2, status: 'UNVERIFIED', wroteTime: wroteWall, error: verify.error, durationMs: Date.now() - t0 }
  }
  const afterInstant = deviceWallClockToInstant(verify.deviceTime)
  if (!afterInstant) {
    return { ...base2, status: 'UNVERIFIED', wroteTime: wroteWall, afterDeviceTime: verify.deviceTime, error: 'ساعت خوانده‌شدهٔ دستگاه پس از تنظیم قابل تفسیر نیست', durationMs: Date.now() - t0 }
  }
  const afterDiff = diffSec(afterInstant, now())

  // 9) only a REAL confirmation is SUCCESS (tolerance = latency margin)
  if (Math.abs(afterDiff) <= Math.max(VERIFY_TOLERANCE_SEC, opts.thresholdSec)) {
    return { ...base2, status: 'SUCCESS', wroteTime: wroteWall, afterDeviceTime: verify.deviceTime, afterDiffSec: afterDiff, durationMs: Date.now() - t0 }
  }
  return {
    ...base2,
    status: 'UNVERIFIED',
    wroteTime: wroteWall,
    afterDeviceTime: verify.deviceTime,
    afterDiffSec: afterDiff,
    error: `تنظیم ارسال شد اما تأیید مجدد اختلاف ${afterDiff} ثانیه نشان می‌دهد — وضعیت: تأییدنشده`,
    durationMs: Date.now() - t0,
  }
}

/* ------------------------------------------------------------------ */
/* Persistence + audit (§7.7)                                          */
/* ------------------------------------------------------------------ */

/** Persist the outcome on the Device row + write the audit entry. */
export async function recordClockSync(
  device: DeviceLike,
  outcome: ClockSyncOutcome,
  actingUser: { id: string; username: string } | null,
): Promise<void> {
  await db.device.update({
    where: { id: device.id },
    data: {
      clockLastCheckAt: outcome.referenceInstant,
      ...(outcome.status === 'SUCCESS' ? { clockLastSyncAt: outcome.referenceInstant } : {}),
      clockLastStatus: outcome.status,
      clockLastError: outcome.status === 'FAILED' || outcome.status === 'UNVERIFIED' ? (outcome.error ?? null) : null,
    },
  })
  await db.auditLog.create({
    data: {
      userId: actingUser?.id ?? null,
      action: outcome.trigger === 'manual' ? 'DEVICE_CLOCK_SYNC_MANUAL' : 'DEVICE_CLOCK_SYNC_AUTO',
      entity: 'Device',
      entityId: device.id,
      details: JSON.stringify({
        device: device.name,
        status: outcome.status,
        // §7.7 — exactly the required fields; no secrets, no network password
        referenceTime: outcome.referenceInstant.toISOString(),
        deviceTimeBefore: outcome.beforeDeviceTime ?? null,
        diffBeforeSec: outcome.beforeDiffSec ?? null,
        deviceTimeAfter: outcome.afterDeviceTime ?? null,
        diffAfterSec: outcome.afterDiffSec ?? null,
        wroteTime: outcome.wroteTime ?? null,
        error: outcome.error ?? null,
        trigger: outcome.trigger,
        durationMs: outcome.durationMs ?? null,
      }),
    },
  })
}

/** The scheduler hook (§7.6): auto-sync stays OFF until real-hardware
 *  verification is recorded — enforced by the CALLER (settings route) and
 *  surfaced here for honesty. Runs only for FKATTEND devices that are
 *  ENABLED (a disabled device never enters the sync cycle — fix §5) with
 *  the per-device auto flag on and the interval elapsed. */
export function isClockSyncDue(device: DeviceLike, now = new Date()): boolean {
  if (device.protocolFamily !== 'FKATTEND') return false
  if (!device.clockSyncEnabled) return false
  // fix-mission §5 item 3/4: a DISABLED device never enters the auto cycle
  if (device.enabled === false) return false
  const intervalMs = Math.max(1, device.clockSyncIntervalHours ?? CLOCK_SYNC_DEFAULT_INTERVAL_HOURS) * 3600_000
  const last = device.clockLastCheckAt?.getTime() ?? 0
  return now.getTime() - last >= intervalMs
}
