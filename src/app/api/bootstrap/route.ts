import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/auth'
import { fail } from '@/lib/api'
import { jalaliOfInstant, jalaliMonthRange } from '@/lib/time'
import { sanitizeDeviceForApi } from '@/lib/device-secrets'
import { getAccess, can, PUBLIC_SETTING_KEYS } from '@/lib/rbac'
import { isEncryptedSecret } from '@/lib/secret-box'
import { runningPort, runningRealtimePort, toPort } from '@/lib/ports'

export async function GET(req: NextRequest) {
  try {
    const user = await getSessionUser()
    if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
    // v1.10.0 (§2): the bootstrap payload is permission-filtered server-side —
    // the v1.9.3 route returned the WHOLE settings table (including the SMS
    // API key, unmasked!), the device list and the user list to every user.
    const access = await getAccess(user).catch(() => null)
    const perms = access?.allPermissions ? ['*'] : [...(access?.permissions ?? [])]
    const has = (p: string) => !!access && (access.allPermissions || access.permissions.has(p))

    // v1.6.0 (phase 1 stage 3): Tehran "today" via the central tz-aware module —
    // independent of the server machine timezone (was legacy toJalali → server-local getters)
    const now = new Date()
    const { jy, jm, jd } = jalaliOfInstant(now)
    const mr = jalaliMonthRange(jy, jm)
    const [departments, jobTitles, employmentTypes, shifts, rotations, leaveTypes, devices, settings, users, holidays, rules] = await Promise.all([
      db.department.findMany({ orderBy: { name: 'asc' } }),
      db.jobTitle.findMany({ orderBy: { name: 'asc' } }),
      db.employmentType.findMany({ orderBy: { name: 'asc' } }),
      db.shift.findMany({ where: { isActive: true }, include: { segments: { orderBy: { order: 'asc' } } }, orderBy: { name: 'asc' } }),
      db.shiftRotation.findMany({ where: { isActive: true } }),
      db.leaveType.findMany({ orderBy: { name: 'asc' } }),
      db.device.findMany({ orderBy: { name: 'asc' } }),
      db.setting.findMany(),
      db.user.findMany({ select: { id: true, username: true, role: true, fullName: true, active: true, personnelId: true }, orderBy: { username: 'asc' } }),
      db.holiday.findMany({ where: { date: { gte: mr.startMarker, lte: mr.endMarker } }, orderBy: { date: 'asc' } }),
      db.notificationRule.findMany(),
    ])
    const settingsMap: Record<string, string> = {}
    const canEditSettings = has('settings.edit')
    for (const s of settings) {
      // the SMS API key NEVER leaves the process in any form
      if (s.id === 'sms_api_key') continue
      if (!canEditSettings && !PUBLIC_SETTING_KEYS.includes(s.id)) continue
      settingsMap[s.id] = s.value
    }
    return NextResponse.json({
      departments, jobTitles, employmentTypes, shifts, rotations, leaveTypes,
      // v1.3.0: device rows are sanitized — the network password never leaves the process;
      // v1.10.0: the device list itself needs devices.view
      devices: has('devices.view') ? devices.map(sanitizeDeviceForApi) : [],
      users: has('users.view') ? users : [],
      rules: has('notifications.manage_rules') ? rules : [],
      holidays, settings: settingsMap,
      today: { jy, jm, jd },
      // v1.10.0: server-driven UI gating
      access: { roleSlug: access?.roleSlug ?? user.role, roleName: access?.roleName ?? user.role, scopeType: access?.scopeType ?? 'SELF', permissions: perms },
      // v1.12.0: the ports THIS server actually listens on — the browser needs
      // them to open the socket.io feed, and the port is configurable now
      // (installer wizard / Settings → Network). realtimeDirect is decided
      // from the Host header: a request that arrived on the app's own port
      // reached it directly (a LAN client must connect straight to the
      // realtime port); anything else came through the Caddy gateway, which
      // forwards ?XTransformPort=… to the realtime service itself.
      network: {
        port: runningPort(),
        realtimePort: runningRealtimePort(),
        realtimeDirect: toPort((req.headers.get('host') ?? '').split(':').pop()) === runningPort(),
      },
    })
  } catch (err) {
    return fail(err)
  }
}
