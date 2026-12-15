import { NextRequest, NextResponse } from 'next/server'
import type { Personnel } from '@prisma/client'
import { db } from '@/lib/db'
import { fail } from '@/lib/api'
import { onPunchRecorded } from '@/lib/notify'
import { recalcDayForPerson } from '@/lib/attendance'
import { tehranTodayWindow } from '@/lib/time'

/**
 * v1.10.1 (final-audit §6): PIN brute-force guard for the SHARED-DEVICE kiosk.
 * The endpoint stays unauthenticated BY DESIGN (a wall terminal has no login),
 * but wrong code+PIN pairs are rate-limited: after 5 consecutive failures on
 * the same personnel code the code is locked out for 5 minutes (in-memory,
 * per-process — a single-process Windows install). Correct attempts reset the
 * counter. The error wording is IDENTICAL for locked and wrong (no oracle).
 */
const PIN_MAX_FAILURES = 5
const PIN_LOCKOUT_MS = 5 * 60 * 1000
const pinFailures = new Map<string, { count: number; lockedUntil: number }>()

function pinLocked(code: string): boolean {
  const rec = pinFailures.get(code)
  if (!rec) return false
  if (rec.lockedUntil > Date.now()) return true
  if (rec.lockedUntil && rec.lockedUntil <= Date.now()) pinFailures.delete(code)
  return false
}

function recordPinFailure(code: string): void {
  const rec = pinFailures.get(code) ?? { count: 0, lockedUntil: 0 }
  rec.count += 1
  if (rec.count >= PIN_MAX_FAILURES) {
    rec.lockedUntil = Date.now() + PIN_LOCKOUT_MS
    rec.count = 0
  }
  pinFailures.set(code, rec)
}

/** Kiosk punch: POST { mode: "pin" | "qr", code?, pin?, token? } — no auth needed (shared device) */
export async function POST(req: NextRequest) {
  try {
    const b = await req.json()
    let person: Personnel | null = null
    if (b.mode === 'pin') {
      if (!b.code || !b.pin) return NextResponse.json({ error: 'کد پرسنلی و پین الزامی است' }, { status: 400 })
      const codeKey = String(b.code).trim()
      if (pinLocked(codeKey)) {
        return NextResponse.json({ error: 'کد پرسنلی یا پین اشتباه است' }, { status: 404 })
      }
      person = await db.personnel.findFirst({ where: { personnelCode: codeKey, pin: String(b.pin).trim() } })
      if (!person) {
        recordPinFailure(codeKey)
        return NextResponse.json({ error: 'کد پرسنلی یا پین اشتباه است' }, { status: 404 })
      }
      pinFailures.delete(codeKey) // success clears the slate
    } else if (b.mode === 'qr') {
      if (!b.token) return NextResponse.json({ error: 'توکن QR نامعتبر است' }, { status: 400 })
      person = await db.personnel.findFirst({ where: { qrToken: String(b.token).trim() } })
      if (!person) return NextResponse.json({ error: 'کد QR نامعتبر است' }, { status: 404 })
    } else {
      return NextResponse.json({ error: 'حالت نامعتبر' }, { status: 400 })
    }

    if (person.status !== 'ACTIVE') {
      return NextResponse.json({ error: 'وضعیت این پرسنل فعال نیست' }, { status: 403 })
    }

    // find today's punches to determine direction
    // v1.6.0 (phase 1 stage 3) intended a Tehran-day window but the marker is
    // UTC-midnight, so the instant window was the UTC calendar day (displaced
    // +3:30 from Tehran midnight — Tehran 00:00–03:29 punches were missed for
    // the direction flip and the NEXT day's early punches were counted).
    // Phase 2 S5 (host-tz independence / day-boundary correctness): the window
    // is now the TRUE Tehran day [Tehran midnight, next Tehran midnight) — the
    // same day convention the engine attributes fallback punches with and
    // /api/me uses (docs/PHASE2-S5-AUDIT.md item S5-A6).
    //
    // v1.9.2 fix: the alternation is now by PARITY of today's punch COUNT
    // (1st registration of the day = IN, 2nd = OUT, …) — the DOCUMENTED design
    // («تناوب IN/OUT هر ثبت در همان روز»). The old "flip when the LAST punch
    // was IN" rule produced two consecutive INs whenever the previous punch
    // came from a direction-less source (device punches are AUTO), because
    // AUTO ≠ IN and the kiosk fell back to IN again. Parity cannot get stuck
    // regardless of what the other sources stored.
    const { start: dayStart, end: dayEnd } = tehranTodayWindow()
    const todayCount = await db.punchRecord.count({
      where: { personId: person.id, timestamp: { gte: dayStart, lt: dayEnd } },
    })
    const direction = todayCount % 2 === 0 ? 'IN' : 'OUT'

    const now = new Date()
    // dedupe: same source within 60s
    const dup = await db.punchRecord.findFirst({
      where: { personId: person.id, timestamp: { gte: new Date(now.getTime() - 60000) }, source: b.mode === 'qr' ? 'QR' : 'KIOSK' },
    })
    if (dup) {
      return NextResponse.json({ error: 'ثبت مکرر! لطفاً یک دقیقه صبر کنید', person: { name: `${person.firstName} ${person.lastName}` } }, { status: 429 })
    }

    const punch = await db.punchRecord.create({
      data: { personId: person.id, timestamp: now, direction, source: b.mode === 'qr' ? 'QR' : 'KIOSK' },
    })
    await recalcDayForPerson(person.id, now)
    await onPunchRecorded({
      personId: person.id,
      personName: `${person.firstName} ${person.lastName}`,
      timestamp: now,
      direction,
      source: b.mode === 'qr' ? 'QR' : 'KIOSK',
    })
    return NextResponse.json({
      ok: true,
      direction,
      person: { id: person.id, name: `${person.firstName} ${person.lastName}`, code: person.personnelCode },
      timestamp: punch.timestamp,
    })
  } catch (err) {
    return fail(err)
  }
}
