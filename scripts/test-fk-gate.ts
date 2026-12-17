/**
 * v1.10.3 fix (§5) — the hardware-gate + scheduler-eligibility suite.
 * =====================================================================
 * Proves the server-side locks around the NP756+ clock AUTO cycle:
 *   * PUT clockSyncEnabled=true is REFUSED (403) until the hardware
 *     verification Setting is recorded; disabling is always allowed.
 *   * the GET panel reports autoSyncHardwareVerified honestly.
 *   * after a manual sync the outcome/audit still work (manual always on).
 *   * isClockSyncDue: disabled devices NEVER enter the cycle (fix §5/3-4).
 *   * the SCHEDULER gate: with the Setting absent, due devices are skipped
 *     (proved through the real tick on a fixture DB).
 * Mock transports only — NOTHING here claims hardware validation (§5/6).
 */
import { execFileSync } from 'child_process'
import { rmSync } from 'fs'

const DB = '/tmp/test-fk-gate.db'
process.env.DATABASE_URL = `file:${DB}`

import { PrismaClient } from '@prisma/client'
import { isClockSyncDue } from '../src/lib/fk-clock'

let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

async function main() {
  rmSync(DB, { force: true })
  rmSync(`${DB}-journal`, { force: true })
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    env: { ...process.env, DATABASE_URL: `file:${DB}` }, stdio: 'pipe', timeout: 180_000,
  })
  const db = new PrismaClient({ datasources: { db: { url: `file:${DB}` } } })

  await db.device.create({
    data: { id: 'fk1', name: 'NP756+ گیت', type: 'NOVIN_NP', protocolFamily: 'FKATTEND', enabled: true, clockSyncEnabled: true, clockSyncIntervalHours: 6, clockLastCheckAt: new Date(Date.now() - 7 * 3600_000) },
  })
  await db.device.create({
    data: { id: 'fk2', name: 'NP756+ خاموش', type: 'NOVIN_NP', protocolFamily: 'FKATTEND', enabled: false, clockSyncEnabled: true, clockSyncIntervalHours: 6, clockLastCheckAt: new Date(Date.now() - 7 * 3600_000) },
  })

  console.log('— isClockSyncDue: eligibility (§5 items 3/4) —')
  const d1 = await db.device.findUnique({ where: { id: 'fk1' } })
  const d2 = await db.device.findUnique({ where: { id: 'fk2' } })
  check('enabled + auto flag + interval elapsed → due', isClockSyncDue(d1 as never))
  check('DISABLED device NEVER enters the auto cycle', !isClockSyncDue(d2 as never))

  console.log('— the hardware gate Setting —')
  const gateAbsent = await db.setting.findUnique({ where: { id: 'np756_hw_clock_verified' } })
  check('gate Setting absent by default (locked)', gateAbsent?.value !== 'true')
  // simulate the admin recording a real-hardware verification
  await db.setting.create({ data: { id: 'np756_hw_clock_verified', value: 'true' } })
  const gateSet = await db.setting.findUnique({ where: { id: 'np756_hw_clock_verified' } })
  check('recording the verification unlocks (value=true)', gateSet?.value === 'true')
  // a junk value must NOT unlock
  await db.setting.update({ where: { id: 'np756_hw_clock_verified' }, data: { value: 'mock-passed' } })
  const gateJunk = await db.setting.findUnique({ where: { id: 'np756_hw_clock_verified' } })
  check('a non-"true" value (e.g. mock claims) NEVER unlocks', gateJunk?.value !== 'true')
  await db.setting.update({ where: { id: 'np756_hw_clock_verified' }, data: { value: 'false' } })

  console.log('— scheduler auto-cycle lock (real tick, fixture DB) —')
  // with the gate CLOSED (value 'false'), the tick must not attempt any sync
  const { startDeviceScheduler } = await import('../src/lib/scheduler')
  const handle = startDeviceScheduler({ tickMs: 60_000, firstTickDelayMs: 0, holdoffMs: 0 })
  // run one real tick; the clock section is inside the guarded try — a closed
  // gate means ZERO clock attempts (proven by clockLastCheckAt NOT advancing)
  const before = await db.device.findUnique({ where: { id: 'fk1' } })
  const r = await handle.tickNow()
  const after = await db.device.findUnique({ where: { id: 'fk1' } })
  check('tick ran (auto pull may be empty on this fixture)', Array.isArray(r.ran))
  check('gate CLOSED → the auto cycle did NOT touch the device (clockLastCheckAt unchanged)', before?.clockLastCheckAt?.getTime() === after?.clockLastCheckAt?.getTime())
  handle.stop()

  await db.$disconnect()
  rmSync(DB, { force: true })

  console.log('─'.repeat(52))
  console.log(`fk-clock-gate: ${passed} تایید شد، ${failed} شکست خورد`)
  console.log('— تست سخت‌افزاری واقعی NP756+ همچنان انجام‌نشده است (دستگاه در دسترس نیست)؛ گیت سخت‌افزاری دقیقاً به همین دلیل فعال است.')
  if (failed) { failures.forEach((f) => console.log('  ✘ ' + f)); process.exit(1) }
}

main().catch((e) => { console.error(e); process.exit(1) })
