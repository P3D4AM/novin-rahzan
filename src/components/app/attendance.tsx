'use client'

import { Fragment, useEffect, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { SessionUser, Bootstrap, api, DailyRecordT, STATUS_FA, STATUS_COLOR, Person, full_name, hasPerm } from './types'
import { JalaliDatePicker, TimeInput, faTime, faDigits, durationFa, gregKeyToJalaliWithWeekday } from './jalali-ui'
import { tehranTodayMarker, addDaysMarker, markerKey, tehranWallClockStringToInstant, formatJalaliInstant, formatJalaliInstantWithWeekday, dayMarkerOf, formatTehranTime, jalaliOfMarker, jalaliMonthRange } from '@/lib/time'
import { useToast } from '@/hooks/use-toast'
import { RefreshCw, Pencil, Search, Loader2, Trash2, Plus, Calculator, CheckSquare } from 'lucide-react'
import { Checkbox } from '@/components/ui/checkbox'
import { Textarea } from '@/components/ui/textarea'
import { useCalendar, CalendarDayBadge } from './calendar-ui'
import { useTableSort, useServerSort, SortableHead } from './sort-utils'
import { DAY_DISPLAY_COLOR, DAY_DISPLAY_FA, dayDisplayStatus, REVIEW_OUTCOME_FA, REVIEW_OUTCOMES } from './types'

interface Props { user: SessionUser; boot: Bootstrap; reloadBoot: () => void }

export function AttendanceView({ user, boot, reloadBoot, dataVersion }: Props & { dataVersion?: number }) {
  // v1.10.0 (§2): permission-driven UI — boot.access is SERVER-provided and
  // every API re-checks, so hiding here is cosmetic only. The raw-punch
  // (device landing zone) tab needs devices.logs.
  const canSeeRawPunches = hasPerm(boot.access, 'devices.logs')
  return (
    <Tabs defaultValue="daily" dir="rtl">
      <TabsList className="mb-4">
        <TabsTrigger value="daily">کارکرد روزانه</TabsTrigger>
        {/* Phase 3 stage 3 (item 5): architecture made honest — this tab shows
            PunchRecord (the OPERATIONAL attendance layer), so its title says so;
            the RawPunch device landing zone has its own tab below. */}
        <TabsTrigger value="punches">ترددها (عملیاتی)</TabsTrigger>
        {canSeeRawPunches && <TabsTrigger value="raw">ترددهای خام دستگاه</TabsTrigger>}
      </TabsList>
      <TabsContent value="daily"><DailyTab boot={boot} user={user} dataVersion={dataVersion} /></TabsContent>
      <TabsContent value="punches"><PunchesTab boot={boot} user={user} reloadBoot={reloadBoot} dataVersion={dataVersion} /></TabsContent>
      {/* RawPunch: the traceable device history (landing zone) — admins only
          (the API enforces ADMIN too); UNMATCHED/AMBIGUOUS rows and the
          quarantine are never hidden from the administrator. */}
      {canSeeRawPunches && <TabsContent value="raw"><RawPunchTab dataVersion={dataVersion} /></TabsContent>}
    </Tabs>
  )
}

/* ---------------- daily attendance ---------------- */
// v1.6.0 (phase 1 stage 4): Tehran-based today/defaults via the central module
// (was new Date().toISOString().slice(0,10) — UTC date, browser-tz sensitive)
function tehranTodayKey() { return markerKey(tehranTodayMarker()) }
function tehranDaysAgoKey(n: number) { return markerKey(addDaysMarker(tehranTodayMarker(), -n)) }

/* ---------------- Phase 3 stage 3 (item 5): date-range presets ------------- */
export interface RangeSel { preset: string; from: string; to: string }

function rangeForPreset(preset: string): { from: string; to: string } {
  const today = tehranTodayKey()
  switch (preset) {
    case 'today': return { from: today, to: today }
    case 'd7': return { from: tehranDaysAgoKey(6), to: today }
    case 'd30': return { from: tehranDaysAgoKey(29), to: today }
    case 'd90': return { from: tehranDaysAgoKey(89), to: today }
    case 'month': {
      const { jy, jm } = jalaliOfMarker(tehranTodayMarker())
      const mr = jalaliMonthRange(jy, jm)
      return { from: markerKey(mr.startMarker), to: today }
    }
    default: return { from: tehranDaysAgoKey(6), to: today }
  }
}

/** Preset selector (امروز/۷/۳۰/۹۰ روز/ماه جاری/دلخواه) + custom Jalali pickers —
 *  shared by the punches and raw-punch tabs; the selected range is REALLY
 *  sent to the API (server-side filtering), never display-only. */
function RangePresets({ value, onChange }: { value: RangeSel; onChange: (v: RangeSel) => void }) {
  const onPreset = (preset: string) => {
    if (preset === 'custom') onChange({ preset, from: value.from, to: value.to })
    else onChange({ preset, ...rangeForPreset(preset) })
  }
  return (
    <div className="flex items-center gap-1.5 text-xs">
      <Select value={value.preset} onValueChange={onPreset}>
        <SelectTrigger className="w-32 h-8"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="today" className="text-xs">امروز</SelectItem>
          <SelectItem value="d7" className="text-xs">۷ روز اخیر</SelectItem>
          <SelectItem value="d30" className="text-xs">۳۰ روز اخیر</SelectItem>
          <SelectItem value="d90" className="text-xs">۹۰ روز اخیر</SelectItem>
          <SelectItem value="month" className="text-xs">ماه جاری</SelectItem>
          <SelectItem value="custom" className="text-xs">بازه دلخواه</SelectItem>
        </SelectContent>
      </Select>
      {value.preset === 'custom' && (
        <>
          <span className="text-muted-foreground">از</span>
          <div className="w-32"><JalaliDatePicker value={value.from} onChange={(from) => onChange({ ...value, from })} /></div>
          <span className="text-muted-foreground">تا</span>
          <div className="w-32"><JalaliDatePicker value={value.to} onChange={(to) => onChange({ ...value, to })} /></div>
        </>
      )}
    </div>
  )
}

function DailyTab({ boot, user, dataVersion }: { boot: Bootstrap; user: SessionUser; dataVersion?: number }) {
  const today = boot.today
  const [from, setFrom] = useState(tehranDaysAgoKey(6))
  const [to, setTo] = useState(tehranTodayKey())
  const [dept, setDept] = useState('all')
  const [status, setStatus] = useState('all')
  // v1.10.0 (§5): server-side تأخیر/تعجیل filters — '1' = only days with,
  // '0' = only days without (wired into the /api/attendance query, never
  // display-only; the page resets to 1 on change).
  const [late, setLate] = useState('all')
  const [early, setEarly] = useState('all')
  // v1.10.1 (final-audit §8-item5/9): OR-combined problem-days filter + review filter
  const [anyFlag, setAnyFlag] = useState('all')
  const [review, setReview] = useState('all')
  const [q, setQ] = useState('')
  const [records, setRecords] = useState<DailyRecordT[]>([])
  // v1.10.1 (final-audit §8-item7): the API's TRUE totals — the honest
  // truncation notice instead of silently paging a subset of the data.
  const [resultTotal, setResultTotal] = useState<number | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(false)
  const [recalcOpen, setRecalcOpen] = useState(false)
  const [recalcBusy, setRecalcBusy] = useState(false)
  const [page, setPage] = useState(1)
  const pageSize = 100
  const { toast } = useToast()
  // v1.10.0 (§2): per-permission gating (boot.access is server-provided; the
  // API re-checks each operation — hiding here is cosmetic only).
  const can = (p: string) => hasPerm(boot.access, p)
  const canOverride = can('attendance.override') // اصلاح دستی روز (bulk override)
  const canDelete = can('attendance.delete')     // حذف گروهی رکوردهای روزانه
  const canReview = can('attendance.review')     // بازبینی روز غیرعادی
  // بازمحاسبهٔ بازه recalcs ALL active personnel company-wide — the affordance
  // only makes sense for org-wide users (scopeType === 'ALL').
  const canRecalc = can('attendance.edit') && boot.access.scopeType === 'ALL'
  const canSel = canOverride || canDelete        // checkbox column = bulk ops
  // Phase 3 stage 6 (item 6): bulk selection + OVERRIDE edit on the derived rows
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkOpen, setBulkOpen] = useState<'edit' | 'delete' | null>(null)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [ovStatus, setOvStatus] = useState('')
  const [ovWorked, setOvWorked] = useState('')
  const [ovLate, setOvLate] = useState('')
  const [ovEarly, setOvEarly] = useState('')
  const [ovNote, setOvNote] = useState('')
  const [bulkReason, setBulkReason] = useState('')
  const toggleSel = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  // v1.9.3 (§4): manager review of an abnormal day
  const [reviewRow, setReviewRow] = useState<DailyRecordT | null>(null)

  // v1.9.0 — local calendar decoration for the visible range (offline-safe;
  // occasions/holidays NEVER alter the computed values shown here)
  const cal = useCalendar(from, to)

  const runDailyBulk = async (op: 'edit' | 'delete' | 'clear') => {
    const ids = [...selected]
    if (!ids.length) return
    setBulkBusy(true)
    try {
      const body = op === 'delete'
        ? { entity: 'daily', action: 'delete', ids, reason: bulkReason }
        : op === 'clear'
          ? { entity: 'daily', action: 'edit', ids, clear: true }
          : {
              entity: 'daily', action: 'edit', ids,
              ...(ovStatus ? { status: ovStatus } : {}),
              ...(ovWorked.trim() ? { workedMinutes: Number(ovWorked) } : {}),
              ...(ovLate.trim() ? { lateMinutes: Number(ovLate) } : {}),
              ...(ovEarly.trim() ? { earlyLeaveMinutes: Number(ovEarly) } : {}),
              ...(ovNote.trim() ? { note: ovNote } : {}),
            }
      const res = await api<{ ok: boolean; overridden?: number; cleared?: number; deleted?: number; notFound?: string[] }>('/api/bulk-ops', { method: 'POST', body: JSON.stringify(body) })
      const done = op === 'delete' ? res.deleted ?? 0 : res.overridden ?? res.cleared ?? 0
      toast({
        title: op === 'delete' ? 'حذف گروهی انجام شد' : op === 'clear' ? 'اصلاحات دستی پاک شد' : 'اصلاح دستی گروهی ثبت شد',
        description: `${faDigits(done)} رکورد${res.notFound?.length ? ` · ${faDigits(res.notFound.length)} یافت نشد` : ''} — در AuditLog ثبت شد.${op === 'edit' ? ' اصلاح دستی در بازمحاسبه‌های بعدی حفظ می‌شود.' : ''}`,
      })
      setSelected(new Set())
      setBulkOpen(null)
      setBulkReason('')
      load()
    } catch (err) {
      toast({ title: 'خطا در عملیات گروهی', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBulkBusy(false) }
  }

  // Phase 3 stage 4 (item 8): the admin's RANGE RECALCULATION operation — the
  // engine materializes a DailyAttendance row for EVERY (person × day) of the
  // range (ABSENT/OFF/HOLIDAY/LEAVE even without punches), idempotent upserts
  // never duplicate rows and never silently rewrite other days (the engine's
  // dated-history + assignment resolution decides each day's shift as-of).
  const runRangeRecalc = async () => {
    setRecalcBusy(true)
    try {
      const res = await api<{ ok: boolean; count: number }>('/api/attendance', { method: 'POST', body: JSON.stringify({ from, to }) })
      toast({ title: 'بازمحاسبه انجام شد', description: `${faDigits(res.count)} روز/شخصیت برای بازهٔ ${from} تا ${to} محاسبه شد — روزهای بدون تردد با وضعیت متناسب (غیبت/تعطیلی/مرخصی) تولید شدند.` })
      load()
    } catch (err) {
      toast({ title: 'خطا در بازمحاسبه', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setRecalcBusy(false); setRecalcOpen(false) }
  }

  const load = async () => {
    setLoading(true)
    try {
      const res = await api<{ records: DailyRecordT[]; total?: number; truncated?: boolean }>(`/api/attendance?from=${from}&to=${to}&departmentId=${dept === 'all' ? '' : dept}&status=${status === 'all' ? '' : status}&late=${late === 'all' ? '' : late}&early=${early === 'all' ? '' : early}&anyFlag=${anyFlag === '1' ? '1' : ''}&review=${review === '1' ? '1' : ''}`)
      setRecords(res.records)
      setResultTotal(typeof res.total === 'number' ? res.total : null)
      setTruncated(!!res.truncated)
    } finally { setLoading(false) }
  }
  useEffect(() => { load()   }, [from, to, dept, status, late, early, anyFlag, review])
  // v1.4.3 (addendum P4): device-sync events refetch the report WITHOUT a
  // manual page refresh (role-scoped data comes from the API — no names are
  // broadcast over the socket)
  useEffect(() => { load()   }, [dataVersion])

  const filtered = records.filter((r) => {
    if (q) {
      const name = `${r.person?.firstName ?? ''} ${r.person?.lastName ?? ''}`
      if (!name.includes(q) && !(r.person?.personnelCode ?? '').includes(q)) return false
    }
    return true
  })
  // v1.10.1 (final-audit §8-item9): one display-status resolver for the whole
  // tab — a materialized Friday shows «جمعه (تعطیل هفتگی)» (not the generic
  // «تعطیلی»), a sick leave shows «مرخصی استعلاجی» (the leaveType relation now
  // rides along in /api/attendance), and the sort key uses the SAME label the
  // user sees (no hidden-enum ordering).
  const displayStatusOf = (r: DailyRecordT) => dayDisplayStatus({
    status: r.status,
    lateMinutes: r.lateMinutes,
    earlyLeaveMinutes: r.earlyLeaveMinutes,
    leaveTypeSick: (r.leaveType as { isSick?: boolean } | null)?.isSick,
    // markers are UTC midnights of Tehran days; Tehran Friday = UTC weekday 5
    fridayOnly: r.status === 'OFF' && new Date(r.date).getUTCDay() === 5,
  })
  // v1.9.3 (§2): smart sorting over the WHOLE filtered dataset (dates by
  // temporal value, names with the Persian locale, empties always last),
  // applied BEFORE pagination so every page shows the true order.
  const { sorted, sortState, onHeaderClick } = useTableSort(filtered, {
    date: (r) => new Date(r.date).getTime(),
    person: (r) => `${r.person?.lastName ?? ''} ${r.person?.firstName ?? ''}`,
    firstIn: (r) => (r.firstIn ? new Date(r.firstIn).getTime() : null),
    lastOut: (r) => (r.lastOut ? new Date(r.lastOut).getTime() : null),
    worked: (r) => r.workedMinutes,
    late: (r) => r.lateMinutes,
    early: (r) => r.earlyLeaveMinutes,
    ot: (r) => r.overtimeMinutes,
    shift: (r) => r.shift?.name ?? '',
    // v1.10.1 (§8-item10): sort by the PERSIAN label the user actually sees
    status: (r) => DAY_DISPLAY_FA[displayStatusOf(r)],
  }, 'date', 'desc')
  const paged = sorted.slice((page - 1) * pageSize, page * pageSize)
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize))

  const totals = {
    worked: records.reduce((a, r) => a + r.workedMinutes, 0),
    ot: records.reduce((a, r) => a + r.overtimeMinutes, 0),
    late: records.reduce((a, r) => a + r.lateMinutes, 0),
    early: records.reduce((a, r) => a + (r.earlyLeaveMinutes ?? 0), 0),
    absent: records.filter((r) => r.status === 'ABSENT').length,
  }

  return (
    <div className="space-y-4">
      <BulkBar count={selected.size} onClear={() => setSelected(new Set())} onEdit={canOverride ? () => setBulkOpen('edit') : undefined} onDelete={canDelete ? () => setBulkOpen('delete') : undefined} busy={bulkBusy} />
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-44">
          <Search className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input placeholder="جستجوی نام یا کد…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1) }} className="pr-9" />
        </div>
        <Select value={dept} onValueChange={(v) => { setDept(v); setPage(1) }}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همه دپارتمان‌ها</SelectItem>
            {boot.departments.map((d) => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1) }}>
          <SelectTrigger className="w-32"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همه وضعیت‌ها</SelectItem>
            <ObjectEntries obj={STATUS_FA} />
          </SelectContent>
        </Select>
        {/* v1.10.0 (§5): server-side تأخیر/تعجیل filters — wired into the
            /api/attendance query string (page resets to 1 on change) */}
        <Select value={late} onValueChange={(v) => { setLate(v); setPage(1) }}>
          <SelectTrigger className="w-32"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">تأخیر: همه</SelectItem>
            <SelectItem value="1">دارای تأخیر</SelectItem>
            <SelectItem value="0">بدون تأخیر</SelectItem>
          </SelectContent>
        </Select>
        <Select value={early} onValueChange={(v) => { setEarly(v); setPage(1) }}>
          <SelectTrigger className="w-32"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">تعجیل: همه</SelectItem>
            <SelectItem value="1">دارای تعجیل</SelectItem>
            <SelectItem value="0">بدون تعجیل</SelectItem>
          </SelectContent>
        </Select>
        {/* v1.10.1 (§8-item5): OR combination — «دارای تأخیر یا تعجیل» in one
            server-side filter (the task's "show employees with late OR early
            in the selected range" requirement). */}
        <Select value={anyFlag} onValueChange={(v) => { setAnyFlag(v); setPage(1) }}>
          <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">تأخیر/تعجیل: همه</SelectItem>
            <SelectItem value="1">دارای تأخیر یا تعجیل</SelectItem>
          </SelectContent>
        </Select>
        {/* v1.10.1 (§8-item9): review-needed filter in the daily tab too */}
        <Select value={review} onValueChange={(v) => { setReview(v); setPage(1) }}>
          <SelectTrigger className="w-32"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">بازبینی: همه</SelectItem>
            <SelectItem value="1">نیازمند بازبینی</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">از</span>
          {/* v1.10.1 (§8-item12): a range change resets the page — page 3 of the
              old range must never land on an empty page of the new one */}
          <div className="w-32"><JalaliDatePicker value={from} onChange={(v) => { setFrom(v); setPage(1) }} /></div>
          <span className="text-muted-foreground">تا</span>
          <div className="w-32"><JalaliDatePicker value={to} onChange={(v) => { setTo(v); setPage(1) }} /></div>
        </div>
        {canRecalc && (
          <Button variant="outline" size="sm" onClick={() => setRecalcOpen(true)} className="gap-1.5" title="بازمحاسبهٔ همهٔ روزهای بازه برای همهٔ پرسنل فعال — روزهای بدون تردد هم با وضعیت مناسب (غیبت/تعطیلی/مرخصی) ساخته می‌شوند">
            <Calculator className="h-4 w-4" /> بازمحاسبهٔ بازه
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={load} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></Button>
      </div>

      <Dialog open={recalcOpen} onOpenChange={setRecalcOpen}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader>
            <DialogTitle>بازمحاسبهٔ بازه‌ای کارکرد روزانه</DialogTitle>
          </DialogHeader>
          <div className="text-sm space-y-2">
            <p>برای همهٔ پرسنل فعال، بازهٔ <b dir="ltr">{from}</b> تا <b dir="ltr">{to}</b> دوباره محاسبه می‌شود:</p>
            <ul className="text-xs text-muted-foreground list-disc pr-5 space-y-1">
              <li>برای هر روزِ مشمول شیفت، حتی بدون تردد، رکورد با وضعیت متناسب (غیبت، تعطیلی، مرخصی) ساخته می‌شود.</li>
              <li>رکوردهای تکراری ایجاد نمی‌شوند (به‌روزرسانی همان رکورد است) و رکوردهای روزهای دیگر بازه تغییر نمی‌کنند.</li>
              <li>شیفت هر روز از تاریخچهٔ تخصیص‌ها/شیفت پیش‌فرضِ همان روز خوانده می‌شود.</li>
            </ul>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRecalcOpen(false)}>انصراف</Button>
            <Button onClick={runRangeRecalc} disabled={recalcBusy} className="gap-1.5">{recalcBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} اجرای بازمحاسبه</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Phase 3 stage 6 (item 6): bulk OVERRIDE edit + bulk delete on the derived rows */}
      <Dialog open={bulkOpen === 'edit'} onOpenChange={(o) => { if (!o && !bulkBusy) setBulkOpen(null) }}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader><DialogTitle>اصلاح دستی گروهی {faDigits(selected.size)} روز</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="rounded-md bg-muted/60 border p-3 text-xs leading-5 text-muted-foreground">
              کارکرد روزانه دادهٔ <b>مشتق‌شده</b> است؛ این اصلاح به‌صورت <b>Override ثبت‌شده</b> اعمال می‌شود و در بازمحاسبه‌های بعدی <b>حفظ می‌شود</b> (و با پاک‌کردن آن، مقادیر محاسباتی برمی‌گردند). مقادیر قبلی در AuditLog ثبت می‌شوند.
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1.5">
                <Label className="text-xs">وضعیت (اختیاری)</Label>
                <Select value={ovStatus} onValueChange={setOvStatus}>
                  <SelectTrigger><SelectValue placeholder="بدون تغییر" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">بدون تغییر</SelectItem>
                    <ObjectEntries obj={STATUS_FA} />
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5"><Label className="text-xs">کارکرد (دقیقه، اختیاری)</Label><Input dir="ltr" type="number" min={0} max={1440} value={ovWorked} onChange={(e) => setOvWorked(e.target.value)} /></div>
              <div className="space-y-1.5"><Label className="text-xs">تأخیر (دقیقه، اختیاری)</Label><Input dir="ltr" type="number" min={0} max={1440} value={ovLate} onChange={(e) => setOvLate(e.target.value)} /></div>
              <div className="space-y-1.5"><Label className="text-xs">خروج زودهنگام (دقیقه، اختیاری)</Label><Input dir="ltr" type="number" min={0} max={1440} value={ovEarly} onChange={(e) => setOvEarly(e.target.value)} /></div>
            </div>
            <div className="space-y-1.5"><Label className="text-xs">یادداشت (اختیاری — جایگزین یادداشت محاسباتی می‌شود)</Label><Input dir="rtl" value={ovNote} onChange={(e) => setOvNote(e.target.value)} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkOpen(null)} disabled={bulkBusy}>انصراف</Button>
            <Button variant="outline" onClick={() => runDailyBulk('clear')} disabled={bulkBusy} className="gap-1">پاک‌کردن اصلاحات (بازگشت به محاسباتی)</Button>
            <Button onClick={() => runDailyBulk('edit')} disabled={bulkBusy || (!ovStatus && !ovWorked.trim() && !ovLate.trim() && !ovEarly.trim() && !ovNote.trim())} className="gap-1.5">{bulkBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} ثبت اصلاح</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={bulkOpen === 'delete'} onOpenChange={(o) => { if (!o && !bulkBusy) setBulkOpen(null) }}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader><DialogTitle>حذف گروهی {faDigits(selected.size)} رکورد کارکرد روزانه</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="rounded-md bg-destructive/10 border border-destructive/30 p-3 text-xs leading-5">
              این رکوردهای مشتق‌شده حذف می‌شوند (مقادیر قبلی در AuditLog می‌ماند). ترددها و دادهٔ خام دست‌نخورده‌اند؛ با «بازمحاسبهٔ بازه» دوباره ساخته می‌شوند.
            </div>
            <BulkReasonField value={bulkReason} onChange={setBulkReason} placeholder="مثلاً: حذف رکوردهای آزمایشی" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkOpen(null)} disabled={bulkBusy}>انصراف</Button>
            <Button variant="destructive" onClick={() => runDailyBulk('delete')} disabled={bulkBusy || !bulkReason.trim()} className="gap-1.5">{bulkBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} حذف نهایی</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <div className="flex flex-wrap gap-2 text-xs">
        <Badge variant="secondary">جمع کارکرد: {durationFa(totals.worked)}</Badge>
        <Badge variant="secondary">جمع اضافه‌کاری: {durationFa(totals.ot)}</Badge>
        <Badge variant="secondary">جمع تأخیر: {durationFa(totals.late)}</Badge>
        <Badge variant="secondary">جمع تعجیل: {durationFa(totals.early)}</Badge>
        <Badge variant="secondary">روزهای غیبت: {faDigits(totals.absent)}</Badge>
        {/* v1.10.1 (§8-item7): the HONEST truncation notice — the API reports the
            true total; paging pretends nothing when the read bound was hit. */}
        {truncated && resultTotal != null && (
          <Badge variant="destructive" className="whitespace-nowrap" title="نمایش آخرین ۵۰۰۰ رکورد مطابق فیلترها">
            نمایش {faDigits(records.length)} از {faDigits(resultTotal)} رکورد — بازه را کوچک‌تر کنید
          </Badge>
        )}
      </div>

      {/* v1.9.3 (§3): the color legend of the daily-work statuses — shown ONLY
          in this tab; wraps on mobile so every chip stays readable. */}
      <div className="rounded-lg border bg-muted/30 p-2.5">
        <div className="text-[11px] font-medium text-muted-foreground mb-1.5">راهنمای رنگ وضعیت‌ها</div>
        <div className="flex flex-wrap gap-1.5">
          {(['NORMAL', 'LATE', 'EARLY', 'BOTH_LATE_EARLY', 'ABSENT', 'HOLIDAY', 'OFF', 'LEAVE_ANNUAL', 'LEAVE_SICK', 'MISSION', 'INCOMPLETE', 'PENDING', 'REVIEW'] as const).map((k) => (
            <span key={k} className={`px-2 py-0.5 rounded-full text-[10px] ${DAY_DISPLAY_COLOR[k]}`}>{DAY_DISPLAY_FA[k]}</span>
          ))}
        </div>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="max-h-[65vh] overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  {canSel && <TableHead className="w-8"><Checkbox checked={paged.length > 0 && paged.every((r) => selected.has(r.id))} onCheckedChange={(v) => (v ? setSelected(new Set(paged.map((r) => r.id))) : setSelected(new Set()))} aria-label="انتخاب همهٔ رکوردهای صفحه" /></TableHead>}
                  <SortableHead label="تاریخ" sortKey="date" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="پرسنل" sortKey="person" sortState={sortState} onHeaderClick={onHeaderClick} />
                  {/* v1.10.1 (§8-item10): شیفت is sortable like every other column */}
                  <SortableHead label="شیفت" sortKey="shift" sortState={sortState} onHeaderClick={onHeaderClick} className="hidden md:table-cell" />
                  <SortableHead label="ورود" sortKey="firstIn" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="خروج" sortKey="lastOut" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="کارکرد" sortKey="worked" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="تأخیر" sortKey="late" sortState={sortState} onHeaderClick={onHeaderClick} className="hidden sm:table-cell" />
                  {/* v1.10.0 (§5): تعجیل column — mirrors تأخیر (sortable, yellow) */}
                  <SortableHead label="تعجیل" sortKey="early" sortState={sortState} onHeaderClick={onHeaderClick} className="hidden sm:table-cell" />
                  <SortableHead label="اضافه‌کاری" sortKey="ot" sortState={sortState} onHeaderClick={onHeaderClick} className="hidden sm:table-cell" />
                  <SortableHead label="وضعیت" sortKey="status" sortState={sortState} onHeaderClick={onHeaderClick} />
                </TableRow>
              </TableHeader>
              <TableBody>
                {paged.map((r) => (
                  <TableRow key={r.id}>
                    {canSel && <TableCell className="w-8"><Checkbox checked={selected.has(r.id)} onCheckedChange={() => toggleSel(r.id)} aria-label="انتخاب این رکورد" /></TableCell>}
                    <TableCell className="text-xs" dir="ltr">
                      <div dir="rtl" className="flex flex-col items-start">
                        {/* v1.10.2: weekday name from the date's own value (display-only — sort still uses r.date) */}
                        <span>{gregKeyToJalaliWithWeekday(r.date)}</span>
                        <CalendarDayBadge dayKey={r.date.slice(0, 10)} cal={cal} />
                      </div>
                    </TableCell>
                    <TableCell className="font-medium text-sm">{full_name(r.person)} <span className="text-[10px] text-muted-foreground">({r.person?.personnelCode})</span></TableCell>
                    <TableCell className="hidden md:table-cell text-muted-foreground text-xs">
                      {r.shift ? (
                        <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full" style={{ background: boot.shifts.find((s) => s.id === r.shiftId)?.color ?? '#999' }} />{r.shift.name}</span>
                      ) : '—'}
                    </TableCell>
                    <TableCell className="text-xs">{faTime(r.firstIn)}</TableCell>
                    <TableCell className="text-xs">{faTime(r.lastOut)}</TableCell>
                    <TableCell className="text-xs font-medium">{durationFa(r.workedMinutes)}</TableCell>
                    <TableCell className="hidden sm:table-cell text-xs">{r.lateMinutes ? <span className="text-orange-600">{durationFa(r.lateMinutes)}</span> : '—'}</TableCell>
                    <TableCell className="hidden sm:table-cell text-xs">{r.earlyLeaveMinutes ? <span className="text-yellow-700 dark:text-yellow-300">{durationFa(r.earlyLeaveMinutes)}</span> : '—'}</TableCell>
                    <TableCell className="hidden sm:table-cell text-xs">{r.overtimeMinutes ? <span className="text-teal-600">{durationFa(r.overtimeMinutes)}</span> : '—'}</TableCell>
                    <TableCell>
                      {/* v1.9.3 (§3): the status cell is colored by the DISPLAY
                          status (delay/early/sick-annual separation/review) — each
                          cell keeps its own color, never a whole-row wash.
                          v1.10.1 (§8-item9): the shared resolver also gives Fridays
                          their own label («جمعه (تعطیل هفتگی)») and sick leaves
                          «مرخصی استعلاجی». */}
                      {(() => {
                        const ds = displayStatusOf(r)
                        return <span className={`px-2 py-0.5 rounded-full text-[11px] ${DAY_DISPLAY_COLOR[ds]}`} title={DAY_DISPLAY_FA[ds]}>{DAY_DISPLAY_FA[ds]}</span>
                      })()}
                      {r.leaveMinutes > 0 && r.status !== 'LEAVE' && <div className="text-[10px] text-amber-600 mt-0.5">مرخصی {durationFa(r.leaveMinutes)}</div>}
                      {r.reviewStatus === 'NEEDED' && (
                        <span className="mt-0.5 inline-flex items-center gap-1">
                          <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-900 dark:text-fuchsia-200">نیازمند بازبینی</span>
                          {canReview && <Button variant="ghost" size="sm" className="h-6 px-2 text-[10px]" onClick={() => setReviewRow(r)}>بازبینی</Button>}
                        </span>
                      )}
                      {r.reviewStatus === 'RESOLVED' && (
                        <div className="text-[10px] text-muted-foreground mt-0.5" title={r.reviewNote ?? undefined}>
                          بازبینی‌شده{r.reviewOutcome ? ` · ${REVIEW_OUTCOME_FA[r.reviewOutcome] ?? r.reviewOutcome}` : ''}{r.reviewedBy ? ` · ${r.reviewedBy}` : ''}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {paged.length === 0 && <TableRow><TableCell colSpan={canSel ? 11 : 10} className="text-center text-muted-foreground py-10">رکوردی نیست</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>قبلی</Button>
          <span className="text-muted-foreground">صفحه {faDigits(page)} از {faDigits(pages)}</span>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>بعدی</Button>
        </div>
      )}

      <ReviewDialog row={reviewRow} onClose={() => setReviewRow(null)} onSaved={() => { setReviewRow(null); load() }} />
    </div>
  )
}

/**
 * v1.9.3 (§4) — the manager-review dialog of an abnormal day: shows the day's
 * punches (with their EFFECTIVE direction + source), the engine's anomaly
 * codes, and lets the manager record a conclusion (free text + an outcome
 * CATEGORY chosen by the manager — the categories are suggestions, never an
 * automatic diagnosis). Saving marks the day RESOLVED (survives recalcs).
 */
function ReviewDialog({ row, onClose, onSaved }: { row: DailyRecordT | null; onClose: () => void; onSaved: () => void }) {
  const [punches, setPunches] = useState<Array<{ id: string; timestamp: string; effectiveDirection?: string | null; directionSource?: string | null; deviceDirection?: string | null; source: string }>>([])
  const [note, setNote] = useState('')
  const [outcome, setOutcome] = useState('')
  const [busy, setBusy] = useState(false)
  const { toast } = useToast()

  useEffect(() => {
    if (!row) return
    setNote(row.reviewNote ?? '')
    setOutcome(row.reviewOutcome ?? '')
    const dayKey = row.date.slice(0, 10)
    api<{ punches: typeof punches }>(`/api/punches?from=${dayKey}&to=${dayKey}&personId=${row.personId}&pageSize=100`)
      .then((res) => setPunches(res.punches))
      .catch(() => setPunches([]))
  }, [row])

  if (!row) return null
  const anomalies = (row.note ?? '').split('|').filter(Boolean)

  const save = async (clear: boolean) => {
    setBusy(true)
    try {
      await api('/api/attendance', {
        method: 'PUT',
        body: JSON.stringify(clear ? { id: row.id, action: 'clear-review' } : { id: row.id, action: 'review', note: note.trim() || null, outcome: outcome || null }),
      })
      toast({ title: clear ? 'بازبینی پاک شد' : 'نتیجهٔ بازبینی ثبت شد', description: 'در AuditLog ثبت شد و در بازمحاسبه‌های بعدی حفظ می‌شود.' })
      onSaved()
    } catch (err) {
      toast({ title: 'خطا در ثبت بازبینی', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBusy(false) }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent dir="rtl" className="max-w-lg">
        <DialogHeader>
          <DialogTitle>بازبینی روز {gregKeyToJalaliWithWeekday(row.date)} — {full_name(row.person)}</DialogTitle>
        </DialogHeader>
        <div className="text-sm space-y-3">
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-md border p-2">وضعیت: <b>{STATUS_FA[row.status] ?? row.status}</b></div>
            <div className="rounded-md border p-2">کارکرد: <b>{durationFa(row.workedMinutes)}</b></div>
            <div className="rounded-md border p-2">اولین ورود: <b>{faTime(row.firstIn)}</b></div>
            <div className="rounded-md border p-2">آخرین خروج: <b>{faTime(row.lastOut)}</b></div>
          </div>
          {anomalies.length > 0 && (
            <div className="rounded-md bg-fuchsia-500/10 border border-fuchsia-500/30 p-2 text-xs leading-5">
              کدهای موتور برای این روز: <span dir="ltr" className="font-mono">{anomalies.join(' | ')}</span>
              <div className="text-[10px] text-muted-foreground mt-1">این‌ها توصیف دادهٔ خام‌اند؛ علت واقعی را مدیر تعیین می‌کند (هیچ قضاوت خودکاری انجام نمی‌شود).</div>
            </div>
          )}
          <div className="rounded-md border p-2">
            <div className="text-xs font-medium mb-1.5">ترددهای این روز ({faDigits(punches.length)})</div>
            <div className="space-y-1 max-h-40 overflow-auto">
              {punches.map((pu) => (
                <div key={pu.id} className="flex items-center justify-between text-xs">
                  <span dir="ltr" className="font-mono">{faTime(pu.timestamp)}</span>
                  <span className="flex items-center gap-1.5">
                    <span className={`px-1.5 py-0.5 rounded-full text-[10px] ${pu.effectiveDirection === 'IN' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-200' : pu.effectiveDirection === 'OUT' ? 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200' : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300'}`}>
                      {pu.effectiveDirection === 'IN' ? 'ورود' : pu.effectiveDirection === 'OUT' ? 'خروج' : 'نامشخص'}
                    </span>
                    <span className="text-[10px] text-muted-foreground">
                      {pu.directionSource === 'DEVICE' ? 'دستگاه' : pu.directionSource === 'SEQUENCE' ? 'الگوریتم ترتیبی' : ''}
                    </span>
                  </span>
                </div>
              ))}
              {punches.length === 0 && <div className="text-xs text-muted-foreground">ترددی در این روز ثبت نشده است.</div>}
            </div>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">نتیجهٔ بررسی (انتخاب مدیر — موارد پیشنهادی، نه تشخیص خودکار)</Label>
            <Select value={outcome} onValueChange={setOutcome}>
              <SelectTrigger><SelectValue placeholder="انتخاب کنید" /></SelectTrigger>
              <SelectContent>
                {REVIEW_OUTCOMES.map((k) => <SelectItem key={k} value={k}>{REVIEW_OUTCOME_FA[k]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">توضیح و نتیجهٔ بررسی مدیر</Label>
            <textarea
              className="w-full min-h-20 rounded-md border border-input bg-background px-3 py-2 text-sm"
              dir="rtl"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="شرح رویداد، تصمیم نهایی و اقدام اصلاحی…"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onClose()} disabled={busy}>انصراف</Button>
          {row.reviewStatus === 'RESOLVED' && <Button variant="outline" onClick={() => save(true)} disabled={busy}>پاک‌کردن بازبینی</Button>}
          <Button onClick={() => save(false)} disabled={busy} className="gap-1.5">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} ثبت نتیجه</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ObjectEntries({ obj }: { obj: Record<string, string> }) {
  return <>{Object.entries(obj).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</>
}

/* ---------------- Phase 3 stage 6 (item 6): bulk selection bar ---------------- */
function BulkBar({ count, onClear, onEdit, onDelete, busy }: { count: number; onClear: () => void; onEdit?: () => void; onDelete?: () => void; busy?: boolean }) {
  if (count === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm sticky top-0 z-20">
      <CheckSquare className="h-4 w-4 text-primary" />
      <span className="font-medium">{faDigits(count)} رکورد انتخاب شده</span>
      <Button variant="ghost" size="sm" onClick={onClear} disabled={busy}>لغو انتخاب</Button>
      {onEdit && <Button size="sm" variant="outline" onClick={onEdit} disabled={busy} className="gap-1"><Pencil className="h-3.5 w-3.5" /> ویرایش گروهی</Button>}
      {onDelete && <Button size="sm" variant="destructive" onClick={onDelete} disabled={busy} className="gap-1"><Trash2 className="h-3.5 w-3.5" /> حذف گروهی</Button>}
      {busy && <Loader2 className="h-4 w-4 animate-spin" />}
    </div>
  )
}

function BulkReasonField({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="space-y-1.5">
      <Label>دلیل (الزامی — در AuditLog ثبت می‌شود)</Label>
      <Textarea dir="rtl" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} rows={2} />
    </div>
  )
}

/* ---------------- raw punches ---------------- */
function PunchesTab({ boot, user, reloadBoot, dataVersion }: { boot: Bootstrap; user: SessionUser; reloadBoot: () => void; dataVersion?: number }) {
  const [punches, setPunches] = useState<Array<{ id: string; personId: string; timestamp: string; direction: string; deviceDirection?: string | null; effectiveDirection?: string | null; directionSource?: string | null; source: string; edited: boolean; editReason?: string | null; person?: { firstName: string; lastName: string; personnelCode: string } }>>([])
  const [total, setTotal] = useState(0)
  const [q, setQ] = useState('')
  const [source, setSource] = useState('all')
  const [page, setPage] = useState(1)
  // v1.9.3 (§2): server-side sorting — the API orders the FULL filtered set
  const { sortState, onHeaderClick } = useServerSort('timestamp', 'desc')
  const [loading, setLoading] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editPunch, setEditPunch] = useState<{ id: string; personId: string; timestamp: string } | null>(null)
  const [editDate, setEditDate] = useState('') // Gregorian business-day key of the punch (Tehran day)
  const [editTs, setEditTs] = useState('') // HH:MM Tehran wall clock
  const [editReason, setEditReason] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [addForm, setAddForm] = useState({ personId: '', date: tehranTodayKey(), time: '09:00', direction: 'AUTO', reason: '' })
  const [persons, setPersons] = useState<Person[]>([])
  const [saving, setSaving] = useState(false)
  const { toast } = useToast()
  // v1.10.0 (§2): per-permission gating — POST /api/punches needs
  // attendance.create, PUT attendance.edit, DELETE attendance.delete
  // (the API re-checks each one server-side; hiding here is cosmetic only).
  const can = (p: string) => hasPerm(boot.access, p)
  const canCreate = can('attendance.create') // «ثبت دستی»
  const canEdit = can('attendance.edit')      // ویرایش تردد (تکی/گروهی)
  const canDelete = can('attendance.delete')  // حذف تردد (تکی/گروهی)
  const canModify = canEdit || canDelete      // checkbox + «عملیات» column
  const pageSize = 50
  // Phase 3 stage 3 (item 5): REAL date-range filter with presets — the range
  // is sent to /api/punches (server-side Tehran-day window), not just displayed
  const [range, setRange] = useState<RangeSel>({ preset: 'd7', ...rangeForPreset('d7') })

  useEffect(() => { api<{ personnel: Person[] }>('/api/personnel').then((r) => setPersons(r.personnel)).catch(() => {}) }, [])

  const load = async () => {
    setLoading(true)
    try {
      const res = await api<{ punches: typeof punches; total: number }>(`/api/punches?from=${range.from}&to=${range.to}&q=${encodeURIComponent(q)}&source=${source === 'all' ? '' : source}&page=${page}&pageSize=${pageSize}&sortBy=${sortState.key}&sortDir=${sortState.dir}`)
      setPunches(res.punches)
      setTotal(res.total)
    } finally { setLoading(false) }
  }
  useEffect(() => { load()   }, [q, source, page, range, sortState])
  // v1.4.3: live refresh on device-sync (no manual page reload)
  useEffect(() => { load()   }, [dataVersion])

  const saveEdit = async () => {
    if (!editPunch || !editTs) return
    setSaving(true)
    try {
      // v1.6.0 (phase 1 stage 4): Tehran wall-clock instant (was browser-local new Date)
      const ts = tehranWallClockStringToInstant(`${editDate} ${editTs}`)
      if (!ts) { toast({ title: 'زمان نامعتبر است', variant: 'destructive' }); return }
      await api('/api/punches', { method: 'PUT', body: JSON.stringify({ id: editPunch.id, timestamp: ts.toISOString(), reason: editReason }) })
      setEditOpen(false)
      load()
      toast({ title: 'تردد ویرایش شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const remove = async (id: string) => {
    if (!confirm('حذف این تردد؟ محاسبات روزانه بازمحاسبه می‌شود.')) return
    await api(`/api/punches?id=${id}`, { method: 'DELETE' })
    load()
  }

  const addPunch = async () => {
    if (!addForm.personId || !addForm.date || !addForm.time) { toast({ title: 'همه فیلدها الزامی است', variant: 'destructive' }); return }
    setSaving(true)
    try {
      // v1.6.0 (phase 1 stage 4): Tehran wall-clock instant (was browser-local new Date)
      const ts = tehranWallClockStringToInstant(`${addForm.date} ${addForm.time}`)
      if (!ts) { toast({ title: 'زمان نامعتبر است', variant: 'destructive' }); return }
      await api('/api/punches', { method: 'POST', body: JSON.stringify({ personId: addForm.personId, timestamp: ts.toISOString(), direction: addForm.direction, reason: addForm.reason }) })
      setAddOpen(false)
      load()
      toast({ title: 'تردد ثبت شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  // Phase 3 stage 6 (item 6): multi-select + bulk operations (admins only)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkOpen, setBulkOpen] = useState<'edit' | 'delete' | null>(null)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkDirection, setBulkDirection] = useState('AUTO')
  const [bulkNote, setBulkNote] = useState('')
  const [bulkReason, setBulkReason] = useState('')
  const toggleSel = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const selAllPage = () => setSelected(new Set(punches.map((p) => p.id)))

  const runBulk = async (op: 'edit' | 'delete') => {
    const ids = [...selected]
    if (!ids.length) return
    setBulkBusy(true)
    try {
      const body = op === 'edit'
        ? { entity: 'punch', action: 'edit', ids, direction: bulkDirection === 'AUTO' && !bulkNote.trim() ? undefined : bulkDirection, editReason: bulkNote.trim() || undefined }
        : { entity: 'punch', action: 'delete', ids, reason: bulkReason }
      const res = await api<{ ok: boolean; updated?: number; deleted?: number; notFound?: string[]; recalc?: number }>('/api/bulk-ops', { method: 'POST', body: JSON.stringify(body) })
      const done = op === 'edit' ? res.updated ?? 0 : res.deleted ?? 0
      toast({
        title: op === 'edit' ? 'ویرایش گروهی انجام شد' : 'حذف گروهی انجام شد',
        description: `${faDigits(done)} رکورد${res.notFound?.length ? ` · ${faDigits(res.notFound.length)} یافت نشد` : ''}${res.recalc ? ` · ${faDigits(res.recalc)} روز بازمحاسبه شد` : ''} — در AuditLog ثبت شد.`,
      })
      setSelected(new Set())
      setBulkOpen(null)
      setBulkNote('')
      setBulkReason('')
      load()
    } catch (err) {
      toast({ title: 'خطا در عملیات گروهی', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBulkBusy(false) }
  }
  const SOURCE_FA: Record<string, string> = { DEVICE: 'دستگاه', KIOSK: 'کیشی', QR: 'QR', WEB: 'وب', MANUAL: 'دستی', IMPORT: 'ورود داده' }
  const pages = Math.max(1, Math.ceil(total / pageSize))

  return (
    <div className="space-y-4">
      <BulkBar count={selected.size} onClear={() => setSelected(new Set())} onEdit={canEdit ? () => setBulkOpen('edit') : undefined} onDelete={canDelete ? () => setBulkOpen('delete') : undefined} busy={bulkBusy} />
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-44">
          <Search className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input placeholder="جستجو…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1) }} className="pr-9" />
        </div>
        <Select value={source} onValueChange={(v) => { setSource(v); setPage(1) }}>
          <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همه منابع</SelectItem>
            {Object.entries(SOURCE_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
          </SelectContent>
        </Select>
        <RangePresets value={range} onChange={(r) => { setRange(r); setPage(1) }} />
        {canCreate && <Button onClick={() => setAddOpen(true)} className="gap-1.5"><Plus className="h-4 w-4" /> ثبت دستی</Button>}
        <Button variant="outline" size="sm" onClick={load} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></Button>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="max-h-[65vh] overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  {canModify && <TableHead className="w-8"><Checkbox checked={punches.length > 0 && punches.every((p) => selected.has(p.id))} onCheckedChange={(v) => (v ? selAllPage() : setSelected(new Set()))} aria-label="انتخاب همهٔ رکوردهای صفحه" /></TableHead>}
                  <SortableHead label="زمان" sortKey="timestamp" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="پرسنل" sortKey="person" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="جهت مؤثر" sortKey="direction" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="منبع" sortKey="source" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <TableHead>یادداشت</TableHead>
                  {canModify && <TableHead>عملیات</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {punches.map((p) => (
                  <TableRow key={p.id} data-selected={selected.has(p.id)}>
                    {canModify && (
                      <TableCell className="w-8"><Checkbox checked={selected.has(p.id)} onCheckedChange={() => toggleSel(p.id)} aria-label="انتخاب این رکورد" /></TableCell>
                    )}
                    <TableCell className="text-xs" dir="ltr">
                      {/* v1.10.2: weekday beside the punch's Jalali date (display-only) */}
                      {formatJalaliInstantWithWeekday(new Date(p.timestamp), { fa: true })} · {faTime(p.timestamp)}
                    </TableCell>
                    <TableCell className="font-medium text-sm">{full_name(p.person)}</TableCell>
                    <TableCell>
                      {/* v1.9.3 (§1.3): the EFFECTIVE direction — derived from the
                          REAL pairing algorithm (pair-IN → ورود, pair-OUT → خروج,
                          open session → ورود, unpaired → نامشخص). The SOURCE badge
                          says HOW it was determined: دستگاه (the device's own value
                          agrees) or الگوریتم ترتیبی (software inference — e.g. an
                          NP756+ out-punch whose device value still says IN). The raw
                          device value stays available via the tooltip. */}
                      {(() => {
                        const d = p.effectiveDirection
                        const srcFa = p.directionSource === 'DEVICE' ? 'دستگاه' : p.directionSource === 'SEQUENCE' ? 'الگوریتم ترتیبی' : ''
                        const devFa = p.deviceDirection === 'IN' ? 'ورود' : p.deviceDirection === 'OUT' ? 'خروج' : ''
                        return (
                          <span className="flex flex-col items-start gap-0.5">
                            <span className={`px-2 py-0.5 rounded-full text-[11px] ${d === 'IN' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-200' : d === 'OUT' ? 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200' : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300'}`}>
                              {d === 'IN' ? 'ورود' : d === 'OUT' ? 'خروج' : (
                                <span title="این تردد در هیچ جفت معتبری قرار نگرفته است (تکراری/یتیم/ناقص) — جهت با اطمینان اعلام نمی‌شود">نامشخص</span>
                              )}
                            </span>
                            <span className="flex items-center gap-1 text-[9px] text-muted-foreground">
                              {srcFa && <span className="px-1 rounded bg-muted" title={p.directionSource === 'SEQUENCE' ? 'جهت از الگوریتم جفت‌بندی نرم‌افزار به دست آمده است، نه از خود دستگاه' : 'جهت از خود دستگاه گزارش شده و با جفت‌بندی تأیید شده است'}>{srcFa}</span>}
                              {devFa && <span title="مقدار خام گزارش‌شده توسط دستگاه">{devFa}</span>}
                            </span>
                          </span>
                        )
                      })()}
                    </TableCell>
                    <TableCell><Badge variant="secondary" className="text-[10px]">{SOURCE_FA[p.source] ?? p.source}</Badge></TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-40 truncate">{p.editReason ?? (p.edited ? 'ویرایش‌شده' : '')}</TableCell>
                    {canModify && (
                      <TableCell>
                        <div className="flex gap-1">
                          {canEdit && <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => {
                            const inst = new Date(p.timestamp)
                            setEditPunch(p)
                            setEditDate(markerKey(dayMarkerOf(inst)))
                            setEditTs(formatTehranTime(inst))
                            setEditReason('')
                            setEditOpen(true)
                          }}><Pencil className="h-3.5 w-3.5" /></Button>}
                          {canDelete && <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => remove(p.id)}><Trash2 className="h-3.5 w-3.5" /></Button>}
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
                {punches.length === 0 && <TableRow><TableCell colSpan={canModify ? 6 : 5} className="text-center text-muted-foreground py-10">ترددی نیست (۷ روز اخیر)</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>قبلی</Button>
          <span className="text-muted-foreground">{faDigits(total)} تردد — صفحه {faDigits(page)}/{faDigits(pages)}</span>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>بعدی</Button>
        </div>
      )}

      {/* edit dialog */}
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>ویرایش تردد</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="text-sm text-muted-foreground">{editPunch && full_name(persons.find((p) => p.id === editPunch.personId))}</div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1.5"><Label>تاریخ (شمسی)</Label><JalaliDatePicker value={editDate} onChange={setEditDate} /></div>
              <div className="space-y-1.5"><Label>ساعت (تهران)</Label><TimeInput value={editTs} onChange={setEditTs} /></div>
            </div>
            <div className="space-y-1.5"><Label>دلیل ویرایش</Label><Input value={editReason} onChange={(e) => setEditReason(e.target.value)} placeholder="مثلاً فراموشی کارت" /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditOpen(false)}>انصراف</Button>
            <Button onClick={saveEdit} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* add dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>ثبت تردد دستی</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>پرسنل</Label>
              <Select value={addForm.personId} onValueChange={(v) => setAddForm({ ...addForm, personId: v })}>
                <SelectTrigger><SelectValue placeholder="انتخاب…" /></SelectTrigger>
                <SelectContent>{persons.map((p) => <SelectItem key={p.id} value={p.id}>{full_name(p)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1.5"><Label>تاریخ (شمسی)</Label><JalaliDatePicker value={addForm.date} onChange={(v) => setAddForm({ ...addForm, date: v })} /></div>
              <div className="space-y-1.5"><Label>ساعت (تهران)</Label><TimeInput value={addForm.time} onChange={(v) => setAddForm({ ...addForm, time: v })} /></div>
            </div>
            <div className="space-y-1.5">
              <Label>نوع</Label>
              <Select value={addForm.direction} onValueChange={(v) => setAddForm({ ...addForm, direction: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="AUTO">نامشخص (بدون جهت)</SelectItem><SelectItem value="IN">ورود</SelectItem><SelectItem value="OUT">خروج</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5"><Label>یادداشت</Label><Input value={addForm.reason} onChange={(e) => setAddForm({ ...addForm, reason: e.target.value })} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddOpen(false)}>انصراف</Button>
            <Button onClick={addPunch} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} ثبت</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Phase 3 stage 6 (item 6): bulk edit / bulk delete dialogs */}
      <Dialog open={bulkOpen === 'edit'} onOpenChange={(o) => { if (!o && !bulkBusy) setBulkOpen(null) }}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader><DialogTitle>ویرایش گروهی {faDigits(selected.size)} تردد</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-xs text-muted-foreground">پیش‌نمایش: {faDigits(selected.size)} رکورد انتخاب‌شده؛ تغییرات روی همهٔ آن‌ها اعمال و در AuditLog (با مقادیر قبلی برای بازیابی) ثبت می‌شود. روزهای متأثر بازمحاسبه می‌شوند.</p>
            <div className="space-y-1.5">
              <Label>جهت (اختیاری)</Label>
              <Select value={bulkDirection} onValueChange={setBulkDirection}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="AUTO">بدون تغییر جهت</SelectItem>
                  <SelectItem value="IN">ورود</SelectItem>
                  <SelectItem value="OUT">خروج</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>یادداشت ویرایش (اختیاری — روی همهٔ رکوردها ثبت می‌شود)</Label>
              <Input dir="rtl" value={bulkNote} onChange={(e) => setBulkNote(e.target.value)} placeholder="مثلاً: اصلاح گروهی بر اساس نظر مدیر" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkOpen(null)} disabled={bulkBusy}>انصراف</Button>
            <Button onClick={() => runBulk('edit')} disabled={bulkBusy || (bulkDirection === 'AUTO' && !bulkNote.trim())} className="gap-1.5">{bulkBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} اجرا</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={bulkOpen === 'delete'} onOpenChange={(o) => { if (!o && !bulkBusy) setBulkOpen(null) }}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader><DialogTitle>حذف گروهی {faDigits(selected.size)} تردد</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="rounded-md bg-destructive/10 border border-destructive/30 p-3 text-xs leading-5">
              {faDigits(selected.size)} رکورد عملیاتی حذف می‌شود؛ مقادیر کامل در AuditLog ذخیره می‌شود (قابل بازیابی دستی) و روزهای متأثر بازمحاسبه خواهند شد. دادهٔ خام دستگاه دست‌نخورده می‌ماند.
            </div>
            <BulkReasonField value={bulkReason} onChange={setBulkReason} placeholder="مثلاً: ترددهای ثبت‌شدهٔ اشتباهی از دستگاه دوم" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkOpen(null)} disabled={bulkBusy}>انصراف</Button>
            <Button variant="destructive" onClick={() => runBulk('delete')} disabled={bulkBusy || !bulkReason.trim()} className="gap-1.5">{bulkBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} حذف نهایی</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/* ---------------- Phase 3 stage 3 (item 5): RawPunch (device landing zone) ----------------
 * RawPunch = the traceable DEVICE history (immutable landing zone: every record
 * the device delivered, matched or not). PunchRecord = the OPERATIONAL layer
 * the engine consumes. The two tabs are now honest about which one they show.
 * Admin-only (the API enforces ADMIN); UNMATCHED/AMBIGUOUS rows and the
 * RejectedRecord quarantine are surfaced, never hidden. */
interface RawPunchRow {
  id: string
  deviceSerial: string
  sourceProtocol: string
  enrollNumber: string | null
  punchTime: string
  punchTimeRaw: string | null
  inOutModeRaw: number
  verifyModeRaw: number
  workCode: string | null
  matchStatus: string
  matchNote: string | null
  direction: string | null
  personnelId: string | null
  deviceId: string | null
  importedAt: string
  deletedAt?: string | null
  deletedBy?: string | null
  deleteReason?: string | null
}
interface RejectedRow {
  id: string
  deviceSerial: string
  sourceProtocol: string
  enrollNumber: string | null
  punchTimeRaw: string | null
  rawPayload: string | null
  rejectReason: string
  receivedAt: string
}

const MATCH_FA: Record<string, string> = { MATCHED: 'تطبیق‌شده', UNMATCHED: 'بدون تطبیق' }
const REJECT_FA: Record<string, string> = { INVALID_TIMESTAMP: 'مهر زمانی نامعتبر' }

function RawPunchTab({ dataVersion }: { dataVersion?: number }) {
  // v1.9.3 (§2): server-side sorting of the raw-punch table
  const { sortState: rawSort, onHeaderClick: onRawHeaderClick } = useServerSort('punchTime', 'desc')
  const { toast } = useToast()
  const [range, setRange] = useState<RangeSel>({ preset: 'd7', ...rangeForPreset('d7') })
  const [view, setView] = useState<'all' | 'unmatched' | 'ambiguous' | 'rejected' | 'deleted'>('all')
  const [serial, setSerial] = useState('')
  const [rows, setRows] = useState<RawPunchRow[]>([])
  const [rejectedRows, setRejectedRows] = useState<RejectedRow[]>([])
  const [total, setTotal] = useState(0)
  const [unmatchedCount, setUnmatchedCount] = useState(0)
  const [ambiguousCount, setAmbiguousCount] = useState(0)
  const [persons, setPersons] = useState<Person[]>([])
  const [loading, setLoading] = useState(false)
  const [page, setPage] = useState(1)
  const pageSize = 50
  // Phase 3 stage 6 (item 6): bulk selection — the raw layer is IMMUTABLE (no
  // bulk edit); the only bulk operation is the TOMBSTONE delete
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkReason, setBulkReason] = useState('')
  const toggleSel = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })

  useEffect(() => { api<{ personnel: Person[] }>('/api/personnel').then((r) => setPersons(r.personnel)).catch(() => {}) }, [])

  const load = async () => {
    setLoading(true)
    try {
      const qs = `from=${range.from}&to=${range.to}&serial=${encodeURIComponent(serial.trim())}&take=${pageSize}&skip=${(page - 1) * pageSize}`
      if (view === 'rejected') {
        const res = await api<{ rejected: RejectedRow[]; total: number }>(`/api/raw-punches?rejected=1&${qs}`)
        setRejectedRows(res.rejected)
        setRows([])
        setTotal(res.total)
        setUnmatchedCount(0)
        setAmbiguousCount(0)
      } else {
        const flag = view === 'unmatched' ? '&unmatched=1' : view === 'ambiguous' ? '&ambiguous=1' : view === 'deleted' ? '&deleted=1' : ''
        const res = await api<{ rawPunches: RawPunchRow[]; total: number; unmatchedCount: number; ambiguousCount: number }>(`/api/raw-punches?${qs}${flag}&sortBy=${rawSort.key}&sortDir=${rawSort.dir}`)
        setRows(res.rawPunches)
        setRejectedRows([])
        setTotal(res.total)
        setUnmatchedCount(res.unmatchedCount)
        setAmbiguousCount(res.ambiguousCount)
      }
    } catch (err) {
      toast({ title: 'خطا در دریافت ترددهای خام', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoading(false) }
  }
  useEffect(() => { load(); setSelected(new Set()) }, [range, view, page, serial, rawSort])
  useEffect(() => { load() }, [dataVersion])

  const runBulkDelete = async () => {
    const ids = [...selected]
    if (!ids.length || !bulkReason.trim()) return
    setBulkBusy(true)
    try {
      const res = await api<{ ok: boolean; tombstoned?: number; projectedDeleted?: number; recalc?: number; notFound?: string[] }>('/api/bulk-ops', {
        method: 'POST', body: JSON.stringify({ entity: 'raw', action: 'delete', ids, reason: bulkReason }),
      })
      toast({
        title: 'حذف گروهی (Tombstone) انجام شد',
        description: `${faDigits(res.tombstoned ?? 0)} رکورد خام علامت‌خورد${res.projectedDeleted ? ` · ${faDigits(res.projectedDeleted)} تردد عملیاتی متناظر حذف شد` : ''}${res.recalc ? ` · ${faDigits(res.recalc)} روز بازمحاسبه شد` : ''} — اصل دادهٔ دستگاه حفظ شده و در AuditLog ثبت است.`,
      })
      setSelected(new Set())
      setBulkOpen(false)
      setBulkReason('')
      load()
    } catch (err) {
      toast({ title: 'خطا در حذف گروهی', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBulkBusy(false) }
  }

  const pages = Math.max(1, Math.ceil(total / pageSize))
  const personOf = (id: string | null) => persons.find((p) => p.id === id)

  return (
    <div className="space-y-4">
      <BulkBar count={selected.size} onClear={() => setSelected(new Set())} onDelete={() => setBulkOpen(true)} busy={bulkBusy} />
      <div className="flex flex-wrap items-center gap-2">
        <Input placeholder="سریال دستگاه…" dir="ltr" value={serial} onChange={(e) => { setSerial(e.target.value); setPage(1) }} className="w-40" />
        <Select value={view} onValueChange={(v) => { setView(v as typeof view); setPage(1) }}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همه رکوردها</SelectItem>
            <SelectItem value="unmatched">بدون تطبیق پرسنل</SelectItem>
            <SelectItem value="ambiguous">تطبیق مبهم</SelectItem>
            <SelectItem value="rejected">قرنطینه (نامعتبر)</SelectItem>
            <SelectItem value="deleted">حذف‌شده‌ها (Tombstone)</SelectItem>
          </SelectContent>
        </Select>
        <RangePresets value={range} onChange={(r) => { setRange(r); setPage(1) }} />
        <Button variant="outline" size="sm" onClick={load} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></Button>
      </div>

      <div className="flex flex-wrap gap-2 text-xs">
        <Badge variant="secondary">{faDigits(total)} رکورد در بازه</Badge>
        {view !== 'rejected' && <Badge variant={unmatchedCount ? 'destructive' : 'secondary'}>{faDigits(unmatchedCount)} بدون تطبیق</Badge>}
        {view !== 'rejected' && <Badge variant={ambiguousCount ? 'destructive' : 'secondary'}>{faDigits(ambiguousCount)} تطبیق مبهم</Badge>}
        <span className="text-[11px] text-muted-foreground leading-5">این بخش سابقهٔ خام و قابل‌ردیابی دستگاه است — رکوردهای بدون تطبیق حذف نمی‌شوند و برای بررسی مدیر قابل‌مشاهده‌اند. رکورد عملیاتی (لایهٔ حضور و غیاب) در تب «ترددها (عملیاتی)» است.</span>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="max-h-[65vh] overflow-auto">
            {view === 'rejected' ? (
              <Table>
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow>
                    <TableHead>زمان دریافت</TableHead><TableHead>سریال دستگاه</TableHead><TableHead>شماره پرسنلی دستگاه</TableHead>
                    <TableHead>علت رد</TableHead><TableHead>مهر زمانی خام</TableHead><TableHead>رد خام</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rejectedRows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="text-xs whitespace-nowrap" dir="ltr">{faDigits(r.receivedAt.replace('T', ' ').slice(0, 16))}</TableCell>
                      <TableCell className="text-xs" dir="ltr">{r.deviceSerial || '—'}</TableCell>
                      <TableCell className="text-xs" dir="ltr">{r.enrollNumber ?? '—'}</TableCell>
                      <TableCell className="text-xs">{REJECT_FA[r.rejectReason] ?? r.rejectReason}</TableCell>
                      <TableCell className="text-xs" dir="ltr">{r.punchTimeRaw ?? '—'}</TableCell>
                      <TableCell className="text-[10px] font-mono text-muted-foreground max-w-40 truncate" dir="ltr" title={r.rawPayload ?? ''}>{r.rawPayload ?? '—'}</TableCell>
                    </TableRow>
                  ))}
                  {rejectedRows.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-8">رکورد قرنطینه‌ای در این بازه نیست</TableCell></TableRow>}
                </TableBody>
              </Table>
            ) : (
              <Table>
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow>
                    <TableHead className="w-8"><Checkbox checked={rows.length > 0 && rows.every((r) => selected.has(r.id))} onCheckedChange={(v) => (v ? setSelected(new Set(rows.map((r) => r.id))) : setSelected(new Set()))} aria-label="انتخاب همهٔ رکوردهای صفحه" /></TableHead>
                    <SortableHead label="زمان دستگاه" sortKey="punchTime" sortState={rawSort} onHeaderClick={onRawHeaderClick} /><SortableHead label="شماره پرسنلی دستگاه" sortKey="enroll" sortState={rawSort} onHeaderClick={onRawHeaderClick} /><SortableHead label="وضعیت تطبیق" sortKey="match" sortState={rawSort} onHeaderClick={onRawHeaderClick} />
                    <TableHead>پرسنل نرم‌افزار</TableHead><TableHead>پروتکل</TableHead><TableHead>مقادیر خام</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <Fragment key={r.id}>
                      <TableRow className={r.deletedAt ? 'opacity-60' : ''}>
                        <TableCell className="w-8"><Checkbox checked={selected.has(r.id)} onCheckedChange={() => toggleSel(r.id)} disabled={!!r.deletedAt} aria-label="انتخاب این رکورد" /></TableCell>
                        <TableCell className="text-xs whitespace-nowrap">{formatJalaliInstantWithWeekday(new Date(r.punchTime), { fa: true })}<span className="block text-[10px] text-muted-foreground" dir="ltr">{r.punchTimeRaw ?? ''}</span></TableCell>
                        <TableCell className="text-xs" dir="ltr">{r.enrollNumber ?? '—'}</TableCell>
                        <TableCell>
                          <Badge variant={r.matchStatus === 'MATCHED' ? 'secondary' : 'destructive'} className="text-[11px]">{MATCH_FA[r.matchStatus] ?? r.matchStatus}</Badge>
                          {r.matchNote && <span className="block text-[10px] text-muted-foreground mt-0.5" title={r.matchNote}>{r.matchNote}</span>}
                        </TableCell>
                        <TableCell className="text-xs">{personOf(r.personnelId) ? full_name(personOf(r.personnelId)) : '—'}</TableCell>
                        <TableCell className="text-xs" dir="ltr">{r.sourceProtocol}</TableCell>
                        <TableCell className="text-[10px] font-mono text-muted-foreground" dir="ltr">inOut={r.inOutModeRaw} verify={r.verifyModeRaw}{r.workCode ? ` work=${r.workCode}` : ''}</TableCell>
                      </TableRow>
                      {/* v1.9.2 (alignment fix ③): the operational-delete notice used to
                          be an EXTRA TableCell appended inside the 7-column data row
                          (colSpan=7 → 14 columns in a 7-column table), stretching the
                          whole table and skewing every other row. It is now its own
                          full-width row — the column geometry stays intact. */}
                      {r.deletedAt && (
                        <TableRow className="bg-destructive/5">
                          <TableCell colSpan={7} className="text-[10px] text-destructive whitespace-nowrap">حذف‌شدهٔ عملیاتی: {r.deleteReason ?? ''} · توسط {r.deletedBy ?? ''} · {faDigits(r.deletedAt.replace('T', ' ').slice(0, 16))}</TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  ))}
                  {rows.length === 0 && <TableRow><TableCell colSpan={7} className="text-center text-muted-foreground py-8">رکوردی در این بازه نیست</TableCell></TableRow>}
                </TableBody>
              </Table>
            )}
          </div>
        </CardContent>
      </Card>

      {pages > 1 && (
        <div className="flex items-center justify-between text-xs">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>قبلی</Button>
          <span>صفحهٔ {faDigits(page)} از {faDigits(pages)}</span>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>بعدی</Button>
        </div>
      )}

      {/* Phase 3 stage 6 (item 6): tombstone bulk delete — the received data is NEVER destroyed */}
      <Dialog open={bulkOpen} onOpenChange={(o) => { if (!o && !bulkBusy) setBulkOpen(false) }}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader><DialogTitle>حذف گروهی {faDigits(selected.size)} رکورد خام</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="rounded-md bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 p-3 text-xs leading-5 text-amber-800 dark:text-amber-200">
              حذف عملیاتی با سازوکار <b>Tombstone</b>: ردِ دادهٔ دریافتی از دستگاه <b>حذف نمی‌شود</b> — فقط علامت‌گذاری می‌شود (با دلیل و نام شما) و از نمای‌های زنده کنار می‌رود؛ تردد عملیاتیِ متناظر حذف و روزهای متأثر بازمحاسبه می‌شوند؛ خواندن مجدد همان رکورد از دستگاه، آن را <b>برنمی‌گرداند</b> (اثر انگشت dedupe).
            </div>
            <BulkReasonField value={bulkReason} onChange={setBulkReason} placeholder="مثلاً: رکوردهای تکراری/آزمایشی ارسال‌شده از دستگاه" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkOpen(false)} disabled={bulkBusy}>انصراف</Button>
            <Button variant="destructive" onClick={runBulkDelete} disabled={bulkBusy || !bulkReason.trim()} className="gap-1.5">{bulkBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} حذف عملیاتی</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
