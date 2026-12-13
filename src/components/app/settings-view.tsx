'use client'

import { useEffect, useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'
import { SessionUser, Bootstrap, api, Person, ROLE_FA, full_name, Role, hasPerm } from './types'
import { faDigits, jFormatFa, faTime } from './jalali-ui'
import { useTableSort, SortableHead } from './sort-utils'
import { useToast } from '@/hooks/use-toast'
import { Save, Plus, Trash2, Loader2, Bell, Shield, Building, Percent, Database, HardDriveDownload, DatabaseBackup, AlertTriangle, Calendar, Globe, Pencil, Info, RefreshCw, MessageSquare, Send, RotateCw, Users, Copy, ChevronDown, X, ListChecks } from 'lucide-react'
import { JalaliDatePicker } from './jalali-ui'
import { Textarea } from '@/components/ui/textarea'
import { categoryFa } from './calendar-ui'

interface Props { user: SessionUser; boot: Bootstrap; reloadBoot: () => void }

const RULE_FA: Record<string, string> = {
  ABSENT: 'اعلان غیبت روزانه',
  LATE: 'اعلان تأخیر',
  CHECKIN: 'اعلان هر ورود',
  LEAVE_REQUEST: 'اعلان درخواست مرخصی',
  OT_REQUEST: 'اعلان درخواست اضافه‌کاری',
}

/** v1.10.0 (§7): notification TYPE → Persian label (history view). */
const NOTIF_TYPE_FA: Record<string, string> = {
  ABSENT: 'غیبت',
  LATE: 'تأخیر',
  CHECKIN: 'ورود',
  LEAVE_REQUEST: 'درخواست مرخصی',
  OT_REQUEST: 'درخواست اضافه‌کاری',
  PUNCH: 'تردد جدید',
  UNMATCHED_PUNCH: 'تردد بدون تطبیق',
  APPROVED: 'تأیید درخواست',
  REJECTED: 'رد درخواست',
  CANCELLED: 'لغو درخواست',
  PENDING: 'در انتظار',
  INFO: 'اطلاع‌رسانی',
}

/** v1.10.0 (§7): notification SOURCE → Persian label (RULE | SYSTEM | SMS | IDEAL | CALENDAR | MIGRATED…). */
const NOTIF_SOURCE_FA: Record<string, string> = {
  RULE: 'قواعد اعلان',
  SYSTEM: 'سیستم',
  MIGRATED: 'مهاجرت از نسخهٔ قبل',
  SMS: 'پیامک',
  IDEAL: 'یکپارچه‌سازی ایده‌آل',
  CALENDAR: 'تقویم',
}

/** v1.10.0 (§2): role org-scope → Persian label. */
const SCOPE_FA: Record<string, string> = {
  ALL: 'همهٔ سازمان',
  SELF: 'فقط خود',
  DEPARTMENTS: 'بخش‌های مشخص',
  MANAGED: 'زیرمجموعهٔ مدیریتی',
}

/** v1.10.0 (§6): SMS recipient watch mode → Persian label. */
const WATCH_MODE_FA: Record<string, string> = {
  SELF: 'خودم',
  ALL: 'همه',
  DEPARTMENTS: 'بخش‌ها',
  PERSONS: 'پرسنل مشخص',
}

/* ------------------------------------------------------------------ */
/* v1.10.0 — local API contracts (defined here; types.ts is not shared  */
/* with the client for these endpoints yet).                           */
/* ------------------------------------------------------------------ */

/** GET /api/roles row. */
interface RoleRow {
  id: string
  slug: string
  name: string
  description: string | null
  permissions: string[] // '*' only for the SUPER_ADMIN system role
  isSystem: boolean
  scopeType: 'ALL' | 'SELF' | 'DEPARTMENTS' | 'MANAGED'
  scopeDepartmentIds: string[]
  active: boolean
  userCount: number
}

/** GET /api/roles → registry (permission/module/action keys → Persian labels). */
interface RolesRegistry {
  permissions: Record<string, string>
  modules: Record<string, string>
  actions: Record<string, string>
}

/** GET /api/sms/recipients row. */
interface SmsRecipientRow {
  id: string
  userId: string | null
  username: string | null
  fullName: string | null
  phones: string[]
  onIn: boolean
  onOut: boolean
  enabled: boolean
  watchMode: 'SELF' | 'ALL' | 'DEPARTMENTS' | 'PERSONS'
  watchIds: string[]
  note: string | null
  legacy: boolean
  createdAt: string
}

/** GET /api/notifications/history row. */
interface HistoryRow {
  id: string
  title: string
  body: string
  type: string
  source: string
  createdAt: string
  read: boolean
  refId: string | null
  userId: string | null
  username: string | null
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** Jalali date + time of an API ISO string (Tehran) — same approach as the bell popover in shell.tsx. */
function faDateTime(d: string): string {
  const date = new Date(d)
  if (isNaN(date.getTime())) return '-'
  return new Intl.DateTimeFormat('fa-IR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Tehran' }).format(date)
}

/** Copy text to the clipboard (async API first, legacy fallback second). */
async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fall through to the legacy path */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/** Live SMS template preview — the sample person: علی رضایی، ۰۸:۳۲، امروز، دستگاه ورودی ۱، فروش. */
function smsPreview(tpl: string, direction: 'ورود' | 'خروج'): string {
  return (tpl || '')
    .replace(/\{\{firstName\}\}/g, 'علی')
    .replace(/\{\{lastName\}\}/g, 'رضایی')
    .replace(/\{\{time\}\}/g, '۰۸:۳۲')
    .replace(/\{\{date\}\}/g, jFormatFa(new Date()))
    .replace(/\{\{direction\}\}/g, direction)
    .replace(/\{\{device\}\}/g, 'دستگاه ورودی ۱')
    .replace(/\{\{department\}\}/g, 'فروش')
}

/** The variable guide rows (متغیر | توضیح | مقدار نمونه | خروجی نمونه). */
const SMS_TEMPLATE_VARS: Array<{ key: string; desc: string; sample: string; output: string }> = [
  { key: 'firstName', desc: 'نام', sample: 'علی', output: 'علی' },
  { key: 'lastName', desc: 'نام خانوادگی', sample: 'رضایی', output: 'رضایی' },
  { key: 'time', desc: 'ساعت ورود/خروج به وقت تهران', sample: '۰۸:۳۲', output: '۰۸:۳۲' },
  { key: 'date', desc: 'تاریخ شمسی', sample: '۱۴۰۵/۰۹/۱۲', output: '۱۴۰۵/۰۹/۱۲' },
  { key: 'direction', desc: 'جهت تردد', sample: 'ورود/خروج', output: 'ورود' },
  { key: 'device', desc: 'نام دستگاه', sample: 'دستگاه ورودی ۱', output: 'دستگاه ورودی ۱' },
  { key: 'department', desc: 'بخش پرسنل', sample: 'فروش', output: 'فروش' },
]

const PHONE_RE = /^09\d{9}$/

/* ================================================================== */
/* ROOT — v1.10.0 (§2): every tab is permission-gated by the           */
/* SERVER-provided boot.access (hiding is cosmetic; the API re-checks). */
/* ================================================================== */
export function SettingsView({ boot, reloadBoot }: Props) {
  const access = boot.access
  const canSettingsEdit = hasPerm(access, 'settings.edit')
  const canUsersView = hasPerm(access, 'users.view')
  const canSmsView = hasPerm(access, 'sms.view')
  const canNotifRules = hasPerm(access, 'notifications.manage_rules')
  const canCalendar = hasPerm(access, 'calendar.manage')
  const isSuperAdmin = access.roleSlug === 'SUPER_ADMIN' // db-admin stays SUPER_ADMIN-only (hard rule)
  const canAudit = hasPerm(access, 'audit.view') || canUsersView

  const firstTab =
    canSettingsEdit ? 'general'
    : canNotifRules ? 'notifications'
    : canUsersView ? 'users'
    : canSmsView ? 'sms'
    : canAudit ? 'audit'
    : canCalendar ? 'calendar'
    : isSuperAdmin ? 'database'
    : ''

  if (!firstTab) {
    return (
      <Alert dir="rtl">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>دسترسی به تنظیمات</AlertTitle>
        <AlertDescription>شما مجوز مشاهدهٔ هیچ بخشی از تنظیمات را ندارید.</AlertDescription>
      </Alert>
    )
  }

  return (
    <Tabs defaultValue={firstTab} dir="rtl">
      <TabsList className="mb-4 flex-wrap">
        {canSettingsEdit && <TabsTrigger value="general">عمومی</TabsTrigger>}
        {canNotifRules && <TabsTrigger value="notifications">اعلان‌های هوشمند</TabsTrigger>}
        {canSmsView && <TabsTrigger value="sms">تنظیمات پیامک</TabsTrigger>}
        {canUsersView && <TabsTrigger value="users">کاربران و نقش‌ها</TabsTrigger>}
        {canAudit && <TabsTrigger value="audit">گزارش فعالیت</TabsTrigger>}
        {canCalendar && <TabsTrigger value="calendar">تقویم و تعطیلات</TabsTrigger>}
        {isSuperAdmin && <TabsTrigger value="database">مدیریت دیتابیس</TabsTrigger>}
      </TabsList>
      {canSettingsEdit && <TabsContent value="general"><GeneralTab boot={boot} reloadBoot={reloadBoot} /></TabsContent>}
      {canNotifRules && <TabsContent value="notifications"><NotificationsTab boot={boot} reloadBoot={reloadBoot} /></TabsContent>}
      {canSmsView && <TabsContent value="sms"><SmsTab boot={boot} /></TabsContent>}
      {canUsersView && <TabsContent value="users"><UsersTab boot={boot} reloadBoot={reloadBoot} /></TabsContent>}
      {canAudit && <TabsContent value="audit"><AuditTab /></TabsContent>}
      {canCalendar && <TabsContent value="calendar"><CalendarTab /></TabsContent>}
      {isSuperAdmin && <TabsContent value="database"><DatabaseTab /></TabsContent>}
    </Tabs>
  )
}

/* -------- general (settings.edit — the org/rates form; the SMS      */
/* connection moved to its own permission-gated tab in v1.10.0) -------- */
function GeneralTab({ boot, reloadBoot }: { boot: Bootstrap; reloadBoot: () => void }) {
  const [form, setForm] = useState({
    org_name: boot.settings?.org_name ?? '',
    ot_rate_normal: boot.settings?.ot_rate_normal ?? '1.4',
    ot_rate_friday: boot.settings?.ot_rate_friday ?? '1.6',
    ot_rate_holiday: boot.settings?.ot_rate_holiday ?? '2',
    // Phase 2 S3 (min_excess): overtime activation threshold (minutes) — gates
    // activation, never subtracted from the excess; server validates integer ≥ 0.
    ot_threshold_minutes: boot.settings?.ot_threshold_minutes ?? '30',
  })
  const [saving, setSaving] = useState(false)
  const { toast } = useToast()

  const save = async () => {
    setSaving(true)
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ settings: form }) })
      reloadBoot()
      toast({ title: 'تنظیمات ذخیره شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 max-w-4xl">
      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><Building className="h-4 w-4 text-primary" /> سازمان</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1.5"><Label>نام سازمان</Label><Input value={form.org_name} onChange={(e) => setForm({ ...form, org_name: e.target.value })} /></div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><Percent className="h-4 w-4 text-primary" /> ضرایب اضافه‌کاری</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1.5"><Label className="text-xs">عادی</Label><Input dir="ltr" type="number" step="0.1" value={form.ot_rate_normal} onChange={(e) => setForm({ ...form, ot_rate_normal: e.target.value })} /></div>
            <div className="space-y-1.5"><Label className="text-xs">جمعه</Label><Input dir="ltr" type="number" step="0.1" value={form.ot_rate_friday} onChange={(e) => setForm({ ...form, ot_rate_friday: e.target.value })} /></div>
            <div className="space-y-1.5"><Label className="text-xs">تعطیل رسمی</Label><Input dir="ltr" type="number" step="0.1" value={form.ot_rate_holiday} onChange={(e) => setForm({ ...form, ot_rate_holiday: e.target.value })} /></div>
          </div>
          <div className="space-y-1.5 border-t pt-3">
            <Label className="text-xs">آستانه فعال‌شدن اضافه‌کاری (دقیقه)</Label>
            <Input dir="ltr" type="number" step="1" min="0" value={form.ot_threshold_minutes} onChange={(e) => setForm({ ...form, ot_threshold_minutes: e.target.value })} />
            <p className="text-[10px] text-muted-foreground">مازاد کارکرد فقط پس از عبور از این آستانه، اضافه‌کاری واقعی می‌شود؛ آستانه از مازاد کم نمی‌شود (پیش‌فرض ۳۰ دقیقه).</p>
          </div>
        </CardContent>
      </Card>

      <div className="md:col-span-2">
        <Button onClick={save} disabled={saving} className="gap-1.5">{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} ذخیره تنظیمات</Button>
      </div>
    </div>
  )
}

/* -------- notifications: rules + history sub-tabs (manage_rules) ---- */
function NotificationsTab({ boot, reloadBoot }: { boot: Bootstrap; reloadBoot: () => void }) {
  return (
    <Tabs defaultValue="rules" dir="rtl">
      <TabsList className="mb-4">
        <TabsTrigger value="rules">قواعد اعلان</TabsTrigger>
        <TabsTrigger value="history">تاریخچهٔ اعلان‌ها</TabsTrigger>
      </TabsList>
      <TabsContent value="rules"><RulesTab boot={boot} reloadBoot={reloadBoot} /></TabsContent>
      <TabsContent value="history"><HistoryTab /></TabsContent>
    </Tabs>
  )
}

/* -------- notification rules -------- */
function RulesTab({ boot, reloadBoot }: { boot: Bootstrap; reloadBoot: () => void }) {
  const { toast } = useToast()
  const [rules, setRules] = useState(boot.rules)
  const [sweeping, setSweeping] = useState(false)

  const update = async (id: string, patch: Record<string, unknown>) => {
    setRules(rules.map((r) => (r.id === id ? { ...r, ...patch } as typeof r : r)))
    try {
      await api('/api/notification-rules', { method: 'PUT', body: JSON.stringify({ id, ...patch }) })
    } catch {
      toast({ title: 'خطا در ذخیره', variant: 'destructive' })
      reloadBoot()
    }
  }

  // v1.10.0: the manual absence sweep lives with the rules it depends on
  // (permission notifications.manage_rules — same as this whole tab).
  const runSweep = async () => {
    setSweeping(true)
    try {
      const res = await api<{ checked: number; absents: number }>('/api/notifications', { method: 'POST' })
      toast({ title: 'بررسی غیبت انجام شد', description: `${faDigits(res.absents)} غیبت جدید از ${faDigits(res.checked)} نفر` })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSweeping(false) }
  }

  return (
    <Card className="max-w-3xl">
      <CardHeader className="pb-3 flex flex-row items-center justify-between flex-wrap gap-2">
        <CardTitle className="text-base flex items-center gap-2"><Bell className="h-4 w-4 text-primary" /> قوانین اعلان هوشمند</CardTitle>
        <Button variant="outline" size="sm" onClick={runSweep} disabled={sweeping} className="gap-1.5">
          {sweeping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Bell className="h-4 w-4" />} اجرای بررسی غیبت
        </Button>
      </CardHeader>
      <CardContent className="space-y-2">
        {rules.map((r) => (
          <div key={r.id} className="flex items-center gap-3 p-3 rounded-lg bg-muted/40 flex-wrap">
            <Switch checked={r.enabled} onCheckedChange={(v) => update(r.id, { enabled: v })} />
            <span className="text-sm font-medium flex-1 min-w-36">{RULE_FA[r.type] ?? r.type}</span>
            {r.type === 'LATE' && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                آستانه:
                <Input dir="ltr" type="number" className="w-16 h-7" value={r.thresholdMin}
                  onChange={(e) => update(r.id, { thresholdMin: Number(e.target.value) })} />
                دقیقه
              </div>
            )}
            <Select value={r.notifyRole} onValueChange={(v) => update(r.id, { notifyRole: v })}>
              <SelectTrigger className="w-36 h-8 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(Object.keys(ROLE_FA) as Role[]).filter((x) => x !== 'EMPLOYEE').map((role) => (
                  <SelectItem key={role} value={role}>{ROLE_FA[role]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
        {rules.length === 0 && <div className="text-sm text-muted-foreground py-4 text-center">قاعده‌ای تعریف نشده است.</div>}
        <p className="text-xs text-muted-foreground pt-2">اعلان‌ها به صورت درون‌برنامه‌ای (زنگ بالا) ارسال می‌شوند و در داشبورد زنده قابل مشاهده‌اند. تاریخچهٔ کامل اعلان‌ها در زیربرگ «تاریخچهٔ اعلان‌ها» است و هیچ‌وقت حذف نمی‌شود.</p>
      </CardContent>
    </Card>
  )
}

/* -------- notification history (v1.10.0 §7 — read-only, never deleted) -------- */
function HistoryTab() {
  const { toast } = useToast()
  const [q, setQ] = useState('')
  const [type, setType] = useState('')
  const [source, setSource] = useState('')
  const [read, setRead] = useState('') // '' | '1' | '0'
  const [from, setFrom] = useState('') // Gregorian day key (JalaliDatePicker contract)
  const [to, setTo] = useState('')
  const [page, setPage] = useState(1)
  const pageSize = 25
  const [items, setItems] = useState<HistoryRow[]>([])
  const [total, setTotal] = useState(0)
  const [wide, setWide] = useState(false)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [detail, setDetail] = useState<HistoryRow | null>(null)

  const load = async () => {
    setLoading(true)
    setErr('')
    try {
      const params = new URLSearchParams()
      if (q) params.set('q', q)
      if (type) params.set('type', type)
      if (source) params.set('source', source)
      if (read) params.set('read', read)
      if (from) params.set('from', from)
      if (to) params.set('to', to)
      params.set('page', String(page))
      params.set('pageSize', String(pageSize))
      const r = await api<{ items: HistoryRow[]; total: number; page: number; pageSize: number; wide: boolean }>(`/api/notifications/history?${params.toString()}`)
      setItems(r.items)
      setTotal(r.total)
      setWide(r.wide)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'خطا')
    } finally {
      setLoading(false)
    }
  }

  // text search debounced; filters & pagination reload (almost) immediately
  useEffect(() => {
    const t = setTimeout(load, q ? 350 : 0)
    return () => clearTimeout(t)
  }, [q, type, source, read, from, to, page])

  const pages = Math.max(1, Math.ceil(total / pageSize))
  const hasFilter = !!(q || type || source || read || from || to)

  const resetFilters = () => {
    setQ(''); setType(''); setSource(''); setRead(''); setFrom(''); setTo('')
    setPage(1)
  }

  const changeFilter = (fn: () => void) => { fn(); setPage(1) }

  return (
    <Card className="max-w-5xl">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2"><Info className="h-4 w-4 text-primary" /> تاریخچهٔ اعلان‌ها</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {/* filter bar */}
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1.5 min-w-44 flex-1">
            <Label className="text-xs">جستجو</Label>
            <Input value={q} onChange={(e) => changeFilter(() => setQ(e.target.value))} placeholder="جستجو در عنوان/متن…" />
          </div>
          <div className="space-y-1.5 w-40">
            <Label className="text-xs">نوع</Label>
            <Select value={type || 'all'} onValueChange={(v) => changeFilter(() => setType(v === 'all' ? '' : v))}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">همه</SelectItem>
                {Object.entries(NOTIF_TYPE_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 w-44">
            <Label className="text-xs">منبع</Label>
            <Select value={source || 'all'} onValueChange={(v) => changeFilter(() => setSource(v === 'all' ? '' : v))}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">همه</SelectItem>
                {Object.entries(NOTIF_SOURCE_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 w-36">
            <Label className="text-xs">وضعیت خوانده</Label>
            <Select value={read || 'all'} onValueChange={(v) => changeFilter(() => setRead(v === 'all' ? '' : v))}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">همه</SelectItem>
                <SelectItem value="1">خوانده‌شده</SelectItem>
                <SelectItem value="0">خوانده‌نشده</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 w-40">
            <Label className="text-xs">از تاریخ</Label>
            <JalaliDatePicker value={from} onChange={(v) => changeFilter(() => setFrom(v))} />
          </div>
          <div className="space-y-1.5 w-40">
            <Label className="text-xs">تا تاریخ</Label>
            <JalaliDatePicker value={to} onChange={(v) => changeFilter(() => setTo(v))} />
          </div>
          <div className="flex items-center gap-2">
            {hasFilter && <Button variant="ghost" size="sm" onClick={resetFilters} className="text-xs">حذف فیلترها</Button>}
            <Button variant="outline" size="sm" onClick={load} disabled={loading} title="به‌روزرسانی">
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </Button>
          </div>
        </div>

        {err && <div className="text-sm text-destructive">{err}</div>}

        <div className="max-h-[55vh] overflow-auto rounded-lg border">
          <Table>
            <TableHeader className="sticky top-0 bg-background z-10">
              <TableRow>
                <TableHead>عنوان</TableHead>
                <TableHead>نوع</TableHead>
                <TableHead>منبع</TableHead>
                {wide && <TableHead>گیرنده</TableHead>}
                <TableHead>زمان</TableHead>
                <TableHead>وضعیت</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && items.length === 0 && (
                <TableRow><TableCell colSpan={wide ? 6 : 5} className="text-center text-muted-foreground py-8"><Loader2 className="h-4 w-4 animate-spin inline ml-2" /> در حال بارگذاری…</TableCell></TableRow>
              )}
              {!loading && items.length === 0 && !err && (
                <TableRow><TableCell colSpan={wide ? 6 : 5} className="text-center text-muted-foreground py-8">رکوردی نیست</TableCell></TableRow>
              )}
              {items.map((n) => (
                <TableRow key={n.id} className="cursor-pointer" onClick={() => setDetail(n)}>
                  <TableCell className="text-sm max-w-56">
                    <div className="font-medium truncate" title={n.title}>{n.title}</div>
                    <div className="text-[11px] text-muted-foreground truncate max-w-56" title={n.body}>{n.body}</div>
                  </TableCell>
                  <TableCell><Badge variant="secondary" className="text-[10px]">{NOTIF_TYPE_FA[n.type] ?? n.type}</Badge></TableCell>
                  <TableCell><Badge variant="outline" className="text-[10px]">{NOTIF_SOURCE_FA[n.source] ?? n.source}</Badge></TableCell>
                  {wide && <TableCell dir="ltr" className="text-xs font-mono">{n.username ?? '—'}</TableCell>}
                  <TableCell className="text-xs whitespace-nowrap">{faDateTime(n.createdAt)}</TableCell>
                  <TableCell>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] ${n.read ? 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200'}`}>
                      {n.read ? 'خوانده‌شده' : 'خوانده‌نشده'}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <div className="flex items-center justify-center gap-2 text-xs flex-wrap">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>صفحهٔ قبلی</Button>
          <span className="text-muted-foreground">صفحهٔ {faDigits(page)} از {faDigits(pages)} — مجموع {faDigits(total)} رکورد</span>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))}>صفحهٔ بعدی</Button>
        </div>
        <p className="text-[11px] text-muted-foreground text-center">تاریخچهٔ اعلان‌ها هرگز حذف نمی‌شود؛ برای دیدن جزئیات روی هر ردیف کلیک کنید.</p>
      </CardContent>

      {/* details dialog — read-only (this tab NEVER deletes history) */}
      <Dialog open={!!detail} onOpenChange={(o) => { if (!o) setDetail(null) }}>
        <DialogContent dir="rtl" className="max-w-md">
          {detail && (
            <>
              <DialogHeader><DialogTitle>{detail.title}</DialogTitle></DialogHeader>
              <div className="space-y-3 text-sm">
                <div className="bg-muted/50 rounded-md p-3 whitespace-pre-line">{detail.body}</div>
                <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
                  <span className="text-muted-foreground">نوع:</span><span>{NOTIF_TYPE_FA[detail.type] ?? detail.type}</span>
                  <span className="text-muted-foreground">منبع:</span><span>{NOTIF_SOURCE_FA[detail.source] ?? detail.source}</span>
                  {wide && (<><span className="text-muted-foreground">گیرنده:</span><span dir="ltr" className="font-mono">{detail.username ?? '—'}</span></>)}
                  <span className="text-muted-foreground">زمان دقیق:</span><span>{faDateTime(detail.createdAt)}</span>
                  {detail.refId && (<><span className="text-muted-foreground">شناسهٔ مرجع:</span><span dir="ltr" className="font-mono">{detail.refId}</span></>)}
                  <span className="text-muted-foreground">وضعیت:</span><span>{detail.read ? 'خوانده‌شده' : 'خوانده‌نشده'}</span>
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setDetail(null)}>بستن</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  )
}

/* -------- users & roles (users.view; roles section needs users.roles) -- */
function UsersTab({ boot, reloadBoot }: { boot: Bootstrap; reloadBoot: () => void }) {
  const canRoles = hasPerm(boot.access, 'users.roles')
  const [roles, setRoles] = useState<RoleRow[]>([])
  const [registry, setRegistry] = useState<RolesRegistry | null>(null)
  const [rolesLoaded, setRolesLoaded] = useState(false)

  const loadRoles = async () => {
    try {
      const r = await api<{ roles: RoleRow[]; registry: RolesRegistry }>('/api/roles')
      setRoles(r.roles)
      setRegistry(r.registry)
      setRolesLoaded(true)
    } catch { /* fallback options below keep the user CRUD usable */ }
  }

  useEffect(() => { if (canRoles) loadRoles() }, [canRoles])

  // dynamic role options: the roles API list when permitted, otherwise the
  // slugs actually present in boot.users (labels fall back to ROLE_FA/slug).
  const roleOptions: Array<{ value: string; label: string }> = rolesLoaded && roles.length
    ? roles.map((r) => ({ value: r.slug, label: r.name }))
    : [...new Set(['EMPLOYEE', ...boot.users.map((u) => u.role)])].map((s) => ({ value: s, label: ROLE_FA[s as Role] ?? s }))
  const roleLabel = (slug: string) => roles.find((r) => r.slug === slug)?.name ?? ROLE_FA[slug as Role] ?? slug

  return (
    <div className="grid grid-cols-1 gap-4 max-w-4xl">
      <UsersCard boot={boot} reloadBoot={reloadBoot} roleOptions={roleOptions} roleLabel={roleLabel} />
      {canRoles ? (
        <RolesSection boot={boot} roles={roles} registry={registry} loaded={rolesLoaded} reload={loadRoles} />
      ) : (
        <Alert dir="rtl">
          <Shield className="h-4 w-4" />
          <AlertTitle>نقش‌ها و مجوزها</AlertTitle>
          <AlertDescription>برای مدیریت نقش‌ها مجوز users.roles لازم است.</AlertDescription>
        </Alert>
      )}
    </div>
  )
}

function UsersCard({ boot, reloadBoot, roleOptions, roleLabel }: {
  boot: Bootstrap
  reloadBoot: () => void
  roleOptions: Array<{ value: string; label: string }>
  roleLabel: (slug: string) => string
}) {
  const canCreate = hasPerm(boot.access, 'users.create')
  const canEdit = hasPerm(boot.access, 'users.edit')
  const canDelete = hasPerm(boot.access, 'users.delete')
  const { toast } = useToast()
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [persons, setPersons] = useState<Person[]>([])
  const [form, setForm] = useState({ username: '', password: '', role: 'EMPLOYEE', fullName: '', personnelId: '' })
  // v1.9.3 (§2): client-side smart sorting
  const { sorted, sortState, onHeaderClick } = useTableSort(boot.users, {
    username: (u) => u.username,
    fullName: (u) => u.fullName,
    role: (u) => u.role,
  }, 'username', 'asc')

  useEffect(() => { api<{ personnel: Person[] }>('/api/personnel').then((r) => setPersons(r.personnel)).catch(() => {}) }, [])

  const add = async () => {
    if (!form.username || !form.password) { toast({ title: 'نام کاربری و رمز الزامی است', variant: 'destructive' }); return }
    setSaving(true)
    try {
      await api('/api/users', { method: 'POST', body: JSON.stringify({ ...form, personnelId: form.personnelId || null }) })
      setOpen(false)
      setForm({ username: '', password: '', role: 'EMPLOYEE', fullName: '', personnelId: '' })
      reloadBoot()
      toast({ title: 'کاربر ساخته شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const toggleActive = async (u: { id: string; active: boolean }) => {
    try {
      await api('/api/users', { method: 'PUT', body: JSON.stringify({ id: u.id, active: !u.active }) })
      reloadBoot()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const remove = async (id: string) => {
    if (!confirm('حذف این کاربر؟')) return
    try {
      await api(`/api/users?id=${id}`, { method: 'DELETE' })
      reloadBoot()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3 flex flex-row items-center justify-between">
        <CardTitle className="text-base flex items-center gap-2"><Shield className="h-4 w-4 text-primary" /> کاربران و سطوح دسترسی</CardTitle>
        {canCreate && <Button size="sm" onClick={() => setOpen(true)} className="gap-1"><Plus className="h-4 w-4" /> کاربر جدید</Button>}
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="نام کاربری" sortKey="username" sortState={sortState} onHeaderClick={onHeaderClick} />
              <SortableHead label="نام" sortKey="fullName" sortState={sortState} onHeaderClick={onHeaderClick} />
              <SortableHead label="نقش" sortKey="role" sortState={sortState} onHeaderClick={onHeaderClick} />
              <TableHead>پرسنل متصل</TableHead>
              <TableHead>فعال</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {sorted.map((u) => (
              <TableRow key={u.id}>
                <TableCell dir="ltr" className="font-mono text-xs">{u.username}</TableCell>
                <TableCell className="text-sm">{u.fullName}</TableCell>
                <TableCell><Badge variant={u.role === 'SUPER_ADMIN' ? 'default' : 'secondary'} className="text-[11px]">{roleLabel(u.role)}</Badge></TableCell>
                <TableCell className="text-xs text-muted-foreground">{persons.find((p) => p.id === u.personnelId) ? full_name(persons.find((p) => p.id === u.personnelId)) : '—'}</TableCell>
                <TableCell><Switch checked={u.active} disabled={!canEdit} onCheckedChange={() => toggleActive(u)} /></TableCell>
                <TableCell>{canDelete && <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => remove(u.id)}><Trash2 className="h-3.5 w-3.5" /></Button>}</TableCell>
              </TableRow>
            ))}
            {sorted.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-8">کاربری ثبت نشده است</TableCell></TableRow>}
          </TableBody>
        </Table>
      </CardContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>کاربر جدید</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1.5"><Label>نام کاربری *</Label><Input dir="ltr" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} /></div>
              <div className="space-y-1.5"><Label>رمز عبور *</Label><Input dir="ltr" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></div>
            </div>
            <div className="space-y-1.5"><Label>نام کامل</Label><Input value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} /></div>
            <div className="space-y-1.5">
              <Label>نقش</Label>
              <Select value={form.role} onValueChange={(v) => setForm({ ...form, role: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {roleOptions.map((r) => <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>)}
                </SelectContent>
              </Select>
              <p className="text-[10px] text-muted-foreground">نقش‌ها از فهرست نقش‌های سامانه خوانده می‌شود؛ دادن نقش «مدیر ارشد» فقط برای مدیر ارشد ممکن است.</p>
            </div>
            <div className="space-y-1.5">
              <Label>پرسنل متصل (برای کارت من)</Label>
              <Select value={form.personnelId || 'none'} onValueChange={(v) => setForm({ ...form, personnelId: v === 'none' ? '' : v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">—</SelectItem>
                  {persons.map((p) => <SelectItem key={p.id} value={p.id}>{full_name(p)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>انصراف</Button>
            <Button onClick={add} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

/* -------- roles & permissions section (users.roles) -------- */
function RolesSection({ boot, roles, registry, loaded, reload }: {
  boot: Bootstrap
  roles: RoleRow[]
  registry: RolesRegistry | null
  loaded: boolean
  reload: () => void
}) {
  const { toast } = useToast()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<RoleRow | null>(null) // null = new role
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState({
    name: '', description: '',
    scopeType: 'SELF' as 'ALL' | 'SELF' | 'DEPARTMENTS' | 'MANAGED',
    scopeDepartmentIds: [] as string[],
    permissions: [] as string[],
    active: true,
  })

  const isSuper = editing?.slug === 'SUPER_ADMIN'

  const openNew = () => {
    setEditing(null)
    setForm({ name: '', description: '', scopeType: 'SELF', scopeDepartmentIds: [], permissions: [], active: true })
    setOpen(true)
  }

  const openEdit = (r: RoleRow) => {
    setEditing(r)
    setForm({
      name: r.name,
      description: r.description ?? '',
      scopeType: r.scopeType,
      scopeDepartmentIds: [...r.scopeDepartmentIds],
      permissions: [...r.permissions],
      active: r.active,
    })
    setOpen(true)
  }

  const togglePerm = (key: string) => {
    setForm((f) => ({ ...f, permissions: f.permissions.includes(key) ? f.permissions.filter((p) => p !== key) : [...f.permissions, key] }))
  }

  const togglePermAll = (keys: string[], on: boolean) => {
    setForm((f) => ({ ...f, permissions: on ? [...new Set([...f.permissions, ...keys])] : f.permissions.filter((p) => !keys.includes(p)) }))
  }

  const toggleDept = (id: string) => {
    setForm((f) => ({ ...f, scopeDepartmentIds: f.scopeDepartmentIds.includes(id) ? f.scopeDepartmentIds.filter((x) => x !== id) : [...f.scopeDepartmentIds, id] }))
  }

  const save = async () => {
    if (!form.name.trim()) { toast({ title: 'نام نقش الزامی است', variant: 'destructive' }); return }
    if (form.scopeType === 'DEPARTMENTS' && !form.scopeDepartmentIds.length) {
      toast({ title: 'برای دامنهٔ بخش‌ها باید دست‌کم یک بخش انتخاب شود', variant: 'destructive' }); return
    }
    setBusy(true)
    try {
      if (editing) {
        await api('/api/roles', {
          method: 'PUT',
          body: JSON.stringify({
            id: editing.id,
            name: form.name.trim(),
            description: form.description.trim() || null,
            permissions: form.permissions,
            scopeType: form.scopeType,
            scopeDepartmentIds: form.scopeType === 'DEPARTMENTS' ? form.scopeDepartmentIds : [],
            ...(editing.isSystem ? {} : { active: form.active }),
          }),
        })
        toast({ title: 'نقش ذخیره شد', description: 'تغییرات بلافاصله برای همهٔ کاربران این نقش اعمال می‌شود.' })
      } else {
        await api('/api/roles', {
          method: 'POST',
          body: JSON.stringify({
            name: form.name.trim(),
            description: form.description.trim() || undefined,
            permissions: form.permissions,
            scopeType: form.scopeType,
            scopeDepartmentIds: form.scopeType === 'DEPARTMENTS' ? form.scopeDepartmentIds : [],
          }),
        })
        toast({ title: 'نقش ساخته شد' })
      }
      setOpen(false)
      reload()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBusy(false) }
  }

  const remove = async (r: RoleRow) => {
    if (!confirm(`حذف نقش «${r.name}»؟`)) return
    try {
      await api(`/api/roles?id=${r.id}`, { method: 'DELETE' })
      toast({ title: 'نقش حذف شد' })
      reload()
    } catch (err) {
      // server refuses system/in-use roles with a Persian message — show it
      toast({ title: 'حذف نقش ناموفق بود', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3 flex flex-row items-center justify-between flex-wrap gap-2">
        <CardTitle className="text-base flex items-center gap-2"><Shield className="h-4 w-4 text-primary" /> نقش‌ها و مجوزها</CardTitle>
        <Button size="sm" onClick={openNew} className="gap-1"><Plus className="h-4 w-4" /> نقش جدید</Button>
      </CardHeader>
      <CardContent className="p-0">
        {!loaded && <div className="flex items-center gap-2 text-sm text-muted-foreground p-4"><Loader2 className="h-4 w-4 animate-spin" /> در حال خواندن نقش‌ها…</div>}
        {loaded && (
          <div className="max-h-96 overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  <TableHead>نقش</TableHead>
                  <TableHead>شناسه</TableHead>
                  <TableHead>دامنهٔ سازمانی</TableHead>
                  <TableHead>کاربران</TableHead>
                  <TableHead>وضعیت</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {roles.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-sm font-medium">{r.name}</span>
                        {r.isSystem && <Badge variant="secondary" className="text-[10px]">سیستمی</Badge>}
                        {!r.active && <Badge variant="outline" className="text-[10px] text-destructive border-destructive/40">غیرفعال</Badge>}
                      </div>
                      {r.description && <div className="text-[11px] text-muted-foreground mt-0.5 max-w-64 truncate" title={r.description ?? undefined}>{r.description}</div>}
                    </TableCell>
                    <TableCell dir="ltr" className="font-mono text-xs">{r.slug}</TableCell>
                    <TableCell className="text-xs">
                      {SCOPE_FA[r.scopeType] ?? r.scopeType}
                      {r.scopeType === 'DEPARTMENTS' ? ` (${faDigits(r.scopeDepartmentIds.length)} بخش)` : ''}
                    </TableCell>
                    <TableCell className="text-xs">{faDigits(r.userCount)} کاربر</TableCell>
                    <TableCell className="text-xs">
                      {r.slug === 'SUPER_ADMIN'
                        ? <Badge className="text-[10px]">دسترسی کامل</Badge>
                        : <span className="text-muted-foreground">{faDigits(r.permissions.length)} مجوز</span>}
                    </TableCell>
                    <TableCell className="w-20">
                      <Button variant="ghost" size="icon" className="h-7 w-7" title="ویرایش" onClick={() => openEdit(r)}><Pencil className="h-3.5 w-3.5" /></Button>
                      {!r.isSystem && (
                        <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" title="حذف" onClick={() => remove(r)}><Trash2 className="h-3.5 w-3.5" /></Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {roles.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-8">نقشی ثبت نشده است</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
        )}
        <p className="text-[11px] text-muted-foreground px-6 py-3 border-t">
          نقش‌های سیستمی حذف نمی‌شوند؛ نقش‌های سفارشی تا وقتی به کاربری داده شده باشند قابل حذف نیستند. دامنهٔ سازمانی مشخص می‌کند این نقش دادهٔ چه پرسنلی را می‌بیند.
        </p>
      </CardContent>

      {/* role editor dialog */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent dir="rtl" className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader><DialogTitle>{editing ? `ویرایش نقش «${editing.name}»` : 'نقش جدید'}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            {isSuper && (
              <Alert dir="rtl">
                <Shield className="h-4 w-4" />
                <AlertTitle>نقش مدیر ارشد</AlertTitle>
                <AlertDescription>دسترسی کامل (قابل ویرایش نیست)</AlertDescription>
              </Alert>
            )}
            {editing?.isSystem && !isSuper && (
              <Alert dir="rtl">
                <Info className="h-4 w-4" />
                <AlertTitle>نقش سیستمی</AlertTitle>
                <AlertDescription>ویرایش مجوزهای این نقش سیستمی بلافاصله بر همهٔ کاربران آن اعمال می‌شود.</AlertDescription>
              </Alert>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>نام نقش *</Label>
                <Input value={form.name} disabled={isSuper} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label>شناسه (اسلاگ)</Label>
                {editing
                  ? <div dir="ltr" className="font-mono text-xs bg-muted/50 rounded-md px-3 py-2">{editing.slug}</div>
                  : <p className="text-[11px] text-muted-foreground leading-5 pt-1.5">اگر خالی بماند به‌طور خودکار ساخته می‌شود.</p>}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>توضیح</Label>
              <Input value={form.description} disabled={isSuper} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="اختیاری" />
            </div>
            <div className="space-y-1.5">
              <Label>دامنهٔ سازمانی</Label>
              <Select value={form.scopeType} disabled={isSuper} onValueChange={(v) => setForm({ ...form, scopeType: v as typeof form.scopeType })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(SCOPE_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                </SelectContent>
              </Select>
              <p className="text-[10px] text-muted-foreground">دامنه مشخص می‌کند کاربران این نقش دادهٔ کدام پرسنل را می‌بینند (مستقل از مجوزها).</p>
            </div>
            {form.scopeType === 'DEPARTMENTS' && (
              <div className="space-y-1.5">
                <Label>بخش‌های دامنه *</Label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-1 rounded-lg border p-2 max-h-40 overflow-y-auto">
                  {boot.departments.map((d) => (
                    <div key={d.id} className="flex items-center gap-2 text-xs">
                      <Checkbox checked={form.scopeDepartmentIds.includes(d.id)} disabled={isSuper} onCheckedChange={() => toggleDept(d.id)} />
                      <span className="cursor-pointer" onClick={() => !isSuper && toggleDept(d.id)}>{d.name}</span>
                    </div>
                  ))}
                  {boot.departments.length === 0 && <div className="text-xs text-muted-foreground col-span-full">بخی تعریف نشده است — ابتدا از «پرسنل و سازمان» بخش بسازید.</div>}
                </div>
              </div>
            )}
            {editing && !editing.isSystem && (
              <div className="flex items-center justify-between text-sm rounded-lg border px-3 py-2">
                <span>فعال</span>
                <Switch checked={form.active} onCheckedChange={(v) => setForm({ ...form, active: v })} />
              </div>
            )}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <Label className="flex items-center gap-1.5"><ListChecks className="h-4 w-4 text-primary" /> مجوزها</Label>
                {!isSuper && registry && (
                  <span className="text-[11px] text-muted-foreground">{faDigits(form.permissions.length)} مجوز از {faDigits(Object.keys(registry.permissions).length)} مجوز انتخاب شده</span>
                )}
              </div>
              {registry
                ? <PermissionMatrix registry={registry} selected={form.permissions} onToggle={togglePerm} onToggleAll={togglePermAll} disabled={isSuper} />
                : <div className="text-xs text-muted-foreground">رجیستری مجوزها در دسترس نیست.</div>}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>انصراف</Button>
            {!isSuper && <Button onClick={save} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

/** The permission MATRIX: registry keys grouped by module (the part before the dot). */
function PermissionMatrix({ registry, selected, onToggle, onToggleAll, disabled }: {
  registry: RolesRegistry
  selected: string[]
  onToggle: (key: string) => void
  onToggleAll: (keys: string[], on: boolean) => void
  disabled?: boolean
}) {
  const groups: Array<{ module: string; label: string; perms: Array<{ key: string; label: string }> }> = []
  const byModule = new Map<string, { module: string; label: string; perms: Array<{ key: string; label: string }> }>()
  for (const [key, label] of Object.entries(registry.permissions)) {
    const mod = key.split('.')[0]
    let g = byModule.get(mod)
    if (!g) {
      g = { module: mod, label: registry.modules[mod] ?? mod, perms: [] }
      byModule.set(mod, g)
      groups.push(g)
    }
    g.perms.push({ key, label })
  }
  return (
    <div className="space-y-1.5">
      {groups.map((g) => {
        const selCount = g.perms.filter((p) => selected.includes(p.key)).length
        const allOn = selCount === g.perms.length
        return (
          <Collapsible key={g.module} defaultOpen={selCount > 0}>
            <div className="flex items-center gap-2 rounded-lg bg-muted/40 px-2 py-1.5 border">
              <Checkbox
                checked={allOn}
                disabled={disabled}
                aria-label={`انتخاب همهٔ مجوزهای ${g.label}`}
                onCheckedChange={() => onToggleAll(g.perms.map((p) => p.key), !allOn)}
              />
              <CollapsibleTrigger asChild>
                <button type="button" className="flex flex-1 items-center gap-1 text-right text-sm font-medium group min-w-0">
                  <span className="truncate">{g.label}</span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
                </button>
              </CollapsibleTrigger>
              <span className="text-[10px] text-muted-foreground shrink-0">{faDigits(selCount)} از {faDigits(g.perms.length)}</span>
            </div>
            <CollapsibleContent>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 pr-4 py-1.5">
                {g.perms.map((p) => (
                  <div key={p.key} className="flex items-center gap-2 text-xs">
                    <Checkbox checked={selected.includes(p.key)} disabled={disabled} onCheckedChange={() => onToggle(p.key)} aria-label={p.label} />
                    <span className="cursor-pointer flex-1 truncate" title={p.key} onClick={() => !disabled && onToggle(p.key)}>{p.label}</span>
                    <span dir="ltr" className="text-[9px] text-muted-foreground font-mono shrink-0">{p.key}</span>
                  </div>
                ))}
              </div>
            </CollapsibleContent>
          </Collapsible>
        )
      })}
    </div>
  )
}

/* -------- database management (Phase 1 — SUPER_ADMIN only) -------- */
interface DbStatusRes {
  status: {
    dbPath: string | null
    dbExists: boolean
    sizeBytes: number | null
    schemaOk: boolean
    hasBusinessData: boolean
    counts: {
      users: number; superAdmins: number; personnel: number; punches: number; rawPunches: number
      dailyAttendance: number; leaveRequests: number; overtimeRequests: number
      devices: number; shifts: number; auditLog: number
    } | null
    lastBackupAt: string | null
    lastBackupPath: string | null
    backupDir: string | null
    backups: Array<{ file: string; bytes: number; at: string }>
  }
}

const DELETED_FA = 'پرسنل و پرونده‌ها، ترددها و ترددهای خام، کارکرد روزانه، مرخصی‌ها و مأموریت‌ها، اضافه‌کاری‌ها، شیفت‌ها و تخصیص‌ها، تعطیلات، انواع مرخصی، ساختار سازمانی (دپارتمان/عنوان/نوع استخدام)'
const KEPT_FA = 'حساب‌های کاربری و رمزهای آن‌ها (ورود شما حفظ می‌شود)، دستگاه‌ها و تنظیمات اتصال و رمز شبکهٔ آن‌ها، تنظیمات نرم‌افزار (نام سازمان، کلید پیامک و…)، قوانین اعلان، سابقهٔ ممیزی'

function DbCountCard({ label, value }: { label: string; value?: number }) {
  return (
    <div className="rounded-lg bg-muted/40 p-3 min-w-24">
      <div className="text-lg font-bold">{value == null ? '—' : faDigits(value)}</div>
      <div className="text-[11px] text-muted-foreground">{label}</div>
    </div>
  )
}

function DatabaseTab() {
  const { toast } = useToast()
  const [st, setSt] = useState<DbStatusRes['status'] | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [busy, setBusy] = useState(false)
  // destructive-op dialog state: which op + which stage
  const [op, setOp] = useState<'reset' | 'seed' | null>(null)
  const [stage, setStage] = useState<'info' | 'confirm' | 'running' | 'done'>('info')
  const [phrase, setPhrase] = useState('')
  const [result, setResult] = useState<string>('')

  const load = async () => {
    try {
      setLoadErr('')
      const r = await api<DbStatusRes>('/api/db-admin')
      setSt(r.status)
    } catch (err) {
      setLoadErr(err instanceof Error ? err.message : 'خطا')
    }
  }

  useEffect(() => { load() }, [])

  const runBackup = async () => {
    setBusy(true)
    try {
      const r = await api<{ backup: { path: string; bytes: number } }>('/api/db-admin', { method: 'POST', body: JSON.stringify({ action: 'backup' }) })
      toast({ title: 'پشتیبان گرفته شد', description: `${faDigits(r.backup.bytes)} بایت — ${r.backup.path}` })
      load()
    } catch (err) {
      toast({ title: 'خطا در پشتیبان‌گیری', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBusy(false) }
  }

  const CONFIRM = op === 'reset' ? 'پاک‌سازی' : 'نصب نمونه'

  const startOp = (which: 'reset' | 'seed') => {
    setOp(which); setStage('info'); setPhrase(''); setResult('')
  }

  const execOp = async () => {
    setStage('running')
    try {
      const r = await api<{ backup?: { path: string; bytes: number } | null; wiped?: Record<string, number>; seeded?: { persons: number; punches: number; usersCreated: string[] } }>('/api/db-admin', {
        method: 'POST', body: JSON.stringify({ action: op, confirm: phrase }),
      })
      const lines: string[] = []
      if (r.backup) lines.push(`پشتیبان: ${r.backup.path} (${faDigits(r.backup.bytes)} بایت)`)
      if (r.wiped) lines.push(`حذف شد: ${faDigits(r.wiped.personnel ?? 0)} پرسنل، ${faDigits(r.wiped.punchRecord ?? 0)} تردد، ${faDigits(r.wiped.dailyAttendance ?? 0)} کارکرد روزانه`)
      if (r.seeded) lines.push(`ایجاد شد: ${faDigits(r.seeded.persons)} پرسنل و ${faDigits(r.seeded.punches)} تردد نمونه`)
      setResult(lines.join('\n'))
      setStage('done')
      load()
    } catch (err) {
      setStage('confirm')
      toast({ title: 'عملیات ناموفق بود', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  return (
    <div className="grid grid-cols-1 gap-4 max-w-4xl">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2"><Database className="h-4 w-4 text-primary" /> وضعیت دیتابیس</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {loadErr && <div className="text-sm text-destructive">{loadErr}</div>}
          {!st && !loadErr && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> در حال خواندن…</div>}
          {st && (
            <>
              <div className="text-xs text-muted-foreground">فایل: <span dir="ltr">{st.dbPath ?? '—'}</span></div>
              <div className="flex gap-2 flex-wrap">
                <DbCountCard label="پرسنل" value={st.counts?.personnel} />
                <DbCountCard label="ترددها" value={st.counts?.punches} />
                <DbCountCard label="تردد خام" value={st.counts?.rawPunches} />
                <DbCountCard label="کارکرد روزانه" value={st.counts?.dailyAttendance} />
                <DbCountCard label="کاربران" value={st.counts?.users} />
                <DbCountCard label="دستگاه‌ها" value={st.counts?.devices} />
              </div>
              <div className="text-[11px] text-muted-foreground">
                حجم فایل فقط اطلاعات است و معیار تشخیص خالی‌بودن دیتابیس نیست؛ تشخیص بر اساس تعداد رکوردهای واقعی انجام می‌شود.
              </div>
              <div className="border-t pt-3 space-y-2">
                <div className="text-sm">آخرین پشتیبان: {st.lastBackupAt ? faDigits(st.lastBackupAt.replace('T', ' ').slice(0, 16)) : '—'}</div>
                {st.backups.length > 0 && (
                  <div className="text-xs text-muted-foreground space-y-1">
                    {st.backups.slice(0, 5).map((b) => <div key={b.file} dir="ltr" className="truncate">{b.file} — {faDigits(b.bytes)} bytes</div>)}
                  </div>
                )}
                <div className="text-[11px] text-muted-foreground">بازیابی دستی: برنامه را STOP کنید، فایل پشتیبان را جای db/custom.db قرار دهید و START کنید.</div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><DatabaseBackup className="h-4 w-4 text-primary" /> پشتیبان‌گیری</CardTitle></CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground mb-2">یک Snapshot سازگار و قابل‌بازیابی از کل دیتابیس در پوشهٔ db/backups ایجاد می‌کند.</p>
          <div className="flex gap-2">
            <Button variant="outline" onClick={runBackup} disabled={busy} className="gap-1.5">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <HardDriveDownload className="h-4 w-4" />} تهیه پشتیبان
            </Button>
            <Button variant="ghost" size="sm" onClick={load} disabled={busy}>به‌روزرسانی وضعیت</Button>
          </div>
        </CardContent>
      </Card>

      <Card className="border-destructive/40">
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2 text-destructive"><AlertTriangle className="h-4 w-4" /> عملیات مخرب (فقط مدیر ارشد)</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="space-y-2">
            <p className="text-sm">پاک‌سازی کامل اطلاعات و ایجاد دیتابیس خالی (اسکیما باقی می‌ماند).</p>
            <Button variant="destructive" onClick={() => startOp('reset')} className="gap-1"><Trash2 className="h-4 w-4" /> پاک‌سازی دیتابیس</Button>
          </div>
          <div className="space-y-2">
            <p className="text-sm">نصب اطلاعات نمونه (Demo) برای آزمایش نرم‌افزار.</p>
            <Button variant="outline" onClick={() => startOp('seed')} className="gap-1"><Database className="h-4 w-4" /> نصب اطلاعات نمونه</Button>
          </div>
        </CardContent>
      </Card>

      <Dialog open={!!op} onOpenChange={(o) => { if (!o && stage !== 'running') { setOp(null) } }}>
        <DialogContent dir="rtl" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{op === 'reset' ? 'پاک‌سازی کامل دیتابیس' : 'نصب اطلاعات نمونه'}</DialogTitle>
          </DialogHeader>

          {stage === 'info' && (
            <div className="space-y-3">
              <div className="rounded-md bg-destructive/10 border border-destructive/30 p-3 text-sm space-y-1">
                <div className="font-bold text-destructive">حذف می‌شود:</div>
                <div>{DELETED_FA}</div>
              </div>
              <div className="rounded-md bg-muted/60 border p-3 text-sm space-y-1">
                <div className="font-bold">حفظ می‌شود:</div>
                <div>{KEPT_FA}</div>
              </div>
              <p className="text-xs text-muted-foreground">قبل از اجرا، به‌طور خودکار یک پشتیبان قابل‌بازیابی تهیه می‌شود و مسیر آن نمایش داده خواهد شد. عملیات در AuditLog ثبت می‌شود.</p>
              {op === 'seed' && <p className="text-xs text-muted-foreground">حساب‌های نمونه فقط برای نام‌های کاربری آزاد ساخته می‌شوند؛ رمز حساب‌های موجود تغییر نمی‌کند.</p>}
              <DialogFooter>
                <Button variant="outline" onClick={() => setOp(null)}>انصراف</Button>
                <Button variant={op === 'reset' ? 'destructive' : 'default'} onClick={() => setStage('confirm')}>متوجه‌ام، ادامه</Button>
              </DialogFooter>
            </div>
          )}

          {stage === 'confirm' && (
            <div className="space-y-3">
              <div className="text-sm font-bold">تأیید نهایی</div>
              <div className="text-xs text-muted-foreground">برای تأیید، عبارت زیر را دقیقاً وارد کنید:</div>
              <div className="text-center text-lg font-bold select-none rounded bg-muted/60 border py-2" dir="rtl">{CONFIRM}</div>
              <Input value={phrase} onChange={(e) => setPhrase(e.target.value)} placeholder="عبارت تأیید" autoFocus />
              <div className="text-xs text-destructive">این عملیات قابل بازگشت با پشتیبان است اما داده‌های فعلی بالفعل حذف/جایگزین می‌شوند.</div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setOp(null)}>انصراف</Button>
                <Button variant={op === 'reset' ? 'destructive' : 'default'} disabled={phrase.trim() !== CONFIRM || busy} onClick={execOp} className="gap-1.5">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} اجرای نهایی
                </Button>
              </DialogFooter>
            </div>
          )}

          {stage === 'running' && (
            <div className="flex items-center gap-3 py-6 justify-center text-sm"><Loader2 className="h-5 w-5 animate-spin" /> در حال اجرای عملیات… (چند لحظه)</div>
          )}

          {stage === 'done' && (
            <div className="space-y-3">
              <div className="text-sm font-bold text-green-600">عملیات انجام شد.</div>
              {result && <div className="text-xs text-muted-foreground whitespace-pre-line">{result}</div>}
              {op === 'reset' && <div className="text-xs text-muted-foreground">برای ادامه، دوباره وارد شوید (نشست‌ها پاک شده‌اند) — حساب و رمز فعلی شما همان است.</div>}
              <DialogFooter><Button onClick={() => setOp(null)}>بستن</Button></DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

/* -------- audit -------- */
function AuditTab() {
  const [logs, setLogs] = useState<Array<{ id: string; action: string; entity?: string | null; entityId?: string | null; details?: string | null; createdAt: string }>>([])
  const [loadErr, setLoadErr] = useState('')

  useEffect(() => {
    api<{ logs: typeof logs }>('/api/users').then((r) => setLogs(r.logs)).catch((e) => setLoadErr(e instanceof Error ? e.message : 'خطا در بارگذاری'))
  }, [])

  // v1.9.3 (§2): client-side smart sorting (newest first by default)
  const { sorted, sortState, onHeaderClick } = useTableSort(logs, {
    createdAt: (l) => new Date(l.createdAt).getTime(),
    action: (l) => l.action,
  }, 'createdAt', 'desc')

  const ACTION_FA: Record<string, string> = { PUNCH_CREATE: 'ثبت تردد', PUNCH_EDIT: 'ویرایش تردد', PUNCH_DELETE: 'حذف تردد' }

  return (
    <Card className="max-w-3xl">
      <CardHeader className="pb-3"><CardTitle className="text-base">گزارش فعالیت مدیران</CardTitle></CardHeader>
      <CardContent className="p-0">
        {loadErr && <div className="text-sm text-destructive p-4">{loadErr}</div>}
        <div className="max-h-[60vh] overflow-auto">
          <Table>
            <TableHeader className="sticky top-0 bg-background z-10"><TableRow>
              <SortableHead label="زمان" sortKey="createdAt" sortState={sortState} onHeaderClick={onHeaderClick} />
              <SortableHead label="عملیات" sortKey="action" sortState={sortState} onHeaderClick={onHeaderClick} />
              <TableHead>جزئیات</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {sorted.map((l) => (
                <TableRow key={l.id}>
                  <TableCell className="text-xs" dir="ltr">{faDigits(l.createdAt.replace('T', ' ').slice(0, 16))}</TableCell>
                  <TableCell className="text-sm">{ACTION_FA[l.action] ?? l.action}</TableCell>
                  <TableCell className="text-xs text-muted-foreground truncate max-w-60">{l.details ?? '—'}</TableCell>
                </TableRow>
              ))}
              {sorted.length === 0 && !loadErr && <TableRow><TableCell colSpan={3} className="text-center text-muted-foreground py-8">رکوردی نیست</TableCell></TableRow>}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}

/* -------- calendar management (v1.9.0 — Persian calendar phase) -------- */
interface CalStatusRes {
  provider: { id: string; label: string; homepage: string; configured: boolean }
  autoRefresh: boolean
  running: boolean
  years: Array<{
    jYear: number
    holidayCount: number
    occasionCount: number
    holidaysSync?: { status: string; finishedAt: string | null; changed: boolean | null; added: number; updated: number; removed: number; skippedManual: number; error: string | null }
    occasionsSync?: { status: string; finishedAt: string | null; changed: boolean | null; error: string | null }
  }>
}

interface CalYearData {
  holidays: Array<{ id: string; date: string; title: string; type: string; origin: string; category: string | null; source: string | null; estimate: boolean; createdBy: string | null; editedAt: string | null }>
  occasions: Array<{ id: string; title: string; category: string; origin: string }>
}

const SYNC_STATUS_FA: Record<string, string> = {
  SUCCESS: 'موفق',
  PARTIAL: 'ناقص',
  FAILED: 'ناموفق',
  UNAVAILABLE: 'بدون منبع',
  RUNNING: 'در حال اجرا',
}

function fmtSyncTime(iso: string | null): string {
  return iso ? faDigits(iso.replace('T', ' ').slice(0, 16)) : '—'
}

function CalendarTab() {
  const { toast } = useToast()
  const [st, setSt] = useState<CalStatusRes | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [year, setYear] = useState<number>(0)
  const [data, setData] = useState<CalYearData>({ holidays: [], occasions: [] })
  const [loadingYear, setLoadingYear] = useState(false)
  // company-holiday dialog
  const [chOpen, setChOpen] = useState(false)
  const [chEdit, setChEdit] = useState<string | null>(null)
  const [chDate, setChDate] = useState('')
  const [chTitle, setChTitle] = useState('')
  const [chBusy, setChBusy] = useState(false)
  // manual occasion dialog
  const [ocOpen, setOcOpen] = useState(false)
  const [ocDate, setOcDate] = useState('')
  const [ocTitle, setOcTitle] = useState('')
  const [ocCat, setOcCat] = useState('CULTURAL')
  const [ocBusy, setOcBusy] = useState(false)

  const loadStatus = async () => {
    try {
      setLoadErr('')
      const r = await api<CalStatusRes>('/api/calendar/status')
      setSt(r)
      setYear((y) => y || r.years[r.years.length - 1]?.jYear || 0)
    } catch (err) {
      setLoadErr(err instanceof Error ? err.message : 'خطا')
    }
  }

  const loadYear = async (jy: number) => {
    if (!jy) return
    setLoadingYear(true)
    try {
      // Jalali year boundaries via the central picker helpers (client-side,
      // same jalaali-js math as the server).
      const { toGregorian, jalaaliMonthLength } = await import('jalaali-js')
      const s = toGregorian(jy, 1, 1)
      const e = toGregorian(jy, 12, jalaaliMonthLength(jy, 12))
      const from = new Date(Date.UTC(s.gy, s.gm - 1, s.gd)).toISOString().slice(0, 10)
      const to = new Date(Date.UTC(e.gy, e.gm - 1, e.gd)).toISOString().slice(0, 10)
      interface CalDayRes { date: string; holiday?: { id: string; title: string; type: 'OFFICIAL' | 'COMPANY'; category: string | null; origin: string; source: string | null; estimate: boolean }; occasions: Array<{ id: string; title: string; category: string; origin: string }> }
      const r = await api<{ days: CalDayRes[] }>(`/api/calendar?from=${from}&to=${to}`)
      const holidays: CalYearData['holidays'] = []
      const occasions: CalYearData['occasions'] = []
      for (const d of r.days) {
        if (d.holiday) holidays.push({ ...d.holiday, date: d.date, type: d.holiday.type, createdBy: null, editedAt: null })
        for (const o of d.occasions) occasions.push(o)
      }
      setData({ holidays, occasions })
    } catch (err) {
      toast({ title: 'خطا در خواندن تقویم', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoadingYear(false) }
  }

  useEffect(() => { loadStatus() }, [])
  useEffect(() => { if (year) loadYear(year) }, [year])

  const runSync = async () => {
    setSyncing(true)
    try {
      const r = await api<{ ok: boolean; results: Array<{ jYear: number; holidays: { status: string; added: number; updated: number; removed: number; skippedManual: number; changed: boolean; error?: string }; occasions: { status: string; failedMonths: number; failedMonthNumbers?: number[]; error?: string } }> }>('/api/calendar/sync', { method: 'POST', body: JSON.stringify({}) })
      const parts = r.results.map((res) => {
        const h = res.holidays.status === 'SUCCESS'
          ? `سال ${res.jYear}: تعطیلات ${SYNC_STATUS_FA[res.holidays.status]} (${faDigits(res.holidays.added)} جدید، ${faDigits(res.holidays.updated)} تغییر)${res.holidays.skippedManual ? `، ${faDigits(res.holidays.skippedManual)} ردیف دستی محافظت‌شده` : ''}`
          : `سال ${res.jYear}: تعطیلات ناموفق — ${res.holidays.error ?? ''}`
        const failedList = (res.occasions.failedMonthNumbers ?? []).map(faDigits).join('، ')
        const o = res.occasions.status === 'SUCCESS'
          ? ` مناسبت‌ها ${SYNC_STATUS_FA[res.occasions.status]}`
          : res.occasions.status === 'PARTIAL'
            ? ` مناسبت‌ها ناقص (${faDigits(res.occasions.failedMonths)} ماه ناموفق${failedList ? `: ${failedList}` : ''} — دادهٔ آن ماه‌ها دست‌نخورده ماند)`
            : res.occasions.status === 'UNAVAILABLE' ? '' : ` مناسبت‌ها ناموفق`
        return h + o
      })
      toast({ title: r.ok ? 'تقویم به‌روزرسانی شد' : 'به‌روزرسانی ناقص انجام شد', description: parts.join('؛ ') })
      await loadStatus()
      if (year) await loadYear(year)
    } catch (err) {
      toast({ title: 'خطا در به‌روزرسانی تقویم', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSyncing(false) }
  }

  const toggleAuto = async (v: boolean) => {
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ settings: { calendar_auto_refresh: v ? 'true' : 'false' } }) })
      setSt((s) => (s ? { ...s, autoRefresh: v } : s))
      toast({ title: v ? 'به‌روزرسانی دوره‌ای روشن شد' : 'به‌روزرسانی دوره‌ای خاموش شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const saveCompanyHoliday = async () => {
    if (!chDate || !chTitle.trim()) { toast({ title: 'تاریخ و عنوان الزامی است', variant: 'destructive' }); return }
    setChBusy(true)
    try {
      await api('/api/holidays', {
        method: 'POST',
        body: JSON.stringify({ date: chDate, title: chTitle.trim(), type: 'COMPANY' }),
      })
      setChOpen(false); setChDate(''); setChTitle(''); setChEdit(null)
      toast({ title: 'تعطیلی اختصاصی شرکت ذخیره شد' })
      if (year) await loadYear(year)
      await loadStatus()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setChBusy(false) }
  }

  const saveOccasion = async () => {
    if (!ocDate || !ocTitle.trim()) { toast({ title: 'تاریخ و عنوان الزامی است', variant: 'destructive' }); return }
    setOcBusy(true)
    try {
      await api('/api/calendar/occasion', { method: 'POST', body: JSON.stringify({ date: ocDate, title: ocTitle.trim(), category: ocCat }) })
      setOcOpen(false); setOcDate(''); setOcTitle('')
      toast({ title: 'مناسبت ثبت شد' })
      if (year) await loadYear(year)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setOcBusy(false) }
  }

  const removeHoliday = async (id: string, what: string) => {
    if (!confirm(`حذف ${what}؟ (در گزارش فعالیت ثبت می‌شود)`)) return
    try {
      await api(`/api/holidays?id=${id}`, { method: 'DELETE' })
      if (year) await loadYear(year)
      await loadStatus()
      toast({ title: 'حذف شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const removeOccasion = async (id: string) => {
    if (!confirm('حذف این مناسبت؟ (در گزارش فعالیت ثبت می‌شود)')) return
    try {
      await api(`/api/calendar/occasion?id=${id}`, { method: 'DELETE' })
      if (year) await loadYear(year)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const companyHolidays = data.holidays.filter((h) => h.type === 'COMPANY')
  const officialHolidays = data.holidays.filter((h) => h.type !== 'COMPANY')

  return (
    <div className="grid grid-cols-1 gap-4 max-w-4xl">
      {/* ---- source & refresh status ---- */}
      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><Globe className="h-4 w-4 text-primary" /> منبع تقویم و به‌روزرسانی</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {loadErr && <div className="text-sm text-destructive">{loadErr}</div>}
          {!st && !loadErr && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> در حال خواندن…</div>}
          {st && (
            <>
              <div className="text-sm">منبع فعال: <span className="font-medium">{st.provider.label}</span>{st.provider.homepage && <a className="text-xs text-primary underline mr-2" href={st.provider.homepage} target="_blank" rel="noreferrer">صفحهٔ منبع</a>}</div>
              <div className="text-[11px] text-muted-foreground leading-5">
                اطلاعات تقویم (تعطیلات رسمی و مناسبت‌ها) سمت سرور دریافت و در دیتابیس محلی ذخیره می‌شود؛ نمایش و محاسبات بدون اینترنت هم کار می‌کنند.
                به‌روزرسانی، اطلاعات دستی و تعطیلی‌های اختصاصی شرکت را هرگز بازنویسی نمی‌کند.
                به منبع دادهٔ Persian-Calendar.com به‌عنوان مرجع اطلاع‌رسانی اعتبار داده می‌شود؛ برای کارهای رسمی، اطلاعیه‌های رسمی را نیز بررسی کنید.
              </div>
              <div className="flex items-center gap-3 flex-wrap border-t pt-3">
                <div className="flex items-center gap-2 text-sm">
                  <Switch checked={st.autoRefresh} onCheckedChange={toggleAuto} />
                  <span>به‌روزرسانی دوره‌ای (هر هفته، سال جاری و بعد)</span>
                </div>
                <Button variant="outline" size="sm" onClick={runSync} disabled={syncing} className="gap-1.5">
                  {syncing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} دریافت دستی / به‌روزرسانی
                </Button>
              </div>

              {st.years.length === 0 && <div className="text-xs text-muted-foreground border-t pt-3">هنوز داده‌ای دریافت نشده — با «دریافت دستی» سال جاری و سال بعد را دریافت کنید.</div>}
              {st.years.length > 0 && (
                <div className="border-t pt-3 space-y-2">
                  <div className="text-sm font-medium">سال‌های موجود</div>
                  <Table>
                    <TableHeader><TableRow><TableHead>سال</TableHead><TableHead>تعطیلات</TableHead><TableHead>مناسبت‌ها</TableHead><TableHead>آخرین به‌روزرسانی</TableHead><TableHead>وضعیت</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {st.years.map((y) => (
                        <TableRow key={y.jYear}>
                          <TableCell className="font-medium text-sm">{faDigits(y.jYear)}</TableCell>
                          <TableCell className="text-xs">{faDigits(y.holidayCount)} روز</TableCell>
                          <TableCell className="text-xs">{faDigits(y.occasionCount)}</TableCell>
                          <TableCell className="text-xs" dir="ltr">{fmtSyncTime(y.holidaysSync?.finishedAt ?? null)}</TableCell>
                          <TableCell>
                            <span className={`px-2 py-0.5 rounded-full text-[11px] ${y.holidaysSync?.status === 'SUCCESS' ? 'bg-emerald-100 text-emerald-800' : y.holidaysSync?.status === 'PARTIAL' ? 'bg-amber-100 text-amber-800' : 'bg-red-100 text-red-800'}`}>
                              {SYNC_STATUS_FA[y.holidaysSync?.status ?? ''] ?? '—'}
                            </span>
                            {y.holidaysSync?.changed && <span className="text-[10px] text-amber-600 block mt-0.5">دادهٔ منبع تغییر کرده</span>}
                            {y.holidaysSync?.skippedManual ? <span className="text-[10px] text-muted-foreground block mt-0.5">{faDigits(y.holidaysSync.skippedManual)} ردیف دستی محافظت شده</span> : null}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  {st.years.some((y) => y.holidaysSync?.error) && (
                    <div className="text-[11px] text-muted-foreground leading-5">
                      {st.years.filter((y) => y.holidaysSync?.error).map((y) => <div key={y.jYear}>سال {faDigits(y.jYear)}: {y.holidaysSync?.error}</div>)}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {/* ---- company holidays ---- */}
      <Card>
        <CardHeader className="pb-3 flex flex-row items-center justify-between">
          <CardTitle className="text-base flex items-center gap-2"><Calendar className="h-4 w-4 text-primary" /> تعطیلات اختصاصی شرکت</CardTitle>
          <Button size="sm" onClick={() => { setChOpen(true); setChEdit(null); setChDate(''); setChTitle('') }} className="gap-1"><Plus className="h-4 w-4" /> تعطیلی جدید</Button>
        </CardHeader>
        <CardContent className="p-0">
          <div className="text-[11px] text-muted-foreground px-6 pt-1">
            روزهایی که فقط برای سازمان شما تعطیل می‌شوند (تعطیلی داخلی، مناسبتی، اضطراری). تعطیلی رسمی و شرکتی روی یک تاریخ معنا ندارد — روزِ تعطیل رسمی از قبل تعطیل است.
          </div>
          <Table>
            <TableHeader><TableRow><TableHead>تاریخ</TableHead><TableHead>عنوان</TableHead><TableHead>منشأ</TableHead><TableHead /></TableRow></TableHeader>
            <TableBody>
              {companyHolidays.map((h) => (
                <TableRow key={h.id}>
                  <TableCell className="text-xs" dir="ltr">{jFormatFa(h.date)}</TableCell>
                  <TableCell className="text-sm">{h.title}</TableCell>
                  <TableCell><Badge variant="secondary" className="text-[11px]">{h.origin === 'MANUAL' ? 'دستی' : 'منبع'}</Badge></TableCell>
                  <TableCell className="w-10"><Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => removeHoliday(h.id, 'این تعطیلی شرکتی')}><Trash2 className="h-3.5 w-3.5" /></Button></TableCell>
                </TableRow>
              ))}
              {companyHolidays.length === 0 && <TableRow><TableCell colSpan={4} className="text-center text-muted-foreground py-6">تعطیلی اختصاصی ثبت نشده</TableCell></TableRow>}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* ---- year browser ---- */}
      <Card>
        <CardHeader className="pb-3 flex flex-row items-center justify-between">
          <CardTitle className="text-base flex items-center gap-2"><Info className="h-4 w-4 text-primary" /> تعطیلات رسمی و مناسبت‌های سال</CardTitle>
          <div className="flex items-center gap-2">
            <Select value={String(year)} onValueChange={(v) => setYear(Number(v))}>
              <SelectTrigger className="w-28 h-8"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(st?.years.map((y) => y.jYear).length ? st!.years.map((y) => y.jYear) : [1404, 1405, 1406]).map((y) => <SelectItem key={y} value={String(y)}>{faDigits(y)}</SelectItem>)}
              </SelectContent>
            </Select>
            <Button variant="ghost" size="sm" onClick={() => year && loadYear(year)} disabled={loadingYear}>{loadingYear ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}</Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <div className="text-sm font-medium mb-2">تعطیلات رسمی ({faDigits(officialHolidays.length)} روز)</div>
            <div className="space-y-1">
              {officialHolidays.map((h) => (
                <div key={h.id} className="flex items-center gap-2 text-xs p-2 rounded-lg bg-purple-50 dark:bg-purple-950/40 flex-wrap">
                  <span dir="ltr" className="text-[11px] text-muted-foreground min-w-24">{jFormatFa(h.date)}</span>
                  <span className="font-medium flex-1">{h.title}</span>
                  {h.estimate && <Badge variant="outline" className="text-[10px]">تاریخ قمری تخمینی</Badge>}
                  <Badge variant="secondary" className="text-[10px]">{h.origin === 'MANUAL' ? 'اصلاح دستی' : 'منبع'}</Badge>
                  <Button variant="ghost" size="icon" className="h-6 w-6 text-destructive" title="حذف (اصلاح دستی: این روز دیگر تعطیل رسمی محسوب نمی‌شود)" onClick={() => removeHoliday(h.id, 'این تعطیل رسمی')}><Trash2 className="h-3 w-3" /></Button>
                </div>
              ))}
              {officialHolidays.length === 0 && <div className="text-xs text-muted-foreground">داده‌ای برای این سال نیست — «دریافت دستی» را بزنید یا سال دیگری انتخاب کنید.</div>}
            </div>
          </div>
          <div>
            <div className="flex items-center justify-between mb-2">
              <div className="text-sm font-medium">مناسبت‌های غیرتعطیلی ({faDigits(data.occasions.length)})</div>
              <Button variant="outline" size="sm" onClick={() => { setOcOpen(true); setOcDate(''); setOcTitle('') }} className="gap-1 h-7"><Plus className="h-3.5 w-3.5" /> مناسبت دستی</Button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-1">
              {data.occasions.map((o) => (
                <div key={o.id} className="flex items-center gap-2 text-xs p-1.5 rounded-lg bg-muted/40">
                  <Badge variant="outline" className="text-[10px] shrink-0">{categoryFa(o.category)}</Badge>
                  <span className="flex-1 truncate" title={o.title}>{o.title}</span>
                  <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0 text-destructive" onClick={() => removeOccasion(o.id)}><Trash2 className="h-3 w-3" /></Button>
                </div>
              ))}
              {data.occasions.length === 0 && <div className="text-xs text-muted-foreground">مناسبتی برای این سال ثبت نشده است.</div>}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ---- company holiday dialog ---- */}
      <Dialog open={chOpen} onOpenChange={setChOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>تعطیلی اختصاصی شرکت</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5"><Label>تاریخ *</Label><JalaliDatePicker value={chDate} onChange={setChDate} /></div>
            <div className="space-y-1.5"><Label>عنوان *</Label><Input value={chTitle} onChange={(e) => setChTitle(e.target.value)} placeholder="مثلاً: تعطیلی سالگرد شرکت" /></div>
            <p className="text-[11px] text-muted-foreground">در AuditLog ثبت می‌شود و در به‌روزرسانی‌های تقویم همیشه محافظت می‌شود.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setChOpen(false)}>انصراف</Button>
            <Button onClick={saveCompanyHoliday} disabled={chBusy}>{chBusy && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---- manual occasion dialog ---- */}
      <Dialog open={ocOpen} onOpenChange={setOcOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>ثبت مناسبت (بدون تأثیر بر محاسبات)</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5"><Label>تاریخ *</Label><JalaliDatePicker value={ocDate} onChange={setOcDate} /></div>
            <div className="space-y-1.5"><Label>عنوان *</Label><Input value={ocTitle} onChange={(e) => setOcTitle(e.target.value)} placeholder="مثلاً: روز مهندسی" /></div>
            <div className="space-y-1.5">
              <Label>نوع</Label>
              <Select value={ocCat} onValueChange={setOcCat}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="NATIONAL">ملی</SelectItem>
                  <SelectItem value="RELIGIOUS">مذهبی</SelectItem>
                  <SelectItem value="CULTURAL">فرهنگی</SelectItem>
                  <SelectItem value="INTERNATIONAL">بین‌المللی</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <p className="text-[11px] text-muted-foreground">مناسبت‌ها صرفاً اطلاع‌رسانی هستند و هیچ تغییری در محاسبات حضور و غیاب ایجاد نمی‌کنند.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOcOpen(false)}>انصراف</Button>
            <Button onClick={saveOccasion} disabled={ocBusy}>{ocBusy && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/* -------- SMS settings (v1.9.3 §9 / v1.10.0 §6 — تنظیمات پیامک، پارس گرین) -------- */
interface SmsSettingsMap {
  sms_provider?: string; sms_enabled?: string; sms_sender?: string; sms_api_key?: string
  sms_template_in?: string; sms_template_out?: string; sms_max_attempts?: string
  /** '1' = the stored key is encrypted but cannot be decrypted (key file lost). */
  sms_key_unreadable?: string
}

interface SmsOutboxRow {
  id: string; phone: string; body: string; direction: string; status: string
  attempts: number; maxAttempts: number; nextAttemptAt?: string | null
  providerMessageId?: string | null; error?: string | null; createdAt: string; sentAt?: string | null
}

const SMS_STATUS_FA: Record<string, string> = { PENDING: 'در صف', SENT: 'ارسال‌شده', FAILED: 'ناموفق', SKIPPED: 'ردشده' }
const SMS_STATUS_COLOR: Record<string, string> = {
  PENDING: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  SENT: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  FAILED: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  SKIPPED: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
}

function SmsTab({ boot }: { boot: Bootstrap }) {
  const access = boot.access
  const canEditSettings = hasPerm(access, 'sms.edit_settings')
  const canManageRecipients = hasPerm(access, 'sms.manage_recipients')
  const canTest = hasPerm(access, 'sms.test')
  const { toast } = useToast()
  // connection + templates (the API key is a server-side secret: the input
  // starts EMPTY with a masked placeholder and is sent ONLY when re-typed)
  const [sms, setSms] = useState({ sms_enabled: false, sms_sender: '', sms_template_in: '', sms_template_out: '', sms_max_attempts: '3' })
  const [apiKey, setApiKey] = useState('')
  const [hasKey, setHasKey] = useState(false)
  const [keyUnreadable, setKeyUnreadable] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testPhone, setTestPhone] = useState('')
  const [testing, setTesting] = useState(false)
  // v1.10.0 (§6): recipients = SYSTEM USERS (replaces the personnel subscriptions)
  const [recipients, setRecipients] = useState<SmsRecipientRow[]>([])
  const [rOpen, setROpen] = useState(false)
  const [rEditing, setREditing] = useState<SmsRecipientRow | null>(null)
  const [rBusy, setRBusy] = useState(false)
  const [phoneDraft, setPhoneDraft] = useState('')
  const [personQuery, setPersonQuery] = useState('')
  const [persons, setPersons] = useState<Person[] | null>(null)
  const [personsErr, setPersonsErr] = useState('')
  const [rForm, setRForm] = useState<{
    userId: string; phones: string[]; onIn: boolean; onOut: boolean
    watchMode: 'SELF' | 'ALL' | 'DEPARTMENTS' | 'PERSONS'; watchIds: string[]; note: string
  }>({ userId: '', phones: [], onIn: true, onOut: true, watchMode: 'SELF', watchIds: [], note: '' })
  // outbox history
  const [outbox, setOutbox] = useState<SmsOutboxRow[]>([])
  const [outboxStatus, setOutboxStatus] = useState('all')
  const [outboxPage, setOutboxPage] = useState(1)
  const [outboxTotal, setOutboxTotal] = useState(0)
  const [statusCounts, setStatusCounts] = useState<Record<string, number>>({})
  const [outboxBusy, setOutboxBusy] = useState(false)
  const pageSize = 20

  const loadSettings = async () => {
    try {
      const r = await api<{ settings: SmsSettingsMap }>('/api/sms/settings')
      setSms({
        sms_enabled: r.settings.sms_enabled === 'true',
        sms_sender: r.settings.sms_sender ?? '',
        sms_template_in: r.settings.sms_template_in ?? '',
        sms_template_out: r.settings.sms_template_out ?? '',
        sms_max_attempts: r.settings.sms_max_attempts || '3',
      })
      setHasKey(!!r.settings.sms_api_key)
      setKeyUnreadable(r.settings.sms_key_unreadable === '1')
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoaded(true) }
  }

  const loadRecipients = async () => {
    try {
      const r = await api<{ recipients: SmsRecipientRow[] }>('/api/sms/recipients')
      setRecipients(r.recipients)
    } catch { /* ignore */ }
  }

  const loadOutbox = async () => {
    setOutboxBusy(true)
    try {
      const r = await api<{ items: SmsOutboxRow[]; total: number; statusCounts: Record<string, number> }>(
        `/api/sms/outbox?status=${outboxStatus === 'all' ? '' : outboxStatus}&page=${outboxPage}&pageSize=${pageSize}`,
      )
      setOutbox(r.items)
      setOutboxTotal(r.total)
      setStatusCounts(r.statusCounts)
    } catch { /* ignore */ } finally { setOutboxBusy(false) }
  }

  useEffect(() => { loadSettings() }, [])
  useEffect(() => { if (canManageRecipients) loadRecipients() }, [canManageRecipients])
  useEffect(() => { loadOutbox() }, [outboxStatus, outboxPage])

  const saveSettings = async () => {
    setSaving(true)
    try {
      const settings: Record<string, string> = {
        sms_enabled: sms.sms_enabled ? 'true' : 'false',
        sms_sender: sms.sms_sender,
        sms_template_in: sms.sms_template_in,
        sms_template_out: sms.sms_template_out,
        sms_max_attempts: String(sms.sms_max_attempts || '3'),
      }
      // the stored key is NEVER overwritten with the mask — only a newly
      // typed value is sent
      if (apiKey.trim() && apiKey !== '•••') settings.sms_api_key = apiKey.trim()
      await api('/api/sms/settings', { method: 'PUT', body: JSON.stringify({ settings }) })
      setApiKey('')
      await loadSettings()
      toast({ title: 'تنظیمات پیامک ذخیره شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const sendTest = async () => {
    if (!testPhone.trim()) { toast({ title: 'شماره موبایل را وارد کنید', variant: 'destructive' }); return }
    setTesting(true)
    try {
      const r = await api<{ ok: boolean; message: string | null; error: string | null }>('/api/sms/settings', {
        method: 'POST', body: JSON.stringify({ action: 'test', phone: testPhone.trim() }),
      })
      if (r.ok) toast({ title: 'پیامک آزمایشی ارسال شد', description: r.message ?? undefined })
      else toast({ title: 'ارسال ناموفق بود', description: r.error ?? '', variant: 'destructive' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setTesting(false) }
  }

  /* ---- recipients CRUD ---- */

  const openRecipientNew = () => {
    setREditing(null)
    setRForm({ userId: '', phones: [], onIn: true, onOut: true, watchMode: 'SELF', watchIds: [], note: '' })
    setPhoneDraft('')
    setROpen(true)
  }

  const openRecipientEdit = (r: SmsRecipientRow) => {
    setREditing(r)
    setRForm({ userId: r.userId ?? '', phones: [...r.phones], onIn: r.onIn, onOut: r.onOut, watchMode: r.watchMode, watchIds: [...r.watchIds], note: r.note ?? '' })
    setPhoneDraft('')
    setROpen(true)
  }

  // fetch the personnel list ONCE when the PERSONS watch mode is first needed
  useEffect(() => {
    if (!rOpen || rForm.watchMode !== 'PERSONS' || persons !== null) return
    api<{ personnel: Person[] }>('/api/personnel?all=1')
      .then((r) => setPersons(r.personnel))
      .catch((e) => setPersonsErr(e instanceof Error ? e.message : 'خطا در دریافت فهرست پرسنل'))
  }, [rOpen, rForm.watchMode])

  const addPhone = () => {
    const p = phoneDraft.trim()
    if (!PHONE_RE.test(p)) { toast({ title: 'شماره موبایل معتبر نیست (09xxxxxxxxx)', variant: 'destructive' }); return }
    setRForm((f) => ({ ...f, phones: f.phones.includes(p) ? f.phones : [...f.phones, p] }))
    setPhoneDraft('')
  }

  const removePhone = (p: string) => setRForm((f) => ({ ...f, phones: f.phones.filter((x) => x !== p) }))

  const toggleWatchId = (id: string) => {
    setRForm((f) => ({ ...f, watchIds: f.watchIds.includes(id) ? f.watchIds.filter((x) => x !== id) : [...f.watchIds, id] }))
  }

  const saveRecipient = async () => {
    if (!rForm.phones.length) { toast({ title: 'حداقل یک شمارهٔ موبایل معتبر لازم است (09xxxxxxxxx)', variant: 'destructive' }); return }
    if (!rForm.onIn && !rForm.onOut) { toast({ title: 'حداقل یکی از رویدادهای ورود یا خروج باید انتخاب شود', variant: 'destructive' }); return }
    if (rForm.watchMode === 'DEPARTMENTS' && !rForm.watchIds.length) { toast({ title: 'برای دامنهٔ بخش‌ها باید دست‌کم یک بخش انتخاب شود', variant: 'destructive' }); return }
    if (rForm.watchMode === 'PERSONS' && !rForm.watchIds.length) { toast({ title: 'برای دامنهٔ اشخاص باید دست‌کم یک پرسنل انتخاب شود', variant: 'destructive' }); return }
    setRBusy(true)
    try {
      const payload = {
        userId: rForm.userId || null,
        phones: rForm.phones,
        onIn: rForm.onIn,
        onOut: rForm.onOut,
        watchMode: rForm.watchMode,
        watchIds: rForm.watchIds,
        note: rForm.note.trim() || null,
      }
      if (rEditing) await api('/api/sms/recipients', { method: 'PUT', body: JSON.stringify({ id: rEditing.id, ...payload }) })
      else await api('/api/sms/recipients', { method: 'POST', body: JSON.stringify(payload) })
      setROpen(false)
      loadRecipients()
      toast({ title: rEditing ? 'دریافت‌کننده به‌روزرسانی شد' : 'دریافت‌کننده افزوده شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setRBusy(false) }
  }

  const patchRecipient = async (id: string, patch: Record<string, unknown>) => {
    // optimistic toggle; reload (revert) on failure
    setRecipients((rows) => rows.map((s) => (s.id === id ? { ...s, ...patch } as SmsRecipientRow : s)))
    try {
      await api('/api/sms/recipients', { method: 'PUT', body: JSON.stringify({ id, ...patch }) })
    } catch (err) {
      toast({ title: 'خطا در ذخیره', description: err instanceof Error ? err.message : '', variant: 'destructive' })
      loadRecipients()
    }
  }

  const removeRecipient = async (id: string) => {
    if (!confirm('حذف این دریافت‌کننده؟')) return
    try {
      await api(`/api/sms/recipients?id=${id}`, { method: 'DELETE' })
      loadRecipients()
      toast({ title: 'دریافت‌کننده حذف شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const retrySms = async (id: string) => {
    try {
      await api('/api/sms/outbox', { method: 'POST', body: JSON.stringify({ action: 'retry', id }) })
      loadOutbox()
      toast({ title: 'پیامک برای ارسال مجدد در صف قرار گرفت' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const dispatchNow = async () => {
    try {
      const r = await api<{ due: number; sent: number; failed: number; scheduledRetry: number; exhausted: number }>('/api/sms/outbox', {
        method: 'POST', body: JSON.stringify({ action: 'dispatch' }),
      })
      toast({
        title: 'صف ارسال اجرا شد',
        description: `${faDigits(r.due)} پیامک آماده · ${faDigits(r.sent)} ارسال شد · ${faDigits(r.failed)} ناموفق · ${faDigits(r.scheduledRetry)} برای تلاش مجدد`,
      })
      loadOutbox()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const copyVar = async (key: string) => {
    const ok = await copyText(`{{${key}}}`)
    if (ok) toast({ title: 'کپی شد' })
    else toast({ title: 'کپی ناموفق بود', variant: 'destructive' })
  }

  const watchDetail = (r: SmsRecipientRow): string => {
    if (r.watchMode === 'DEPARTMENTS') {
      const names = r.watchIds.map((id) => boot.departments.find((d) => d.id === id)?.name).filter(Boolean)
      return names.length ? names.join('، ') : faDigits(r.watchIds.length) + ' بخش'
    }
    if (r.watchMode === 'PERSONS') return `${faDigits(r.watchIds.length)} پرسنل`
    return ''
  }

  const filteredPersons = (persons ?? []).filter((p) => {
    const query = personQuery.trim()
    if (!query) return true
    return `${p.firstName} ${p.lastName}`.includes(query) || p.personnelCode.includes(query)
  })

  const pages = Math.max(1, Math.ceil(outboxTotal / pageSize))

  return (
    <div className="grid grid-cols-1 gap-4 max-w-4xl">
      {/* ---- 1) connection ---- */}
      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><MessageSquare className="h-4 w-4 text-primary" /> اتصال (پارس گرین)</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {!loaded && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> در حال خواندن…</div>}
          {loaded && (
            <>
              {keyUnreadable && (
                <Alert variant="destructive" dir="rtl">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertTitle>کلید رمزنگاری</AlertTitle>
                  <AlertDescription>فایل کلید رمزنگاری یافت نشد — کلید API را دوباره وارد و ذخیره کنید</AlertDescription>
                </Alert>
              )}
              <label className="flex items-center justify-between text-sm cursor-pointer max-w-xs">
                <span>فعال‌سازی پیامک</span>
                <Switch checked={sms.sms_enabled} disabled={!canEditSettings} onCheckedChange={(v) => setSms({ ...sms, sms_enabled: v })} />
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5"><Label>شماره فرستنده</Label><Input dir="ltr" value={sms.sms_sender} disabled={!canEditSettings} onChange={(e) => setSms({ ...sms, sms_sender: e.target.value })} placeholder="مثلاً 1000022" /></div>
                <div className="space-y-1.5">
                  <Label>کلید API</Label>
                  <Input dir="ltr" type="password" value={apiKey} disabled={!canEditSettings} onChange={(e) => setApiKey(e.target.value)} placeholder={hasKey && !keyUnreadable ? '•••' : 'کلید پارس گرین'} autoComplete="new-password" />
                  {hasKey && !keyUnreadable && <p className="text-[10px] text-muted-foreground">کلید ذخیره شده است — فقط در صورت تغییر، مقدار جدید را وارد کنید.</p>}
                </div>
                <div className="space-y-1.5"><Label>حداکثر تلاش (۱ تا ۱۰)</Label><Input dir="ltr" type="number" min="1" max="10" value={sms.sms_max_attempts} disabled={!canEditSettings} onChange={(e) => setSms({ ...sms, sms_max_attempts: e.target.value })} /></div>
              </div>
              {canEditSettings && (
                <Button onClick={() => saveSettings()} disabled={saving} className="gap-1.5">{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} ذخیره تنظیمات اتصال</Button>
              )}
              {canTest && (
                <div className="border-t pt-3 space-y-2">
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="space-y-1.5 flex-1 min-w-44"><Label className="text-xs">شماره موبایل برای تست</Label><Input dir="ltr" value={testPhone} onChange={(e) => setTestPhone(e.target.value)} placeholder="09xxxxxxxxx" /></div>
                    <Button variant="outline" onClick={sendTest} disabled={testing} className="gap-1.5">{testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} ارسال پیامک آزمایشی</Button>
                  </div>
                  <p className="text-[10px] text-muted-foreground">تست اتصال یک پیامک واقعی به شمارهٔ واردشده ارسال می‌کند.</p>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {/* ---- 2) templates ---- */}
      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><Pencil className="h-4 w-4 text-primary" /> قالب پیامک</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs">قالب ورود</Label>
            <Textarea rows={2} value={sms.sms_template_in} disabled={!canEditSettings} onChange={(e) => setSms({ ...sms, sms_template_in: e.target.value })} placeholder="{{firstName}} {{lastName}} در ساعت {{time}} وارد شد ({{device}})" />
            <div className="text-[11px] text-muted-foreground bg-muted/50 rounded-md px-2 py-1.5">پیش‌نمایش: {smsPreview(sms.sms_template_in, 'ورود') || '—'}</div>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">قالب خروج</Label>
            <Textarea rows={2} value={sms.sms_template_out} disabled={!canEditSettings} onChange={(e) => setSms({ ...sms, sms_template_out: e.target.value })} placeholder="{{firstName}} {{lastName}} در ساعت {{time}} خارج شد ({{device}})" />
            <div className="text-[11px] text-muted-foreground bg-muted/50 rounded-md px-2 py-1.5">پیش‌نمایش: {smsPreview(sms.sms_template_out, 'خروج') || '—'}</div>
          </div>
          <p className="text-[11px] text-muted-foreground">متغیرها را از جدول «راهنمای متغیرهای قالب» کپی کنید؛ پیش‌نمایش با نمونهٔ «علی رضایی» همان‌جا که تایپ می‌کنید به‌روز می‌شود.</p>
          {canEditSettings && <Button onClick={() => saveSettings()} disabled={saving} className="gap-1.5">{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} ذخیره قالب‌ها</Button>}
        </CardContent>
      </Card>

      {/* ---- 3) template variable guide ---- */}
      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><ListChecks className="h-4 w-4 text-primary" /> راهنمای متغیرهای قالب</CardTitle></CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow><TableHead>متغیر</TableHead><TableHead>توضیح</TableHead><TableHead>مقدار نمونه</TableHead><TableHead>خروجی نمونه</TableHead><TableHead className="w-14" /></TableRow>
              </TableHeader>
              <TableBody>
                {SMS_TEMPLATE_VARS.map((v) => (
                  <TableRow key={v.key}>
                    <TableCell dir="ltr" className="font-mono text-xs">{`{{${v.key}}}`}</TableCell>
                    <TableCell className="text-xs">{v.desc}</TableCell>
                    <TableCell className="text-xs">{v.sample}</TableCell>
                    <TableCell className="text-xs">{v.output}</TableCell>
                    <TableCell>
                      <Button variant="ghost" size="icon" className="h-6 w-6" title="کپی" onClick={() => copyVar(v.key)}><Copy className="h-3 w-3" /></Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="text-[11px] text-muted-foreground px-6 py-3 border-t">متغیرهای ناشناخته عیناً و تغییرنکرده در پیامک می‌مانند.</p>
        </CardContent>
      </Card>

      {/* ---- 4) recipients (system users) ---- */}
      <Card>
        <CardHeader className="pb-3 flex flex-row items-center justify-between flex-wrap gap-2">
          <CardTitle className="text-base flex items-center gap-2"><Users className="h-4 w-4 text-primary" /> دریافت‌کنندگان</CardTitle>
          {canManageRecipients && <Button size="sm" onClick={openRecipientNew} className="gap-1"><Plus className="h-4 w-4" /> دریافت‌کنندهٔ جدید</Button>}
        </CardHeader>
        <CardContent className="space-y-3">
          {!canManageRecipients && (
            <Alert dir="rtl">
              <Shield className="h-4 w-4" />
              <AlertTitle>گیرندگان پیامک</AlertTitle>
              <AlertDescription>برای مدیریت گیرندگان پیامک مجوز sms.manage_recipients لازم است.</AlertDescription>
            </Alert>
          )}
          {canManageRecipients && (
            <>
              <div className="max-h-80 overflow-auto rounded-lg border">
                <Table>
                  <TableHeader className="sticky top-0 bg-background z-10">
                    <TableRow><TableHead>گیرنده</TableHead><TableHead>شماره‌ها</TableHead><TableHead>رویداد</TableHead><TableHead>دامنهٔ نظارت</TableHead><TableHead>فعال</TableHead><TableHead /></TableRow>
                  </TableHeader>
                  <TableBody>
                    {recipients.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell>
                          {r.userId ? (
                            <>
                              <div className="text-sm">{r.fullName ?? '—'}</div>
                              <div dir="ltr" className="text-[10px] text-muted-foreground font-mono">{r.username}</div>
                            </>
                          ) : (
                            <Badge variant="secondary" className="text-[10px] text-amber-800 bg-amber-100 dark:bg-amber-900 dark:text-amber-200">بدون کاربر (قدیمی)</Badge>
                          )}
                          {r.note && <div className="text-[10px] text-muted-foreground mt-0.5 max-w-40 truncate" title={r.note}>{r.note}</div>}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1">
                            {r.phones.map((p) => <Badge key={p} variant="outline" dir="ltr" className="text-[10px] font-mono">{p}</Badge>)}
                          </div>
                        </TableCell>
                        <TableCell className="text-xs">{r.onIn && r.onOut ? 'هر دو' : r.onIn ? 'ورود' : 'خروج'}</TableCell>
                        <TableCell className="text-xs max-w-44">
                          <div>{WATCH_MODE_FA[r.watchMode] ?? r.watchMode}</div>
                          {watchDetail(r) && <div className="text-[10px] text-muted-foreground" title={watchDetail(r)}>{watchDetail(r)}</div>}
                        </TableCell>
                        <TableCell><Switch checked={r.enabled} onCheckedChange={(v) => patchRecipient(r.id, { enabled: v })} aria-label="فعال" /></TableCell>
                        <TableCell>
                          <Button variant="ghost" size="icon" className="h-7 w-7" title="ویرایش" onClick={() => openRecipientEdit(r)}><Pencil className="h-3.5 w-3.5" /></Button>
                          <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" title="حذف" onClick={() => removeRecipient(r.id)}><Trash2 className="h-3.5 w-3.5" /></Button>
                        </TableCell>
                      </TableRow>
                    ))}
                    {recipients.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-6">دریافت‌کننده‌ای ثبت نشده</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </div>
              <p className="text-[11px] text-muted-foreground">گیرندهٔ پیامک یک کاربر سامانه است؛ دامنهٔ نظارت مشخص می‌کند تردد چه پرسنلی برای او پیامک می‌شود (سمت سرور با دامنهٔ دسترسی خود کاربر محدود می‌شود).</p>
            </>
          )}
        </CardContent>
      </Card>

      {/* ---- recipient add/edit dialog ---- */}
      <Dialog open={rOpen} onOpenChange={setROpen}>
        <DialogContent dir="rtl" className="max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader><DialogTitle>{rEditing ? 'ویرایش دریافت‌کننده' : 'دریافت‌کنندهٔ جدید'}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>کاربر گیرنده</Label>
              <Select value={rForm.userId || 'none'} onValueChange={(v) => setRForm({ ...rForm, userId: v === 'none' ? '' : v })}>
                <SelectTrigger><SelectValue placeholder="انتخاب کاربر…" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">— بدون کاربر (قدیمی) —</SelectItem>
                  {boot.users.map((u) => <SelectItem key={u.id} value={u.id}>{`${u.fullName} (${u.username})`}</SelectItem>)}
                </SelectContent>
              </Select>
              {boot.users.length === 0 && <p className="text-[10px] text-muted-foreground">فهرست کامل کاربران نیازمند مجوز users.view است — می‌توانید بدون کاربر هم ذخیره کنید.</p>}
            </div>
            <div className="space-y-1.5">
              <Label>شماره‌های موبایل *</Label>
              <div className="flex gap-2">
                <Input dir="ltr" value={phoneDraft} onChange={(e) => setPhoneDraft(e.target.value.replace(/[^\d]/g, ''))} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addPhone() } }} placeholder="09xxxxxxxxx" />
                <Button type="button" variant="outline" onClick={addPhone} className="gap-1 shrink-0"><Plus className="h-4 w-4" /> افزودن</Button>
              </div>
              {rForm.phones.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {rForm.phones.map((p) => (
                    <span key={p} dir="ltr" className="inline-flex items-center gap-1 rounded-full bg-muted border px-2 py-0.5 text-xs font-mono">
                      {p}
                      <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => removePhone(p)} aria-label="حذف شماره"><X className="h-3 w-3" /></button>
                    </span>
                  ))}
                </div>
              )}
              <p className="text-[10px] text-muted-foreground">شمارهٔ معتبر: ۰۹ به‌همراه ۹ رقم (مثلاً 09123456789) — چند شماره مجاز است.</p>
            </div>
            <div className="flex items-center gap-5 text-sm">
              <label className="flex items-center gap-2 cursor-pointer"><Checkbox checked={rForm.onIn} onCheckedChange={(v) => setRForm({ ...rForm, onIn: !!v })} /> اعلان ورود</label>
              <label className="flex items-center gap-2 cursor-pointer"><Checkbox checked={rForm.onOut} onCheckedChange={(v) => setRForm({ ...rForm, onOut: !!v })} /> اعلان خروج</label>
            </div>
            <div className="space-y-1.5">
              <Label>دامنهٔ نظارت</Label>
              <Select value={rForm.watchMode} onValueChange={(v) => setRForm({ ...rForm, watchMode: v as typeof rForm.watchMode, watchIds: [] })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(WATCH_MODE_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            {rForm.watchMode === 'DEPARTMENTS' && (
              <div className="space-y-1.5">
                <Label>بخش‌های تحت نظارت *</Label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-1 rounded-lg border p-2 max-h-40 overflow-y-auto">
                  {boot.departments.map((d) => (
                    <div key={d.id} className="flex items-center gap-2 text-xs">
                      <Checkbox checked={rForm.watchIds.includes(d.id)} onCheckedChange={() => toggleWatchId(d.id)} />
                      <span className="cursor-pointer" onClick={() => toggleWatchId(d.id)}>{d.name}</span>
                    </div>
                  ))}
                  {boot.departments.length === 0 && <div className="text-xs text-muted-foreground col-span-full">بخی تعریف نشده است.</div>}
                </div>
              </div>
            )}
            {rForm.watchMode === 'PERSONS' && (
              <div className="space-y-1.5">
                <Label>پرسنل تحت نظارت *</Label>
                {persons === null && !personsErr && <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> در حال دریافت فهرست پرسنل…</div>}
                {personsErr && <div className="text-xs text-destructive">{personsErr}</div>}
                {persons !== null && (
                  <>
                    <Input placeholder="جستجوی نام یا کد پرسنلی…" value={personQuery} onChange={(e) => setPersonQuery(e.target.value)} />
                    <div className="max-h-48 overflow-y-auto rounded-lg border p-2 space-y-1">
                      {filteredPersons.map((p) => (
                        <div key={p.id} className="flex items-center gap-2 text-xs">
                          <Checkbox checked={rForm.watchIds.includes(p.id)} onCheckedChange={() => toggleWatchId(p.id)} />
                          <span className="cursor-pointer flex-1" onClick={() => toggleWatchId(p.id)}>{`${p.firstName} ${p.lastName} (${p.personnelCode})`}</span>
                        </div>
                      ))}
                      {filteredPersons.length === 0 && <div className="text-xs text-muted-foreground">پرسنلی یافت نشد.</div>}
                    </div>
                    <div className="text-[10px] text-muted-foreground">{faDigits(rForm.watchIds.length)} پرسنل انتخاب شده</div>
                  </>
                )}
              </div>
            )}
            <div className="space-y-1.5">
              <Label>یادداشت</Label>
              <Input value={rForm.note} onChange={(e) => setRForm({ ...rForm, note: e.target.value })} placeholder="اختیاری" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setROpen(false)}>انصراف</Button>
            <Button onClick={saveRecipient} disabled={rBusy}>{rBusy && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---- 5) outbox history ---- */}
      <Card>
        <CardHeader className="pb-3 flex flex-row items-center justify-between flex-wrap gap-2">
          <CardTitle className="text-base flex items-center gap-2"><Send className="h-4 w-4 text-primary" /> تاریخچه پیامک‌ها</CardTitle>
          <div className="flex items-center gap-2">
            <Select value={outboxStatus} onValueChange={(v) => { setOutboxStatus(v); setOutboxPage(1) }}>
              <SelectTrigger className="w-32 h-8"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">همه</SelectItem>
                <SelectItem value="PENDING">در صف</SelectItem>
                <SelectItem value="SENT">ارسال‌شده</SelectItem>
                <SelectItem value="FAILED">ناموفق</SelectItem>
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" onClick={loadOutbox} disabled={outboxBusy}><RefreshCw className={`h-4 w-4 ${outboxBusy ? 'animate-spin' : ''}`} /></Button>
            <Button variant="outline" size="sm" onClick={dispatchNow} className="gap-1.5"><RotateCw className="h-4 w-4" /> ارسال صف الآن</Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-1.5 text-xs">
            {Object.entries(statusCounts).map(([k, v]) => (
              <Badge key={k} variant="secondary" className="text-[10px]">{SMS_STATUS_FA[k] ?? k}: {faDigits(v)}</Badge>
            ))}
            <Badge variant="outline" className="text-[10px]">مجموع: {faDigits(outboxTotal)}</Badge>
          </div>
          <div className="max-h-96 overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow><TableHead>تاریخ</TableHead><TableHead>شماره</TableHead><TableHead>جهت</TableHead><TableHead>متن</TableHead><TableHead>وضعیت</TableHead><TableHead>تلاش‌ها</TableHead><TableHead className="hidden md:table-cell">خطا</TableHead><TableHead /></TableRow>
              </TableHeader>
              <TableBody>
                {outbox.map((m) => (
                  <TableRow key={m.id}>
                    <TableCell className="text-xs whitespace-nowrap" dir="ltr">{faTime(m.createdAt)}</TableCell>
                    <TableCell dir="ltr" className="text-xs font-mono">{m.phone}</TableCell>
                    <TableCell>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] ${m.direction === 'IN' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-200' : 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200'}`}>
                        {m.direction === 'IN' ? 'ورود' : 'خروج'}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs max-w-44 truncate" title={m.body}>{m.body}</TableCell>
                    <TableCell><span className={`px-2 py-0.5 rounded-full text-[10px] ${SMS_STATUS_COLOR[m.status] ?? ''}`}>{SMS_STATUS_FA[m.status] ?? m.status}</span></TableCell>
                    <TableCell className="text-xs" dir="ltr">{faDigits(m.attempts)}/{faDigits(m.maxAttempts)}</TableCell>
                    <TableCell className="hidden md:table-cell text-xs text-muted-foreground max-w-32 truncate" title={m.error ?? ''}>{m.error ?? '—'}</TableCell>
                    <TableCell>
                      {m.status === 'FAILED' && (
                        <Button variant="ghost" size="sm" className="h-7 gap-1" onClick={() => retrySms(m.id)}><RotateCw className="h-3.5 w-3.5" /> ارسال مجدد</Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {outbox.length === 0 && <TableRow><TableCell colSpan={8} className="text-center text-muted-foreground py-6">پیامکی ثبت نشده</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
          {pages > 1 && (
            <div className="flex items-center justify-center gap-2 text-xs">
              <Button variant="outline" size="sm" disabled={outboxPage <= 1} onClick={() => setOutboxPage((p) => Math.max(1, p - 1))}>قبلی</Button>
              <span className="text-muted-foreground">صفحهٔ {faDigits(outboxPage)} از {faDigits(pages)}</span>
              <Button variant="outline" size="sm" disabled={outboxPage >= pages} onClick={() => setOutboxPage((p) => Math.min(pages, p + 1))}>بعدی</Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
