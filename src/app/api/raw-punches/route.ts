import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { parseDayParam, tehranDayRangeInstantWindow } from '@/lib/time'

/**
 * GET /api/raw-punches — v1.3.1 (Phase 1 review fixes 1 & 3), date-ranged in
 * Phase 3 stage 3.
 * Read-only admin surface for the RawPunch landing zone so UNMATCHED and
 * AMBIGUOUS rows are visible for administrator review (they are never
 * auto-assigned and never deleted). Also exposes the RejectedRecord quarantine
 * so no source record disappears without a trace.
 *
 * Query params:
 *   ?from=&to=            — DATE-ONLY business days (YYYY-MM-DD, same contract
 *                           as /api/punches) → the window is the TRUE Tehran-day
 *                           range [Tehran midnight of from, Tehran midnight of
 *                           to+1) — applied SERVER-SIDE, not just in the UI
 *   ?deleted=1             — show TOMBSTONED rows (operational deletes) instead
 *                           of the live ones (Phase 3 stage 6: the received
 *                           record is never destroyed — deletedAt/deletedBy/
 *                           deleteReason stay for the audit)
 *   ?unmatched=1          — only rows without a personnel mapping
 *   ?ambiguous=1          — only rows whose mapping is ambiguous (matchNote set)
 *   ?serial=<serial>      — filter by device serial
 *   ?rejected=1           — list quarantined (malformed) source records instead
 *                           (filtered by receivedAt in the same window)
 *   ?take=<n>             — page size (default 100, max 500)
 *   ?skip=<n>             — offset
 *
 * No device credentials are involved anywhere in this surface.
 */
export async function GET(req: NextRequest) {
  try {
    (await requirePerm('devices.logs'))
    const sp = req.nextUrl.searchParams
    const take = Math.min(Math.max(Number(sp.get('take') ?? 100) || 100, 1), 500)
    const skip = Math.max(Number(sp.get('skip') ?? 0) || 0, 0)
    const serial = sp.get('serial')?.trim() || null

    // Phase 3 stage 3 (item 5): server-side date-range filter — the same
    // date-only contract + Tehran-day instant window the punches read path
    // and the engine use (docs/API-DATE-CONTRACTS.md). The filter REALLY
    // applies in the query, never merely in the UI.
    const from = parseDayParam(sp.get('from'))
    const to = parseDayParam(sp.get('to'))
    if ((sp.get('from') && !from) || (sp.get('to') && !to)) {
      return NextResponse.json({ error: 'بازه تاریخ نامعتبر' }, { status: 400 })
    }
    const hasWindow = Boolean(from && to)
    const punchTimeWindow = hasWindow ? tehranDayRangeInstantWindow(from!, to!) : undefined

    if (sp.get('rejected') === '1') {
      const where = {
        ...(serial ? { deviceSerial: serial } : {}),
        ...(hasWindow ? { receivedAt: punchTimeWindow! } : {}),
      }
      const [rows, total] = await Promise.all([
        db.rejectedRecord.findMany({ where, orderBy: { receivedAt: 'desc' }, take, skip }),
        db.rejectedRecord.count({ where }),
      ])
      return NextResponse.json({ rejected: rows, total })
    }

    const unmatchedOnly = sp.get('unmatched') === '1'
    const ambiguousOnly = sp.get('ambiguous') === '1'
    const serialFilter = serial ? { deviceSerial: serial } : {}
    const windowFilter = hasWindow ? { punchTime: punchTimeWindow! } : {}
    // Phase 3 stage 6: live rows by default; ?deleted=1 flips to the tombstones
    const tombstoneFilter = sp.get('deleted') === '1' ? { deletedAt: { not: null } } : { deletedAt: null }
    const where = {
      ...serialFilter,
      ...windowFilter,
      ...tombstoneFilter,
      ...(unmatchedOnly ? { matchStatus: 'UNMATCHED' } : {}),
      ...(ambiguousOnly ? { matchStatus: 'UNMATCHED', matchNote: { not: null } } : {}),
    }
    const unmatchedWhere = { ...serialFilter, ...windowFilter, ...tombstoneFilter, matchStatus: 'UNMATCHED' }
    const ambiguousWhere = { ...serialFilter, ...windowFilter, ...tombstoneFilter, matchStatus: 'UNMATCHED', matchNote: { not: null } }
    // v1.9.3 (§2): server-side sorting over the full filtered set (bounded to
    // 2000 rows like the other read paths), then pagination.
    const rawSort = sp.get('sortBy') ?? ''
    const rawDir = sp.get('sortDir') === 'asc' ? 'asc' : 'desc'
    const SORTABLE_RAW = {
      punchTime: (a: { punchTime: Date }, b: { punchTime: Date }) => a.punchTime.getTime() - b.punchTime.getTime(),
      serial: (a: { deviceSerial: string }, b: { deviceSerial: string }) => a.deviceSerial.localeCompare(b.deviceSerial, 'fa'),
      enroll: (a: { enrollNumber: string }, b: { enrollNumber: string }) => a.enrollNumber.localeCompare(b.enrollNumber, 'en'),
      match: (a: { matchStatus: string; matchNote: string | null }, b: { matchStatus: string; matchNote: string | null }) =>
        `${a.matchStatus}${a.matchNote ?? ''}`.localeCompare(`${b.matchStatus}${b.matchNote ?? ''}`, 'en'),
    } as const
    const sortKey = (rawSort in SORTABLE_RAW ? rawSort : 'punchTime') as keyof typeof SORTABLE_RAW
    const [rows, total, unmatchedCount, ambiguousCount] = await Promise.all([
      db.rawPunch.findMany({
        where,
        orderBy: { punchTime: 'desc' },
        take: Math.min(2000, skip + take), // sort window covers the requested page, capped
        skip: 0,
        select: {
          id: true,
          deviceSerial: true,
          sourceProtocol: true,
          enrollNumber: true,
          punchTime: true,
          punchTimeRaw: true,
          inOutModeRaw: true,
          verifyModeRaw: true,
          workCode: true,
          sourceRecordId: true,
          matchStatus: true,
          matchNote: true,
          direction: true,
          personnelId: true,
          deviceId: true,
          syncRunId: true,
          importedAt: true,
          deletedAt: true,
          deletedBy: true,
          deleteReason: true,
        },
      }),
      db.rawPunch.count({ where }),
      db.rawPunch.count({ where: unmatchedWhere }),
      db.rawPunch.count({ where: ambiguousWhere }),
    ])
    const cmpRaw = SORTABLE_RAW[sortKey]
    const sortedRows = [...rows].sort((a, b) => (rawDir === 'asc' ? cmpRaw(a, b) : -cmpRaw(a, b)))
    const pagedRows = sortedRows.slice(skip, skip + take)

    return NextResponse.json({ rawPunches: pagedRows, total, unmatchedCount, ambiguousCount })
  } catch (err) {
    return fail(err)
  }
}
