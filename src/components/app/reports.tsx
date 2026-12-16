'use client'

import { Fragment, useEffect, useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { SessionUser, Bootstrap, api, hasPerm, dayDisplayStatus, DAY_DISPLAY_FA, DAY_DISPLAY_COLOR, statusLegendRows } from './types'
import { toGregorian, jalaaliMonthLength } from 'jalaali-js'
import { MonthPicker, monthLabel, faDigits, durationFa, minutesToHM, JalaliDatePicker, faTime, gregKeyToJalaliWithWeekday, jFormatFa } from './jalali-ui'
import { markerKey, jalaliMonthRange } from '@/lib/time'
import { useToast } from '@/hooks/use-toast'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useTableSort, SortableHead } from './sort-utils'
import { Download, RefreshCw, Loader2, FileSpreadsheet, Search, Star, X, Printer, ChevronDown, ChevronUp } from 'lucide-react'
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts'
import { useCalendar, MonthCalendarStrip } from './calendar-ui'

interface Props { user: SessionUser; boot: Bootstrap; reloadBoot: () => void }

/** Persian grouping for money cells (ریال). */
function rial(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : Number(n).toLocaleString('fa-IR')
}

const RUN_STATUS_FA: Record<string, string> = { DRAFT: 'در پیش‌نویس', FINALIZED: 'نهایی‌شده' }

export function ReportsView({ user, boot }: Props) {
  // v1.10.0 (§2): permission-driven tabs — payroll is salary data
  // (payroll.view); each tab gates its own export button (reports.export /
  // payroll.export). boot.access is SERVER-provided; every API re-checks.
  const canSeePayroll = hasPerm(boot.access, 'payroll.view')
  return (
    <Tabs defaultValue="monthly" dir="rtl">
      {/* v1.10.0 (§6): the UNIFIED print stylesheet — only the active
          report's .hozor-print subtree prints: the <thead> repeats on every
          page, the badge/legend colors stay exact, the app chrome never
          leaks onto paper. Scoped to this view (unmounts with it). */}
      <style>{`
@media print {
  /* v1.10.1 (final-audit §3-item12): standard paper — A4 portrait with sane
     margins (the browser's default was unbounded; multi-page wide tables now
     break predictably and the repeated thead keeps every page readable). */
  @page { size: A4; margin: 12mm; }
  body * { visibility: hidden; }
  .hozor-print, .hozor-print * { visibility: visible; }
  .hozor-print { position: absolute; inset: 0; width: 100%; }
  .hozor-print, .hozor-print * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
  .hozor-print .overflow-auto { max-height: none !important; overflow: visible !important; }
  .hozor-print thead { display: table-header-group; position: static !important; }
  .hozor-print tr { break-inside: avoid; page-break-inside: avoid; }
  .no-print { display: none !important; }
}
`}</style>
      <TabsList className="mb-4 flex-wrap">
        <TabsTrigger value="monthly">کارکرد ماهانه</TabsTrigger>
        <TabsTrigger value="attendance">گزارش تردد</TabsTrigger>
        {canSeePayroll && <TabsTrigger value="payroll">حقوق و دستمزد</TabsTrigger>}
      </TabsList>
      <TabsContent value="monthly"><MonthlyTab boot={boot} /></TabsContent>
      <TabsContent value="attendance"><AttendanceReportTab boot={boot} /></TabsContent>
      {canSeePayroll && <TabsContent value="payroll"><PayrollReportTab boot={boot} /></TabsContent>}
    </Tabs>
  )
}

/* ---------------- shared: unified print layout (v1.10.0 §6) ----------------
 * Every report tab wraps its printable area in ONE .hozor-print div that
 * contains: a print-only header (org name + report title + Jalali range),
 * the table (its <thead> repeats on every printed page), the day-status
 * color legend and a print-only footer with the generation stamp. The
 * print CSS (ReportsView) isolates this subtree and keeps exact colors. */
function PrintHeader({ orgName, title, range }: { orgName: string; title: string; range: string }) {
  return (
    <div className="hidden print:block text-center leading-6 pb-3 border-b mb-3">
      <div className="font-bold text-lg">{orgName || 'حضور+'}</div>
      <div className="text-sm font-medium">{title}</div>
      <div className="text-xs">بازه: {range}</div>
    </div>
  )
}

/** Print-only footer — the generation Jalali timestamp of this copy. */
function PrintFooter() {
  const now = new Date()
  return (
    <div className="hidden print:block text-center text-[10px] text-muted-foreground pt-2 mt-3 border-t">
      تولیدشده در {jFormatFa(now)} — ساعت {faTime(now)} · سامانهٔ حضور+
    </div>
  )
}

/** The day-status legend (shared source with the Excel exports) rendered as
 *  colored chips whose exact colors survive printing (print-color-adjust). */
function PrintStatusLegend() {
  return (
    <div className="mt-3 pt-2 border-t">
      <div className="text-[11px] font-medium text-muted-foreground mb-1.5">راهنمای رنگ وضعیت‌ها</div>
      <div className="flex flex-wrap gap-1.5">
        {statusLegendRows().map((r) => (
          <span
            key={r.fa}
            className="px-2 py-0.5 rounded-full text-[10px] border border-black/5"
            style={{ background: `#${r.fill.slice(2)}`, color: `#${r.text.slice(2)}` }}
          >
            {r.fa}
          </span>
        ))}
      </div>
    </div>
  )
}

/* v1.10.0 (§5): the server-side تأخیر/تعجیل filters shared by the report
 * tabs — '1' = only days with the condition, '0' = only days without;
 * the API applies them to the FULL dataset (never just the visible page). */
function DayFlagSelect({ value, onChange, title, yesLabel, noLabel }: {
  value: string; onChange: (v: string) => void; title: string; yesLabel: string; noLabel: string
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{title}: همه</SelectItem>
        <SelectItem value="1">{yesLabel}</SelectItem>
        <SelectItem value="0">{noLabel}</SelectItem>
      </SelectContent>
    </Select>
  )
}

/** Query-string fragment of the day flags (empty = filter off). */
function dayFlagsQs(late: string, early: string, review: string): string {
  return `&late=${late === 'all' ? '' : late}&early=${early === 'all' ? '' : early}&review=${review === 'all' ? '' : review}`
}

/* ---------------- shared: report presets (v1.9.3 §8) ---------------- */
function PresetBar({
  type, filters, onApply,
}: {
  type: 'attendance' | 'payroll'
  filters: Record<string, unknown>
  onApply: (f: Record<string, unknown>) => void
}) {
  const { toast } = useToast()
  const [items, setItems] = useState<Array<{ id: string; name: string; type: string; filtersJson: string }>>([])
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try {
      const r = await api<{ items: typeof items }>('/api/reports/presets')
      setItems(r.items.filter((i) => i.type === type))
    } catch { /* ignore */ }
  }
  useEffect(() => { load() }, [type])

  const save = async () => {
    if (!name.trim()) { toast({ title: 'نام پیش‌تنظیم الزامی است', variant: 'destructive' }); return }
    setBusy(true)
    try {
      await api('/api/reports/presets', { method: 'POST', body: JSON.stringify({ name: name.trim(), type, filters }) })
      setOpen(false)
      setName('')
      load()
      toast({ title: 'پیش‌تنظیم ذخیره شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBusy(false) }
  }

  const remove = async (id: string) => {
    try {
      await api(`/api/reports/presets?id=${id}`, { method: 'DELETE' })
      load()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const apply = (json: string) => {
    try {
      const f = JSON.parse(json)
      if (f && typeof f === 'object') onApply(f as Record<string, unknown>)
    } catch { /* ignore malformed */ }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {items.map((p) => (
        <span
          key={p.id}
          className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs hover:bg-accent cursor-pointer"
          onClick={() => apply(p.filtersJson)}
          title="اعمال این پیش‌تنظیم"
        >
          <Star className="h-3 w-3 text-primary" />
          {p.name}
          <button
            type="button"
            className="text-muted-foreground hover:text-destructive"
            title="حذف پیش‌تنظیم"
            onClick={(e) => { e.stopPropagation(); remove(p.id) }}
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      <Button variant="outline" size="sm" onClick={() => { setName(''); setOpen(true) }} className="gap-1 h-7">
        <Star className="h-3.5 w-3.5" /> ذخیرهٔ تنظیمات گزارش
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent dir="rtl" className="max-w-xs">
          <DialogHeader><DialogTitle>ذخیرهٔ پیش‌تنظیم گزارش</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5"><Label>نام *</Label><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="مثلاً تردد فروش — ماه جاری" /></div>
            <p className="text-[11px] text-muted-foreground">فیلترهای فعلی این گزارش با این نام ذخیره می‌شوند و از نوار بالا قابل فراخوانی‌اند.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>انصراف</Button>
            <Button onClick={save} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/* ---------------- tab 1: monthly summary (کارکرد ماهانه) ---------------- */
interface SummaryRow {
  personId: string; code: string; name: string; department: string; jobTitle: string
  present: number; absent: number; leave: number
  workedMinutes: number; lateMinutes: number; earlyLeaveMinutes: number; overtimeMinutes: number; leaveMinutes: number; otApproved: number
}

function MonthlyTab({ boot }: { boot: Bootstrap }) {
  const today = boot.today
  const [jy, setJy] = useState(today.jy)
  const [jm, setJm] = useState(today.jm)
  const [dept, setDept] = useState('all')
  // v1.10.0 (§5): server-side day filters (wired into /api/reports)
  const [late, setLate] = useState('all')
  const [early, setEarly] = useState('all')
  const [review, setReview] = useState('all')
  const [summary, setSummary] = useState<SummaryRow[]>([])
  const [loading, setLoading] = useState(false)
  // v1.10.0 (§2): Excel export is permission-gated (reports.export) — the
  // export endpoint re-checks it server-side anyway.
  const canExport = hasPerm(boot.access, 'reports.export')
  const { toast } = useToast()

  // compute month range (jalali -> gregorian iso)
  const monthRangeIso = () => {
    const days = jalaaliMonthLength(jy, jm)
    const s = toGregorian(jy, jm, 1)
    const e = toGregorian(jy, jm, days)
    return {
      from: new Date(Date.UTC(s.gy, s.gm - 1, s.gd)).toISOString(),
      to: new Date(Date.UTC(e.gy, e.gm - 1, e.gd)).toISOString(),
    }
  }

  // v1.9.0 — month day-keys (YYYY-MM-DD) for the local calendar strip
  const monthDayKeys = () => {
    const n = jalaaliMonthLength(jy, jm)
    const s = toGregorian(jy, jm, 1)
    const start = new Date(Date.UTC(s.gy, s.gm - 1, s.gd))
    return Array.from({ length: n }, (_, i) => new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10))
  }
  const { from: monthFrom, to: monthTo } = monthRangeIso()
  const cal = useCalendar(monthFrom.slice(0, 10), monthTo.slice(0, 10))

  const load = async () => {
    setLoading(true)
    try {
      const { from, to } = monthRangeIso()
      const res = await api<{ summary: SummaryRow[] }>(`/api/reports?type=monthly&from=${from}&to=${to}&departmentId=${dept === 'all' ? '' : dept}${dayFlagsQs(late, early, review)}`)
      setSummary(res.summary)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoading(false) }
  }

  useEffect(() => { load()   }, [jy, jm, dept, late, early, review])

  const exportExcel = async () => {
    const { from, to } = monthRangeIso()
    try {
      const res = await fetch(`/api/reports?type=monthly&from=${from}&to=${to}&departmentId=${dept === 'all' ? '' : dept}${dayFlagsQs(late, early, review)}&export=xlsx`)
      if (!res.ok) throw new Error('خطا در تولید فایل')
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `hozorplus-${jy}-${jm}.xlsx`
      a.click()
      URL.revokeObjectURL(url)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const chartData = summary.slice(0, 15).map((s) => ({
    name: s.name.split(' ')[0] + ' ' + (s.name.split(' ')[1]?.[0] ?? '') + '.',
    کارکرد: Math.round(s.workedMinutes / 60),
    اضافه: Math.round(s.overtimeMinutes / 60),
    تأخیر: Math.round(s.lateMinutes / 60),
  }))

  const totals = {
    worked: summary.reduce((a, s) => a + s.workedMinutes, 0),
    ot: summary.reduce((a, s) => a + s.overtimeMinutes, 0),
    late: summary.reduce((a, s) => a + s.lateMinutes, 0),
    early: summary.reduce((a, s) => a + (s.earlyLeaveMinutes ?? 0), 0),
    absent: summary.reduce((a, s) => a + s.absent, 0),
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 no-print print:hidden">
        <MonthPicker jy={jy} jm={jm} onChange={(y, m) => { setJy(y); setJm(m) }} />
        <Select value={dept} onValueChange={setDept}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همه دپارتمان‌ها</SelectItem>
            {boot.departments.map((d) => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
          </SelectContent>
        </Select>
        {/* v1.10.0 (§5): server-side تأخیر/تعجیل/بازبینی filters — wired into
            the /api/reports query (applied to the FULL dataset) */}
        <DayFlagSelect title="تأخیر" yesLabel="دارای تأخیر" noLabel="بدون تأخیر" value={late} onChange={setLate} />
        <DayFlagSelect title="تعجیل" yesLabel="دارای تعجیل" noLabel="بدون تعجیل" value={early} onChange={setEarly} />
        <Select value={review} onValueChange={setReview}>
          <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">بازبینی: همه</SelectItem>
            <SelectItem value="1">فقط نیازمند بازبینی</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={load} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> بروزرسانی</Button>
        {canExport && <Button onClick={exportExcel} className="gap-1.5"><FileSpreadsheet className="h-4 w-4" /> خروجی Excel</Button>}
        <Button variant="outline" onClick={() => window.print()} className="gap-1.5"><Download className="h-4 w-4" /> چاپ / PDF</Button>
      </div>

      {/* v1.10.0 (§6): the UNIFIED print area — print-only header (org name +
          report title + Jalali range), the table (thead repeats on every
          printed page) and the generation-stamp footer; only this subtree
          prints (see the print CSS in ReportsView). */}
      <div className="hozor-print print-area">
        <PrintHeader orgName={boot.settings?.org_name ?? ''} title="گزارش کارکرد ماهانه" range={monthLabel(jy, jm)} />
        <div className="text-center text-lg font-semibold">{monthLabel(jy, jm)}</div>

        {/* v1.9.0 — تعطیلات و مناسبت‌های این ماه از تقویم محلی (بدون اثر بر محاسبات) */}
        <MonthCalendarStrip cal={cal} days={monthDayKeys()} />

        <div className="flex flex-wrap gap-2 text-xs no-print">
          <span className="px-2 py-1 rounded-full bg-muted">جمع کارکرد: {minutesToHM(totals.worked)} ساعت</span>
          <span className="px-2 py-1 rounded-full bg-muted">جمع اضافه‌کاری: {minutesFa(totals.ot)}</span>
          <span className="px-2 py-1 rounded-full bg-muted">جمع تأخیر: {durationFa(totals.late)}</span>
          <span className="px-2 py-1 rounded-full bg-muted">جمع تعجیل: {durationFa(totals.early)}</span>
          <span className="px-2 py-1 rounded-full bg-muted">غیبت: {faDigits(totals.absent)} روز</span>
        </div>

        <Card className="no-print">
          <CardHeader className="pb-2"><CardTitle className="text-base">مقایسه کارکرد و اضافه‌کاری (ساعت)</CardTitle></CardHeader>
          <CardContent>
            <div className="h-72" dir="ltr">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                  <XAxis dataKey="name" tick={{ fontSize: 10 }} interval={0} angle={-30} textAnchor="end" height={60} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <Tooltip contentStyle={{ direction: 'rtl', borderRadius: 8, fontSize: 12 }} />
                  <Bar dataKey="کارکرد" fill="#10b981" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="اضافه" fill="#14b8a6" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="تأخیر" fill="#f97316" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-0">
            <div className="overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>#</TableHead>
                    <TableHead>کد</TableHead>
                    <TableHead>نام و نام خانوادگی</TableHead>
                    <TableHead className="hidden md:table-cell">دپارتمان</TableHead>
                    <TableHead>حضور</TableHead>
                    <TableHead>غیبت</TableHead>
                    <TableHead>مرخصی</TableHead>
                    <TableHead>کارکرد</TableHead>
                    <TableHead>تأخیر</TableHead>
                    {/* v1.10.0 (§5): تعجیل — the summary API now returns
                        earlyLeaveMinutes per person */}
                    <TableHead>تعجیل</TableHead>
                    <TableHead>اضافه‌کاری</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {summary.map((s, i) => (
                    <TableRow key={s.personId}>
                      <TableCell className="text-xs text-muted-foreground">{faDigits(i + 1)}</TableCell>
                      <TableCell dir="ltr" className="font-mono text-xs">{s.code}</TableCell>
                      <TableCell className="font-medium text-sm">{s.name}</TableCell>
                      <TableCell className="hidden md:table-cell text-xs text-muted-foreground">{s.department}</TableCell>
                      <TableCell className="text-sm text-emerald-600 font-medium">{faDigits(s.present)}</TableCell>
                      <TableCell className="text-sm text-red-600 font-medium">{s.absent ? faDigits(s.absent) : '—'}</TableCell>
                      <TableCell className="text-sm text-amber-600 font-medium">{s.leave ? faDigits(s.leave) : '—'}</TableCell>
                      <TableCell className="text-sm font-medium">{minutesToHM(s.workedMinutes)}</TableCell>
                      <TableCell className="text-sm">{s.lateMinutes ? <span className="text-orange-600">{durationFa(s.lateMinutes)}</span> : '—'}</TableCell>
                      <TableCell className="text-sm">{s.earlyLeaveMinutes ? <span className="text-yellow-700 dark:text-yellow-300">{durationFa(s.earlyLeaveMinutes)}</span> : '—'}</TableCell>
                      <TableCell className="text-sm font-medium text-teal-600">{s.overtimeMinutes ? durationFa(s.overtimeMinutes) : '—'}</TableCell>
                    </TableRow>
                  ))}
                  {summary.length === 0 && <TableRow><TableCell colSpan={11} className="text-center text-muted-foreground py-10">داده‌ای برای این ماه نیست</TableCell></TableRow>}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
        {/* v1.10.1 (final-audit §3-item5): the color legend prints with the
            MONTHLY report too (not only the attendance tab) — every printed
            report is self-explanatory. */}
        <PrintStatusLegend />
        <PrintFooter />
      </div>
    </div>
  )
}

function minutesFa(m: number) { return durationFa(m) }

/* ---------------- tab 2: attendance report (گزارش تردد) ---------------- */
interface AttendancePunch {
  id: string; timestamp: string; effectiveDirection?: string | null
  directionSource?: string | null; deviceDirection?: string | null; source?: string | null
}

interface AttendanceReportRow {
  date: string; personId: string; code: string; name: string; department: string
  shift: string; status: string; firstIn?: string | null; lastOut?: string | null
  workedMinutes: number; lateMinutes: number; earlyLeaveMinutes: number; overtimeMinutes: number
  leaveMinutes: number; missionMinutes?: number; nightMinutes?: number
  leaveType?: string | null
  reviewStatus?: string; reviewNote?: string | null; reviewOutcome?: string | null
  /** v1.10.0 (§4): synthesized Fridays (no DB row) — display-only rows the
   *  API adds so a Friday never silently disappears from the report. */
  fridayOnly?: boolean
  punches: AttendancePunch[]
}

const DIR_FA = (d?: string | null) => (d === 'IN' ? 'ورود' : d === 'OUT' ? 'خروج' : 'نامشخص')
const DIR_COLOR = (d?: string | null) =>
  d === 'IN' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-200'
    : d === 'OUT' ? 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200'
      : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300'
const SRC_FA = (s?: string | null) => (s === 'DEVICE' ? 'دستگاه' : s === 'SEQUENCE' ? 'الگوریتم ترتیبی' : '')

function AttendanceReportTab({ boot }: { boot: Bootstrap }) {
  const { toast } = useToast()
  const mr = jalaliMonthRange(boot.today.jy, boot.today.jm)
  const [from, setFrom] = useState(markerKey(mr.startMarker))
  const [to, setTo] = useState(markerKey(mr.endMarker))
  const [dept, setDept] = useState('all')
  const [q, setQ] = useState('')
  // v1.10.0 (§5): server-side day filters (wired into /api/reports)
  const [late, setLate] = useState('all')
  const [early, setEarly] = useState('all')
  const [review, setReview] = useState('all')
  const [rows, setRows] = useState<AttendanceReportRow[]>([])
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  // v1.10.0 (§2): Excel export is permission-gated (reports.export)
  const canExport = hasPerm(boot.access, 'reports.export')

  const load = async () => {
    setLoading(true)
    try {
      const res = await api<{ rows: AttendanceReportRow[] }>(
        `/api/reports?type=attendance&from=${from}&to=${to}&departmentId=${dept === 'all' ? '' : dept}&q=${encodeURIComponent(q)}${dayFlagsQs(late, early, review)}`,
      )
      setRows(res.rows)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [from, to, dept, late, early, review])

  // the search box filters the visible rows instantly (the q param also goes
  // to the API, but rows are person-scoped there only for the punches)
  const filtered = rows.filter((r) => {
    if (q) {
      const needle = q.trim()
      if (!String(r.name).includes(needle) && !String(r.code).includes(needle)) return false
    }
    return true
  })

  const { sorted, sortState, onHeaderClick } = useTableSort(filtered, {
    date: (r) => new Date(r.date).getTime(),
    name: (r) => r.name,
    status: (r) => r.status,
    worked: (r) => r.workedMinutes,
    late: (r) => r.lateMinutes,
    early: (r) => r.earlyLeaveMinutes,
  }, 'date', 'desc')

  const exportUrl = `/api/reports?type=attendance&from=${from}&to=${to}&departmentId=${dept === 'all' ? '' : dept}&q=${encodeURIComponent(q)}${dayFlagsQs(late, early, review)}&export=xlsx`

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 no-print print:hidden">
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">از</span>
          <div className="w-32"><JalaliDatePicker value={from} onChange={setFrom} /></div>
          <span className="text-muted-foreground">تا</span>
          <div className="w-32"><JalaliDatePicker value={to} onChange={setTo} /></div>
        </div>
        <Select value={dept} onValueChange={setDept}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همه دپارتمان‌ها</SelectItem>
            {boot.departments.map((d) => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
          </SelectContent>
        </Select>
        {/* v1.10.0 (§5): server-side تأخیر/تعجیل/بازبینی filters — wired into
            the /api/reports query (applied to the FULL dataset) */}
        <DayFlagSelect title="تأخیر" yesLabel="دارای تأخیر" noLabel="بدون تأخیر" value={late} onChange={setLate} />
        <DayFlagSelect title="تعجیل" yesLabel="دارای تعجیل" noLabel="بدون تعجیل" value={early} onChange={setEarly} />
        <Select value={review} onValueChange={setReview}>
          <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">بازبینی: همه</SelectItem>
            <SelectItem value="1">فقط نیازمند بازبینی</SelectItem>
          </SelectContent>
        </Select>
        <div className="relative flex-1 min-w-44">
          <Search className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input placeholder="جستجوی نام یا کد…" value={q} onChange={(e) => setQ(e.target.value)} className="pr-9" />
        </div>
        <Button variant="outline" onClick={load} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></Button>
        {canExport && (
          <a href={exportUrl} title="خروجی Excel">
            <Button variant="outline" className="gap-1.5"><FileSpreadsheet className="h-4 w-4" /> خروجی Excel</Button>
          </a>
        )}
        <Button variant="outline" onClick={() => window.print()} className="gap-1.5"><Printer className="h-4 w-4" /> چاپ</Button>
      </div>

      <div className="no-print print:hidden">
        <PresetBar
          type="attendance"
          filters={{ from, to, departmentId: dept, q, late, early, review }}
          onApply={(f) => {
            if (typeof f.from === 'string') setFrom(f.from)
            if (typeof f.to === 'string') setTo(f.to)
            if (typeof f.departmentId === 'string') setDept(f.departmentId || 'all')
            if (typeof f.q === 'string') setQ(f.q)
            if (typeof f.late === 'string') setLate(f.late)
            if (typeof f.early === 'string') setEarly(f.early)
            if (typeof f.review === 'string') setReview(f.review)
          }}
        />
      </div>

      {/* v1.10.0 (§6): the UNIFIED print area of this report — print-only
          header (org name + report title + Jalali range), the table (its
          thead repeats on every printed page), the day-status legend and the
          generation-stamp footer; only this subtree prints (see the print CSS
          in ReportsView). */}
      <div className="hozor-print print-area">
        {/* v1.10.2: weekday beside both range ends (display-only) */}
        <PrintHeader orgName={boot.settings?.org_name ?? ''} title="گزارش تردد" range={`${gregKeyToJalaliWithWeekday(from)} تا ${gregKeyToJalaliWithWeekday(to)}`} />
        <Card>
          <CardContent className="p-0">
            <div className="max-h-[70vh] overflow-auto">
              <Table>
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow>
                    <TableHead className="w-8 no-print" />
                    <SortableHead label="تاریخ" sortKey="date" sortState={sortState} onHeaderClick={onHeaderClick} />
                    <TableHead>کد</TableHead>
                    <SortableHead label="نام" sortKey="name" sortState={sortState} onHeaderClick={onHeaderClick} />
                    <TableHead className="hidden md:table-cell">شیفت</TableHead>
                    <TableHead>اولین ورود</TableHead>
                    <TableHead>آخرین خروج</TableHead>
                    <TableHead className="text-center">تعداد تردد</TableHead>
                    <SortableHead label="کارکرد" sortKey="worked" sortState={sortState} onHeaderClick={onHeaderClick} />
                    <SortableHead label="تأخیر" sortKey="late" sortState={sortState} onHeaderClick={onHeaderClick} />
                    {/* v1.10.0 (§5): تعجیل column — mirrors تأخیر (sortable, yellow) */}
                    <SortableHead label="تعجیل" sortKey="early" sortState={sortState} onHeaderClick={onHeaderClick} />
                    <SortableHead label="وضعیت" sortKey="status" sortState={sortState} onHeaderClick={onHeaderClick} />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sorted.map((r) => {
                    const key = `${r.personId}|${String(r.date).slice(0, 10)}`
                    const isOpen = expanded === key
                    // v1.10.0 (§4+§5): the display status comes from the SHARED
                    // dayDisplayStatus — a Friday without a row is synthesized
                    // by the API with fridayOnly («جمعه (تعطیل هفتگی)») and a day
                    // with BOTH تأخیر و تعجیل shows «تأخیر + تعجیل»; the raw
                    // engine enum is never displayed.
                    const ds = dayDisplayStatus({ status: r.status, lateMinutes: r.lateMinutes, earlyLeaveMinutes: r.earlyLeaveMinutes, fridayOnly: r.fridayOnly })
                    return (
                      <Fragment key={key}>
                        <TableRow className="cursor-pointer" onClick={() => setExpanded(isOpen ? null : key)}>
                          <TableCell className="w-8 no-print text-muted-foreground">
                            {isOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                          </TableCell>
                          {/* v1.10.2: weekday name from the date's own value (display-only — sort still uses r.date) */}
                          <TableCell className="text-xs" dir="ltr">{gregKeyToJalaliWithWeekday(String(r.date).slice(0, 10))}</TableCell>
                          <TableCell dir="ltr" className="font-mono text-xs">{r.code}</TableCell>
                          <TableCell className="font-medium text-sm">{r.name}</TableCell>
                          <TableCell className="hidden md:table-cell text-xs text-muted-foreground">{r.shift || '—'}</TableCell>
                          <TableCell className="text-xs" dir="ltr">{r.firstIn ? faTime(r.firstIn) : '—'}</TableCell>
                          <TableCell className="text-xs" dir="ltr">{r.lastOut ? faTime(r.lastOut) : '—'}</TableCell>
                          <TableCell className="text-sm text-center">{faDigits(r.punches?.length ?? 0)}</TableCell>
                          <TableCell className="text-sm">{durationFa(r.workedMinutes)}</TableCell>
                          <TableCell className="text-sm">{r.lateMinutes ? <span className="text-orange-600">{durationFa(r.lateMinutes)}</span> : '—'}</TableCell>
                          <TableCell className="text-sm">{r.earlyLeaveMinutes ? <span className="text-yellow-700 dark:text-yellow-300">{durationFa(r.earlyLeaveMinutes)}</span> : '—'}</TableCell>
                          <TableCell>
                            <div className="flex items-center gap-1 flex-wrap">
                              <span className={`px-2 py-0.5 rounded-full text-[11px] ${DAY_DISPLAY_COLOR[ds]}`} title={DAY_DISPLAY_FA[ds]}>{DAY_DISPLAY_FA[ds]}</span>
                              {r.reviewStatus === 'NEEDED' && <Badge variant="outline" className="text-[10px] text-fuchsia-700 dark:text-fuchsia-300">بازبینی</Badge>}
                            </div>
                          </TableCell>
                        </TableRow>
                        {isOpen && (
                          <TableRow>
                            <TableCell colSpan={12} className="bg-muted/30 p-3">
                              <div className="text-xs space-y-1.5">
                                <div className="font-medium">ترددهای این روز ({faDigits(r.punches?.length ?? 0)})</div>
                                {r.reviewNote && <div className="text-[11px] text-muted-foreground">یادداشت بازبینی: {r.reviewNote}</div>}
                                <div className="flex flex-wrap gap-1.5">
                                  {(r.punches ?? []).map((pu) => (
                                    <span key={pu.id} className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-1">
                                      <span dir="ltr" className="font-mono">{faTime(pu.timestamp)}</span>
                                      <span className={`px-1.5 rounded text-[10px] ${DIR_COLOR(pu.effectiveDirection)}`}>{DIR_FA(pu.effectiveDirection)}</span>
                                      {SRC_FA(pu.directionSource) && <span className="text-[9px] text-muted-foreground">{SRC_FA(pu.directionSource)}</span>}
                                    </span>
                                  ))}
                                  {(r.punches ?? []).length === 0 && <span className="text-muted-foreground">ترددی ثبت نشده است.</span>}
                                </div>
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    )
                  })}
                  {sorted.length === 0 && <TableRow><TableCell colSpan={12} className="text-center text-muted-foreground py-10">داده‌ای در این بازه نیست</TableCell></TableRow>}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
        {/* v1.10.0 (§6): the day-status legend — every state this report can
            contain, with the exact colors kept on paper */}
        <PrintStatusLegend />
        <PrintFooter />
      </div>
    </div>
  )
}

/* ---------------- tab 3: payroll report (حقوق و دستمزد — payroll.view) ---------------- */
/** v1.10.0 (§3): amendments are visible rows — never silently merged into the
 *  frozen line; each lists its status/reason and the old→new net (ریال). */
interface PayrollAmendmentT {
  id: string; status: string; reason: string
  oldNetPay: number; newNetPay: number
  adjustments: Array<{ label?: string; kind?: string; amount?: number }>
  createdBy?: string | null; approvedBy?: string | null
  approvedAt?: string | null; createdAt: string
}

interface PayrollReportLine {
  lineId: string; personId: string; code: string; name: string; department: string
  presentDays: number; absentDays: number; leaveDaysAnnual: number; leaveDaysSick: number
  overtimeMinutes: number; nightMinutes: number
  grossEarnings: number; totalDeductions: number; netPay: number
  /** netPay + the approved amendments' delta */
  effectiveNetPay: number
  adjusted: boolean; amended?: boolean; prevNetPay: number | null; delta: number | null
  amendments: PayrollAmendmentT[]
}

interface PayrollReportData {
  run: { id: string; jYear: number; jMonth: number; status: string } | null
  lines: PayrollReportLine[]
  totals: { gross: number; deductions: number; net: number; effectiveNet: number; prevNet: number | null }
}

const periodFa = (jy: number, jm: number) => faDigits(`${jy}/${String(jm).padStart(2, '0')}`)
const AMEND_STATUS_FA: Record<string, string> = { DRAFT: 'پیش‌نویس', APPROVED: 'تأییدشده' }

function PayrollReportTab({ boot }: { boot: Bootstrap }) {
  const { toast } = useToast()
  const [runs, setRuns] = useState<Array<{ id: string; jYear: number; jMonth: number; status: string; lineCount: number; totalNet: number }>>([])
  const [runId, setRunId] = useState('')
  const [data, setData] = useState<PayrollReportData | null>(null)
  const [loading, setLoading] = useState(false)
  // v1.10.0 (§3): the expandable amendments row of a line
  const [expandedAmend, setExpandedAmend] = useState<string | null>(null)
  // v1.10.0 (§2): the payroll Excel goes through /api/payroll/export which
  // requires payroll.export (server-aligned gating; the API re-checks).
  const canExport = hasPerm(boot.access, 'payroll.export')

  useEffect(() => {
    api<{ runs: typeof runs }>('/api/payroll/runs')
      .then((r) => {
        setRuns(r.runs)
        setRunId((cur) => cur || r.runs[0]?.id || '')
      })
      .catch(() => {})
  }, [])

  const load = async () => {
    setLoading(true)
    try {
      const res = await api<PayrollReportData>(`/api/reports?type=payroll&runId=${runId}`)
      setData(res)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoading(false) }
  }
  useEffect(() => { if (runId) load() }, [runId])

  const { sorted, sortState, onHeaderClick } = useTableSort(data?.lines ?? [], {
    code: (l) => l.code,
    name: (l) => l.name,
    net: (l) => l.netPay,
    effNet: (l) => l.effectiveNetPay,
    delta: (l) => l.delta,
  }, 'code', 'asc')

  const run = data?.run

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 no-print print:hidden">
        <Select value={runId || 'none'} onValueChange={(v) => setRunId(v === 'none' ? '' : v)}>
          <SelectTrigger className="w-56"><SelectValue placeholder="انتخاب دوره…" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="none">— انتخاب دوره —</SelectItem>
            {runs.map((r) => (
              <SelectItem key={r.id} value={r.id}>
                <span dir="ltr">{periodFa(r.jYear, r.jMonth)}</span> — {RUN_STATUS_FA[r.status] ?? r.status} ({faDigits(r.lineCount)} فیش)
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={load} disabled={loading || !runId}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></Button>
        {runId && canExport && (
          <a href={`/api/payroll/export?runId=${runId}`} title="خروجی Excel">
            <Button variant="outline" className="gap-1.5"><FileSpreadsheet className="h-4 w-4" /> خروجی Excel</Button>
          </a>
        )}
        <Button variant="outline" onClick={() => window.print()} className="gap-1.5"><Printer className="h-4 w-4" /> چاپ</Button>
      </div>

      <div className="no-print print:hidden">
        <PresetBar
          type="payroll"
          filters={{ runId }}
          onApply={(f) => { if (typeof f.runId === 'string') setRunId(f.runId) }}
        />
      </div>

      {runs.length === 0 && (
        <Card className="no-print"><CardContent className="text-center text-muted-foreground py-10 text-sm">هنوز دورهٔ حقوقی محاسبه نشده است — از ماژول «حقوق و دستمزد» دورهٔ جدید محاسبه کنید.</CardContent></Card>
      )}

      {data && (
        <div className="hozor-print print-area">
          <PrintHeader orgName={boot.settings?.org_name ?? ''} title="گزارش حقوق و دستمزد" range={run ? `دورهٔ ${periodFa(run.jYear, run.jMonth)}` : '—'} />
          {run && (
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge variant="secondary" dir="ltr">{periodFa(run.jYear, run.jMonth)}</Badge>
              <Badge variant={run.status === 'FINALIZED' ? 'default' : 'secondary'}>{RUN_STATUS_FA[run.status] ?? run.status}</Badge>
              <span className="px-2 py-1 rounded-full bg-muted">جمع مزایا: {rial(data.totals.gross)} ریال</span>
              <span className="px-2 py-1 rounded-full bg-muted">جمع کسور: {rial(data.totals.deductions)} ریال</span>
              <span className="px-2 py-1 rounded-full bg-muted">خالص: {rial(data.totals.net)} ریال</span>
              {/* v1.10.0 (§3): the EFFECTIVE net — the frozen line plus the
                  approved amendments' delta */}
              <span className="px-2 py-1 rounded-full bg-muted">خالص مؤثر: {rial(data.totals.effectiveNet)} ریال</span>
              {data.totals.prevNet != null && (
                <span className="px-2 py-1 rounded-full bg-muted">خالص دورهٔ قبل: {rial(data.totals.prevNet)} ریال</span>
              )}
            </div>
          )}

          <Card>
            <CardContent className="p-0">
              <div className="max-h-[65vh] overflow-auto">
                <Table>
                  <TableHeader className="sticky top-0 bg-background z-10">
                    <TableRow>
                      <TableHead className="w-8 no-print" />
                      <SortableHead label="کد" sortKey="code" sortState={sortState} onHeaderClick={onHeaderClick} />
                      <SortableHead label="نام" sortKey="name" sortState={sortState} onHeaderClick={onHeaderClick} />
                      <TableHead className="hidden md:table-cell">دپارتمان</TableHead>
                      <TableHead className="text-center">روز حضور</TableHead>
                      <TableHead className="text-center">روز غیبت</TableHead>
                      <TableHead className="text-center">مرخصی استعلاجی</TableHead>
                      <TableHead>اضافه‌کاری</TableHead>
                      <TableHead>شب‌کاری</TableHead>
                      <SortableHead label="خالص" sortKey="net" sortState={sortState} onHeaderClick={onHeaderClick} />
                      {/* v1.10.0 (§3): خالص مؤثر = فیش + اثر اصلاحیه‌های تأییدشده */}
                      <SortableHead label="خالص مؤثر" sortKey="effNet" sortState={sortState} onHeaderClick={onHeaderClick} />
                      <SortableHead label="دلتا" sortKey="delta" sortState={sortState} onHeaderClick={onHeaderClick} />
                      <TableHead>نشان‌ها</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sorted.map((l) => {
                      const amendOpen = expandedAmend === l.lineId
                      const amendCount = l.amendments?.length ?? 0
                      return (
                        <Fragment key={l.lineId}>
                          <TableRow>
                            <TableCell className="w-8 no-print">
                              {amendCount > 0 && (
                                <button
                                  type="button"
                                  className="text-muted-foreground hover:text-foreground"
                                  onClick={() => setExpandedAmend(amendOpen ? null : l.lineId)}
                                  title="اصلاحیه‌های این فیش"
                                >
                                  {amendOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                                </button>
                              )}
                            </TableCell>
                            <TableCell dir="ltr" className="font-mono text-xs">{l.code}</TableCell>
                            <TableCell className="font-medium text-sm">{l.name}</TableCell>
                            <TableCell className="hidden md:table-cell text-xs text-muted-foreground">{l.department}</TableCell>
                            <TableCell className="text-sm text-center">{faDigits(l.presentDays)}</TableCell>
                            <TableCell className="text-sm text-center">{l.absentDays ? faDigits(l.absentDays) : '—'}</TableCell>
                            <TableCell className="text-sm text-center">{l.leaveDaysSick ? faDigits(l.leaveDaysSick) : '—'}</TableCell>
                            <TableCell className="text-sm">{durationFa(l.overtimeMinutes)}</TableCell>
                            <TableCell className="text-sm">{durationFa(l.nightMinutes)}</TableCell>
                            <TableCell className="text-sm font-medium whitespace-nowrap">{rial(l.netPay)}</TableCell>
                            <TableCell className="text-sm font-medium whitespace-nowrap">{rial(l.effectiveNetPay)}</TableCell>
                            <TableCell className="text-sm whitespace-nowrap" dir="ltr">
                              {l.delta == null ? '—' : (
                                <span className={l.delta > 0 ? 'text-emerald-600' : l.delta < 0 ? 'text-red-600' : 'text-muted-foreground'}>
                                  {l.delta > 0 ? '▲' : l.delta < 0 ? '▼' : ''} {Number(Math.abs(l.delta)).toLocaleString('fa-IR')}
                                </span>
                              )}
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-1 flex-wrap">
                                {l.adjusted && <Badge variant="outline" className="text-[10px]">اصلاح‌شده</Badge>}
                                {amendCount > 0 && (
                                  <Badge variant="outline" className="text-[10px] text-amber-700 dark:text-amber-300">اصلاحیه ({faDigits(amendCount)})</Badge>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                          {amendOpen && amendCount > 0 && (
                            <TableRow>
                              <TableCell colSpan={13} className="bg-muted/30 p-3">
                                <div className="text-xs space-y-2">
                                  <div className="font-medium">اصلاحیه‌های این فیش ({faDigits(amendCount)})</div>
                                  {l.amendments.map((a) => (
                                    <div key={a.id} className="rounded-md border bg-background p-2 space-y-1.5">
                                      <div className="flex items-center gap-1.5 flex-wrap">
                                        <Badge variant="outline" className={`text-[10px] ${a.status === 'APPROVED' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}`}>
                                          {AMEND_STATUS_FA[a.status] ?? a.status}
                                        </Badge>
                                        <span className="text-muted-foreground">{a.reason}</span>
                                      </div>
                                      <div className="whitespace-nowrap">
                                        خالص: از {Number(a.oldNetPay).toLocaleString('fa-IR')} به {Number(a.newNetPay).toLocaleString('fa-IR')} ریال
                                      </div>
                                      {(a.adjustments ?? []).length > 0 && (
                                        <div className="flex flex-wrap gap-1.5">
                                          {a.adjustments.map((adj, i) => (
                                            <span key={i} className="text-[10px] rounded border bg-muted/40 px-1.5 py-0.5">
                                              {adj.label}: {Number(adj.amount ?? 0).toLocaleString('fa-IR')} ریال{adj.kind === 'deduction' ? ' (کسور)' : ''}
                                            </span>
                                          ))}
                                        </div>
                                      )}
                                      <div className="text-[10px] text-muted-foreground">
                                        ثبت: {a.createdBy ?? '—'} — {jFormatFa(a.createdAt)}
                                        {a.approvedBy ? ` · تأیید: ${a.approvedBy}${a.approvedAt ? ` — ${jFormatFa(a.approvedAt)}` : ''}` : ''}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                        </Fragment>
                      )
                    })}
                    {sorted.length === 0 && <TableRow><TableCell colSpan={13} className="text-center text-muted-foreground py-10">فیشی در این دوره نیست</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
          {/* v1.10.1 (final-audit §3-item5): the color legend prints with the
              PAYROLL report too — same reasoning as the monthly tab. */}
          <PrintStatusLegend />
          <PrintFooter />
        </div>
      )}
    </div>
  )
}
