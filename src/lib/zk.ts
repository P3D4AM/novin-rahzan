import ZKLib from 'node-zklib'
import { db } from '@/lib/db'
import { errorMessage } from '@/lib/api'

export interface ZkUser {
  uid: number
  userId?: string
  name?: string
  role?: number
  cardno?: number
  password?: string
}

export interface ZkLog {
  deviceUserId: number
  deviceUserIdStr?: string
  timestamp: Date
  /** ZK check-in/out state — ABSENT in node-zklib's decoded records (its
   *  decoders emit userSn/deviceUserId/recordTime only). undefined = the
   *  library reported no direction — NEVER fabricated as 0 (= IN). */
  state?: number
  type?: number
}

/** Hard timeout wrapper — prevents OS-level TCP hangs on unreachable devices */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} — مهلت پاسخ دستگاه (${ms / 1000} ثانیه) به پایان رسید`)), ms)
    ),
  ])
}

/** Test connection and read basic info from a ZKTeco device */
export async function zkTest(ip: string, port: number, protocol: 'TCP' | 'UDP' = 'TCP') {
  const zk = new ZKLib(ip, port, 8000, 4000, protocol)
  try {
    await withTimeout(zk.createSocket(), 12000, 'اتصال به دستگاه')
    // node-zklib types its payloads as {}; the runtime shape is what the cast documents
    const info = (await withTimeout(zk.getInfo(), 10000, 'دریافت اطلاعات')) as {
      fwVersion?: string
      deviceName?: string
      serialNumber?: string
      userCounts?: number
      logCounts?: number
    }
    const time = await withTimeout(zk.getTime(), 10000, 'دریافت زمان')
    await zk.disconnect().catch(() => {})
    return {
      ok: true,
      info: {
        firmware: info.fwVersion ?? '',
        deviceName: info.deviceName ?? '',
        serialNumber: info.serialNumber ?? '',
        userCounts: info.userCounts ?? 0,
        logCounts: info.logCounts ?? 0,
      },
      deviceTime: time,
    }
  } catch (err) {
    try { await zk.disconnect() } catch { /* noop */ }
    return { ok: false, error: errorMessage(err) }
  }
}

/** Pull users from device */
export async function zkGetUsers(ip: string, port: number, protocol: 'TCP' | 'UDP' = 'TCP'): Promise<ZkUser[]> {
  const zk = new ZKLib(ip, port, 8000, 5000, protocol)
  await withTimeout(zk.createSocket(), 12000, 'اتصال به دستگاه')
  try {
    // node-zklib types its payloads as {}; the runtime shape is what the cast documents
    const users = (await withTimeout(zk.getUsers(), 15000, 'دریافت کاربران')) as { data?: ZkUser[] } | null
    return (users?.data ?? []) as ZkUser[]
  } finally {
    try { await zk.disconnect() } catch { /* noop */ }
  }
}

/** Pull attendance logs from device */
export async function zkGetLogs(ip: string, port: number, protocol: 'TCP' | 'UDP' = 'TCP'): Promise<ZkLog[]> {
  const zk = new ZKLib(ip, port, 8000, 5000, protocol)
  await withTimeout(zk.createSocket(), 12000, 'اتصال به دستگاه')
  try {
    // node-zklib types its payloads as {}; the runtime shape is what the cast documents
    const logs = (await withTimeout(zk.getAttendances(), 45000, 'دریافت ترددها')) as { data?: Array<Record<string, unknown>> } | null
    const list = (logs?.data ?? []) as Array<Record<string, unknown>>
    return list.map((l) => {
      const t = (l.recordTime ?? l.time ?? l.timestamp) as Date | string | undefined
      // v1.9.2: `state` is kept STRICTLY as the library reports it — the old
      // `Number(l.state ?? 0)` fabricated 0 (= IN) for every record because
      // node-zklib's decoders do not emit a state field at all. An absent
      // state is a direction-unknown punch, not an IN punch.
      const rawState = l.state
      return {
        deviceUserId: Number(l.deviceUserId ?? l.uid ?? l.userSn ?? 0),
        timestamp: t ? new Date(t) : new Date(),
        state: rawState === undefined || rawState === null ? undefined : Number(rawState),
        type: l.type === undefined || l.type === null ? undefined : Number(l.type),
      }
    })
  } finally {
    try { await zk.disconnect() } catch { /* noop */ }
  }
}

/** Import device logs into PunchRecords. Returns counts. */
export async function importDeviceLogs(deviceId: string) {
  const device = await db.device.findUnique({ where: { id: deviceId } })
  if (!device) throw new Error('دستگاه یافت نشد')
  const ip = device.ipAddress
  if (!ip) throw new Error('آدرس IP دستگاه تنظیم نشده است')

  try {
    return await importDeviceLogsInner({ ...device, ipAddress: ip })
  } catch (err) {
    // readable Persian error + mark device offline
    await db.device.update({ where: { id: deviceId }, data: { status: 'OFFLINE' } }).catch(() => {})
    await db.deviceLog.create({
      data: { deviceId, level: 'ERROR', message: `خطای همگام‌سازی: ${errorMessage(err)}` },
    }).catch(() => {})
    throw new Error(errorMessage(err))
  }
}

async function importDeviceLogsInner(device: { id: string; ipAddress: string; port: number; protocol: string; serialNumber: string | null }) {
  const logs = await zkGetLogs(device.ipAddress, device.port, device.protocol as 'TCP' | 'UDP')
  const persons = await db.personnel.findMany({ select: { id: true, deviceUserId: true, personnelCode: true } })

  // map device uid -> person (by deviceUserId or personnelCode)
  const byUid = new Map<number, string>()
  for (const p of persons) {
    if (p.deviceUserId != null) byUid.set(p.deviceUserId, p.id)
    const code = Number(p.personnelCode)
    if (!Number.isNaN(code)) byUid.set(code, p.id)
  }

  let created = 0
  let skipped = 0
  let unmatched = 0

  for (const log of logs) {
    const personId = byUid.get(log.deviceUserId)
    if (!personId) {
      unmatched++
      continue
    }
    const exists = await db.punchRecord.findFirst({
      where: { personId, timestamp: log.timestamp, source: 'DEVICE' },
      select: { id: true },
    })
    if (exists) {
      skipped++
      continue
    }
    // v1.9.2 — ZK state semantics (documented ZKTeco check-in/out state):
    // 1 → OUT, 0 → IN, ABSENT (node-zklib decoders emit no state) → AUTO —
    // the direction the device actually reported is ALSO stored on
    // deviceDirection; an absent state is never fabricated as IN.
    const direction = log.state === 1 ? 'OUT' : log.state === 0 ? 'IN' : 'AUTO'
    const deviceDirection = log.state === undefined ? null : (direction as 'IN' | 'OUT')
    try {
      await db.punchRecord.create({
        data: {
          personId,
          timestamp: log.timestamp,
          direction,
          deviceDirection,
          source: 'DEVICE',
          deviceId: device.id,
          deviceUserId: log.deviceUserId,
          rawPayload: JSON.stringify(log),
        },
      })
      created++
    } catch {
      skipped++ // unique constraint race — treat as duplicate
    }
  }

  await db.device.update({
    where: { id: device.id },
    data: { lastSyncAt: new Date(), lastSyncCount: created, status: 'ONLINE' },
  })
  await db.deviceLog.create({
    data: {
      deviceId: device.id,
      level: 'SUCCESS',
      message: `همگام‌سازی انجام شد: ${created} رکورد جدید، ${skipped} تکراری، ${unmatched} بدون تطبیق`,
    },
  })

  return { created, skipped, unmatched, total: logs.length }
}
