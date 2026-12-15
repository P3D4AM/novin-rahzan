import { db } from '@/lib/db'
import { addDays, tehranDayOf } from '@/lib/jalali'
import { recalcDayForPerson } from '@/lib/attendance'
import { enqueuePunchSmsCatchUp } from '@/lib/sms'
import { realtimeSecret } from '@/lib/rt-secret'

// internal emit endpoint (localhost only). HOZOR_RT_URL allows tests to
// point emitRealtime at their own listener without touching production code.
const RT_URL = process.env.HOZOR_RT_URL || 'http://localhost:3004/emit'

/**
 * v1.10.1 (final-audit §6 — security): every event is routed to EXACTLY the
 * rooms of users entitled to hear it — computed from the payload itself, so
 * no call site can accidentally fall back to a global broadcast:
 *   notification      → u:<userId>        (the user's own bell — was a global
 *                                          broadcast of OTHER users' bodies)
 *   punch             → awvall + p:<id>   (ALL-scope attendance viewers +
 *                                          scoped viewers covering that person
 *                                          — was a global anonymous feed)
 *   absence-sweep     → awvall            (managers only)
 *   leave-request     → awvall            (managers only)
 *   anything else     → sys               (authenticated users only — device
 *                                          sync counters carry no person data)
 * The realtime service delivers room-targeted ONLY and requires the shared
 * secret on /emit (see mini-services/realtime/index.js).
 */
function defaultRoomsFor(event: string, payload: unknown): string[] {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  if (event === 'notification') return p.userId ? [`u:${String(p.userId)}`] : []
  if (event === 'punch') return p.personId ? ['awvall', `p:${String(p.personId)}`] : ['awvall']
  if (event === 'absence-sweep' || event === 'leave-request') return ['awvall']
  return ['sys']
}

/** Push an event to the realtime socket.io service (best effort).
 *  v1.10.1: authenticated with the shared install secret + room-targeted. */
export async function emitRealtime(event: string, payload: unknown) {
  try {
    await fetch(RT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${realtimeSecret()}` },
      body: JSON.stringify({ event, payload, rooms: defaultRoomsFor(event, payload) }),
      signal: AbortSignal.timeout(2000),
    })
  } catch {
    // realtime service not running — ignore
  }
}

/**
 * v1.10.0 (§7) — idempotent per-user notification.
 * =====================================================================
 * Fixes over v1.9.3 (docs/AUDIT-v1.10.0.md F1/F2/F4):
 *   * NO role-broadcast rows are created anymore — the roles→users resolution
 *     happens HERE, so every row belongs to exactly ONE user (independent
 *     `read` state, no double rows in the bell);
 *   * `dedupeKey` gives STRUCTURAL idempotency: re-triggering the same logical
 *     event (e.g. LATE|personId|day) is a no-op — the late-notification storm
 *     on every subsequent punch is gone;
 *   * `source` records the event origin for the history view.
 */
export async function notifyUser(input: {
  userId: string
  title: string
  body: string
  type?: string
  refId?: string
  dedupeKey?: string
  source?: string
}): Promise<boolean> {
  const { userId, title, body, type = 'INFO', refId, dedupeKey, source = 'SYSTEM' } = input
  try {
    await db.notification.create({ data: { userId, title, body, type, refId, dedupeKey: dedupeKey ?? null, source } })
  } catch (err) {
    // unique(userId, dedupeKey) violation → this logical event was already
    // delivered to this user: the desired no-op (structural idempotency).
    // v1.10.1 (final-audit §7): the catch is SCOPED to the dedupe violation —
    // any other failure (SQLITE_BUSY, disk error) is LOUD, never silently
    // misreported as "already delivered".
    if ((err as { code?: string })?.code === 'P2002') return false
    console.error('[notify] notification insert failed', err instanceof Error ? err.message : err)
    return false
  }
  await emitRealtime('notification', { userId, title, body, type })
  return true
}

/** Resolve the target roles to their ACTIVE users and notify each of them
 *  (per-user rows only). Returns the number of users actually notified. */
export async function notifyRoles(input: {
  roles: string[]
  title: string
  body: string
  type?: string
  refId?: string
  dedupeKeyPrefix?: string
  source?: string
}): Promise<number> {
  const users = await db.user.findMany({ where: { role: { in: input.roles }, active: true }, select: { id: true } })
  let delivered = 0
  for (const u of users) {
    const ok = await notifyUser({
      userId: u.id,
      title: input.title,
      body: input.body,
      type: input.type,
      refId: input.refId,
      // same logical event per (prefix + user): repeated triggers are no-ops
      dedupeKey: input.dedupeKeyPrefix ? `${input.dedupeKeyPrefix}|${u.id}` : undefined,
      source: input.source,
    })
    if (ok) delivered++
  }
  return delivered
}

/** Fire after a new punch is recorded: evaluate rules + emit live feed */
export async function onPunchRecorded(input: {
  personId: string
  personName: string
  timestamp: Date
  direction: string
  source: string
}) {
  const { personId, personName, timestamp } = input
  await emitRealtime('punch', {
    personId,
    personName,
    timestamp: timestamp.toISOString(),
    direction: input.direction,
    source: input.source,
  })

  const rules = await db.notificationRule.findMany({ where: { enabled: true } })

  // v1.10.1 (final-audit §7): the rule that GATES late notifications is now
  // the one the UI actually exposes («تأخیر» / type LATE — the threshold input
  // renders only for LATE rows). The v1.9.3 CHECKIN fallback keeps pre-1.10.1
  // installs working when only the old rule row exists; a fresh seed (which
  // enables LATE and disables CHECKIN) finally produces late notifications.
  const lateRule = rules.find((r) => r.type === 'LATE') ?? rules.find((r) => r.type === 'CHECKIN')
  if (lateRule && lateRule.scope === 'ALL') {
    // thresholdMin = minutes to consider "late notification"
    const today = tehranDayOf(timestamp)
    await recalcDayForPerson(personId, timestamp, input.direction)
    const daily = await db.dailyAttendance.findUnique({
      where: { personId_date: { personId, date: today } },
    })
    if (daily && daily.lateMinutes > (lateRule.thresholdMin || 0) && (lateRule.thresholdMin || 0) >= 0) {
      const mins = daily.lateMinutes
      // v1.10.0 (§7): dedupeKey LATE|person|day — the first late punch of the
      // day notifies; further punches CANNOT re-notify (v1.9.3 spammed one
      // notification per punch).
      await notifyRoles({
        roles: [lateRule.notifyRole],
        title: `تأخیر ${personName}`,
        body: `${personName} امروز با ${mins} دقیقه تأخیر وارد شد.`,
        type: 'LATE',
        dedupeKeyPrefix: `LATE|${personId}|${today.toISOString().slice(0, 10)}`,
        source: 'RULE',
      })
    }
  }

  // v1.9.3 (§9): SMS catch-up enqueue AFTER the recalc (the effective
  // direction is then known). Fire-and-forget, structurally deduped and
  // internally guarded — an SMS problem can never fail the punch request.
  await enqueuePunchSmsCatchUp({ personId, since: new Date(timestamp.getTime() - 60_000) }).catch(() => {})
}

/** Daily absence sweep: called manually or by cron-like endpoint */
export async function runAbsenceSweep() {
  const today = tehranDayOf(new Date())
  const day = addDays(today, -1) // check yesterday (fully passed)
  const rules = await db.notificationRule.findMany({ where: { enabled: true, type: 'ABSENT' } })
  const absentRule = rules[0]
  if (!absentRule) return { checked: 0, absents: 0 }

  const persons = await db.personnel.findMany({ where: { status: 'ACTIVE' } })
  let absents = 0
  for (const p of persons) {
    const daily = await db.dailyAttendance.findUnique({
      where: { personId_date: { personId: p.id, date: day } },
    })
    if (!daily) continue
    if (daily.status === 'ABSENT') {
      absents++
      // v1.10.0 (§7): dedupeKey ABSENT|person|day + Jalali date in the text
      // (the v1.9.3 version printed a raw Gregorian ISO date).
      const { formatJalaliMarker } = await import('@/lib/time')
      const jalaliDay = formatJalaliMarker(day, { fa: true })
      await notifyRoles({
        roles: [absentRule.notifyRole],
        title: `غیبت ${p.firstName} ${p.lastName}`,
        body: `برای ${p.firstName} ${p.lastName} در تاریخ ${jalaliDay} غیبت ثبت شد.`,
        type: 'ABSENT',
        dedupeKeyPrefix: `ABSENT|${p.id}|${day.toISOString().slice(0, 10)}`,
        source: 'RULE',
      })
    }
  }
  await emitRealtime('absence-sweep', { absents, date: day.toISOString() })
  return { checked: persons.length, absents }
}

export async function onLeaveRequest(requestId: string) {
  const rules = await db.notificationRule.findMany({ where: { enabled: true, type: 'LEAVE_REQUEST' } })
  const rule = rules[0]
  const req = await db.leaveRequest.findUnique({ where: { id: requestId }, include: { person: true } })
  if (!req || !rule) return
  const fullName = `${req.person.firstName} ${req.person.lastName}`
  await notifyRoles({
    roles: [rule.notifyRole],
    title: 'درخواست مرخصی جدید',
    body: `${fullName} درخواست مرخصی ثبت کرد (${req.kind === 'DAILY' ? 'روزانه' : 'ساعتی'}).`,
    type: 'LEAVE_REQUEST',
    refId: requestId,
    dedupeKeyPrefix: `LEAVE_REQ|${requestId}`,
    source: 'RULE',
  })
  await emitRealtime('leave-request', { requestId, fullName, kind: req.kind })
}

/**
 * v1.4.3 (addendum P4): notifications for newly imported device punches.
 *
 * Rules implemented:
 *   * only NEW rows are considered — selected by syncRunId (a re-sync that
 *     imports nothing new can never re-notify: dedupe by construction);
 *   * matched punches notify ONLY the punched person's own user account
 *     (EMPLOYEE never sees other people's punches in their notifications);
 *   * punches of personnel WITHOUT a linked user account notify nobody
 *     (the reports carry them);
 *   * UNMATCHED punches notify admins (ADMIN + SUPER_ADMIN) with ONE
 *     aggregated row per run — they are kept, visible and auto-rematch later;
 *   * the direction is deliberately NOT mentioned anywhere: it stays UNKNOWN
 *     until the vendor meaning of InOutModeRaw is confirmed;
 *   * per user per run: ONE aggregated notification (no 30-row spam when a
 *     poll delivers several punches).
 */
export async function createPunchNotifications(input: {
  runId: string
  deviceName: string
}): Promise<{ userNotifications: number; adminNotifications: number; usersNotified: number }> {
  const rows = await db.rawPunch.findMany({
    where: { syncRunId: input.runId, matchStatus: 'MATCHED' },
    select: { punchTime: true, personnelId: true, personnel: { select: { user: { select: { id: true } } } } },
  })
  const perUser = new Map<string, { count: number; lastAt: Date }>()
  for (const r of rows) {
    const uid = r.personnel?.user?.id
    if (!uid) continue // no linked user account — reports carry the data
    const cur = perUser.get(uid) ?? { count: 0, lastAt: r.punchTime }
    cur.count++
    if (r.punchTime > cur.lastAt) cur.lastAt = r.punchTime
    perUser.set(uid, cur)
  }
  const fmt = new Intl.DateTimeFormat('fa-IR', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tehran' })
  for (const [uid, agg] of perUser) {
    await notifyUser({
      userId: uid,
      title: 'تردد جدید ثبت شد',
      body: `${agg.count === 1 ? 'یک تردد جدید' : `${agg.count.toLocaleString('fa-IR')} تردد جدید`} شما از دستگاه «${input.deviceName}» دریافت شد — آخرین ساعت ${fmt.format(agg.lastAt)}.`,
      type: 'PUNCH',
      // one notification per user per RUN (aggregated)
      dedupeKey: `PUNCH_RUN|${input.runId}|${uid}`,
      source: 'SYSTEM',
    })
  }
  const unmatched = await db.rawPunch.count({ where: { syncRunId: input.runId, matchStatus: 'UNMATCHED' } })
  let adminNotifications = 0
  if (unmatched > 0) {
    const n = await notifyRoles({
      roles: ['ADMIN', 'SUPER_ADMIN'],
      title: 'تردد بدون تطبیق دریافت شد',
      body: `${unmatched.toLocaleString('fa-IR')} تردد بدون تطبیق کارمند از دستگاه «${input.deviceName}» دریافت و نگه‌داشته شد (حذف نمی‌شود) — با تعریف پرسنل مربوط، خودکار تطبیق می‌خورد.`,
      type: 'UNMATCHED_PUNCH',
      dedupeKeyPrefix: `UNMATCHED_RUN|${input.runId}`,
      source: 'SYSTEM',
    })
    adminNotifications = n > 0 ? 1 : 0
  }
  return { userNotifications: perUser.size, adminNotifications, usersNotified: perUser.size }
}
