// Seed the v1.9.2 TEST database (worktree .wt-develop/db/test-v192.db) with a
// minimal but realistic dataset for UI/E2E verification:
//   * admin user (admin/admin123) + 1 employee
//   * 1 department, 1 day shift (08:00-16:30) + 1 night shift (22:00-06:00)
//   * 3 personnel (one day-shift, one night-shift, one no-shift)
//   * punches: day person 08:0x/16:2x (two days), night person Sat 22:00 + Sun 06:00
//   * 2 devices: NP756+ FKATTEND + SBXPC, with distinct sync settings
//   * FKATTEND raw punches with inOutModeRaw 1 (IN1) / 4 (OUT1) — the vendor
//     enum values — proving the v1.9.1 pipeline drops direction (the §2 bug)
// Uses @prisma/client directly with the worktree DATABASE_URL.
import { PrismaClient } from '@prisma/client'
import { randomBytes, scryptSync } from 'crypto'

const db = new PrismaClient()
const hashPassword = (password) => {
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`
}

// Tehran wall-clock → instant (UTC) helper: Tehran is UTC+03:30 (no DST since 2022)
const tehranInstant = (isoLocal) => new Date(isoLocal + ':00+03:30')
const dayMarker = (ymd) => new Date(`${ymd}T00:00:00.000Z`)

async function main() {
  // clean slate (TEST database only)
  await db.auditLog.deleteMany()
  await db.deviceLog.deleteMany()
  await db.deviceSyncRun.deleteMany()
  await db.rawPunch.deleteMany()
  await db.punchRecord.deleteMany()
  await db.dailyAttendance.deleteMany()
  await db.personnel.deleteMany()
  await db.shift.deleteMany()
  await db.department.deleteMany()
  await db.device.deleteMany()
  await db.user.deleteMany()

  const admin = await db.user.create({
    data: { username: 'admin', passwordHash: hashPassword('admin123'), role: 'SUPER_ADMIN', fullName: 'مدیر آزمایشی', active: true },
  })
  console.log('admin user id:', admin.id)

  const dep = await db.department.create({ data: { name: 'فناوری اطلاعات' } })

  // day shift 08:00-16:30 (one segment; minutes of day)
  const dayShift = await db.shift.create({
    data: {
      name: 'شیفت اداری', color: '#2563eb', lateGraceMin: 10, earlyGraceMin: 10, overtimeEligible: true, isActive: true,
      segments: { create: [{ order: 0, startMin: 8 * 60, endMin: 16 * 60 + 30, breakMin: 60 }] },
    },
  })
  // night shift Sat 22:00 -> Sun 06:00 (crosses midnight)
  const nightShift = await db.shift.create({
    data: {
      name: 'شیفت شب', color: '#7c3aed', lateGraceMin: 15, earlyGraceMin: 15, overtimeEligible: true, isActive: true,
      segments: { create: [{ order: 0, startMin: 22 * 60, endMin: 6 * 60, breakMin: 0 }] }, // 22:00 -> 06:00 (end<start = crosses midnight)
    },
  })
  console.log('shifts:', dayShift.id, nightShift.id)

  const pDay = await db.personnel.create({
    data: { firstName: 'علی', lastName: 'روزکار', personnelCode: '1001', deviceUserId: 1001, departmentId: dep.id, status: 'ACTIVE', defaultShiftId: dayShift.id, hireDate: '1402/10/11', pin: '1101' },
  })
  const pNight = await db.personnel.create({
    data: { firstName: 'نازنین', lastName: 'شبکار', personnelCode: '1002', deviceUserId: 1002, departmentId: dep.id, status: 'ACTIVE', defaultShiftId: nightShift.id, hireDate: '1402/10/11', pin: '1102' },
  })
  const pFree = await db.personnel.create({
    data: { firstName: 'بابک', lastName: 'آزاد', personnelCode: '1003', deviceUserId: 1003, departmentId: dep.id, status: 'ACTIVE', hireDate: '1402/10/11', pin: '1103' },
  })
  console.log('personnel:', pDay.id, pNight.id, pFree.id)

  // ---- devices: one FKATTEND (NP756+) with auto-sync ON, one SBXPC OFF ----
  const devFk = await db.device.create({
    data: {
      name: 'دستگاه ورودی اصلی', type: 'NOVIN_NP', protocolFamily: 'FKATTEND',
      ipAddress: '192.168.1.75', port: 4238, protocol: 'TCP', serialNumber: 'NP756-TEST-1',
      enabled: true, syncIntervalMin: 5, rtEnabled: true, rtPollSec: 30,
      connTimeoutMs: 5000, machineNumber: 1, sdkLicense: 1261,
    },
  })
  const devSbx = await db.device.create({
    data: {
      name: 'دستگاه قدیمی', type: 'NOVIN_NP', protocolFamily: 'SBXPC',
      ipAddress: '192.168.1.76', port: 5005, protocol: 'TCP', serialNumber: 'NP-TEST-2',
      enabled: true, syncIntervalMin: 0, rtEnabled: false, rtPollSec: 30,
    },
  })
  console.log('devices:', devFk.id, devSbx.id)

  // ---- FKATTEND raw punches + projected PunchRecords (exactly what the
  // v1.9.1 pipeline produces: RawPunch keeps inOutModeRaw, PunchRecord.direction=AUTO)
  // day person: Sun 2026-11-29 08:02 IN1(1), 16:28 OUT1(4); Mon 2026-11-30 08:00 IN1, 16:31 OUT1
  // night person: Sat 2026-11-28 22:00 IN1, Sun 06:00 OUT1
  const fkRecords = [
    { enroll: '1001', wall: '2026-11-29T08:02', inOut: 1 },
    { enroll: '1001', wall: '2026-11-29T16:28', inOut: 4 },
    { enroll: '1001', wall: '2026-11-30T08:00', inOut: 1 },
    { enroll: '1001', wall: '2026-11-30T16:31', inOut: 4 },
    { enroll: '1002', wall: '2026-11-28T22:00', inOut: 1 },
    { enroll: '1002', wall: '2026-11-29T06:00', inOut: 4 },
  ]
  for (const r of fkRecords) {
    const t = tehranInstant(r.wall)
    // v1.9.2 semantics: the device-reported direction comes from the VERIFIED
    // FK enum (1..3=IN, 4..6=OUT — src/lib/direction.ts); the raw layer keeps
    // it in RawPunch.direction and the projection stores it on
    // PunchRecord.deviceDirection (display) while direction stays AUTO (engine).
    const devDir = r.inOut >= 1 && r.inOut <= 3 ? 'IN' : r.inOut >= 4 && r.inOut <= 6 ? 'OUT' : null
    await db.rawPunch.create({
      data: {
        deviceSerial: 'NP756-TEST-1', sourceProtocol: 'FKATTEND', enrollNumber: r.enroll,
        punchTime: t, punchTimeRaw: r.wall.replace('T', ' '), inOutModeRaw: r.inOut, verifyModeRaw: 1,
        workCode: '', sourceRecordId: '', rawFingerprint: `seed-${r.enroll}-${r.wall}-${r.inOut}`, dupIndex: 0,
        deviceId: devFk.id, personnelId: r.enroll === '1001' ? pDay.id : pNight.id, matchStatus: 'MATCHED',
        direction: devDir ?? 'UNKNOWN',
        rawPayload: JSON.stringify({ proto: 'fkattend', enrollNumber: Number(r.enroll), verifyMode: 1, inOutMode: r.inOut, timestamp: r.wall.replace('T', ' ') }),
      },
    })
    await db.punchRecord.create({
      data: {
        personId: r.enroll === '1001' ? pDay.id : pNight.id, timestamp: t, direction: 'AUTO', deviceDirection: devDir, source: 'DEVICE',
        deviceId: devFk.id, deviceUserId: Number(r.enroll),
        rawPayload: JSON.stringify({ proto: 'fkattend', enrollNumber: Number(r.enroll), verifyMode: 1, inOutMode: r.inOut, timestamp: r.wall.replace('T', ' ') }),
      },
    })
  }
  console.log('seeded', fkRecords.length, 'FKATTEND punches')

  // leave one unclosed punch for the "no-shift" person (single WILD punch day)
  await db.punchRecord.create({
    data: { personId: pFree.id, timestamp: tehranInstant('2026-11-29T10:15'), direction: 'AUTO', source: 'MANUAL' },
  })

  console.log('SEED DONE')
}

main().catch((e) => { console.error(e); process.exit(1) }).finally(() => db.$disconnect())
