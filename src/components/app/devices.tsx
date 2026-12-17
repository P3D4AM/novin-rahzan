'use client'

import { useEffect, useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SessionUser, Bootstrap, api, DeviceT, hasPerm } from './types'
import { faDigits, faTime } from './jalali-ui'
import { useTableSort, SortableHead } from './sort-utils'
import { useToast } from '@/hooks/use-toast'
import { newDeviceFormDefaults, harmonizeTypeSelection, harmonizeProtocolSelection, serverPayloadFamilyFor, isNpProtocolFamily } from '@/lib/device-form-defaults'
import { DeviceClockPanel } from './device-clock-panel'
import { Plus, Trash2, Pencil, Loader2, Plug, RefreshCw, Users, Upload, Fingerprint, Wifi, WifiOff, RadioTower, Activity, Download } from 'lucide-react'

interface Props { user: SessionUser; boot: Bootstrap; reloadBoot: () => void }

/** v1.5.1 device-form redesign: titled section header with a hairline divider */
function SectionTitle({ children }: { children: string }) {
  return (
    <div className="flex items-center gap-2 text-xs font-bold text-primary">
      <span>{children}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  )
}

interface GatewayStatus {
  running: boolean
  port: number
  connections: number
  startedAt: string | null
  lastEventAt: string | null
  lastError: string | null
  events: number
  punches: number
  lastUnknownSerial: string | null
}

export function DevicesView({ user, boot, reloadBoot }: Props) {
  // v1.10.0 (§2): permission sweep — the role-string days are gone. Hiding is
  // cosmetic only; every /api/devices mutation re-checks server-side:
  //   devices.manage → create/edit/delete + test/users/gateway (server PATCH)
  //   devices.sync   → دانلود/همگام‌سازی ترددها
  //   devices.logs   → تاریخچهٔ عملیات tab
  //   import.run     → ورود داده از فایل (/api/import)
  const access = boot.access
  const canManage = hasPerm(access, 'devices.manage')
  const canSync = hasPerm(access, 'devices.sync')
  const canLogs = hasPerm(access, 'devices.logs')
  const canImport = hasPerm(access, 'import.run')
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<DeviceT | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [logs, setLogs] = useState<Array<{ id: string; level: string; message: string; createdAt: string }>>([])
  const [testResult, setTestResult] = useState<Record<string, unknown> | null>(null)
  const [gateway, setGateway] = useState<GatewayStatus | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [importMode, setImportMode] = useState('punches')
  const [importing, setImporting] = useState(false)
  const [syncDays, setSyncDays] = useState<Record<string, string>>({})
  const { toast } = useToast()

  // device-form fix: new NP devices default to the approved FKATTEND/4238 path —
  // the trio (type/protocolFamily/port) comes from ONE pure, tested module.
  // The form state keeps stringly types (device rows/API are stringly typed);
  // the pure module narrows on every harmonization call.
  type DeviceFormState = {
    name: string; type: string; protocolFamily: string; ipAddress: string; port: number; protocol: string;
    location: string; enabled: boolean; autoSync: boolean; syncIntervalMin: number; serialNumber: string;
    password: string; connTimeoutMs: number; machineNumber: number; sdkLicense: number; rtEnabled: boolean; rtPollSec: number
  }
  const blank: DeviceFormState = { name: '', ...newDeviceFormDefaults(), ipAddress: '', location: '', enabled: true, autoSync: false, syncIntervalMin: 5, serialNumber: '', password: '', connTimeoutMs: 5000, machineNumber: 1, sdkLicense: 1261, rtEnabled: false, rtPollSec: 30 }
  const [form, setForm] = useState<DeviceFormState>({ ...blank })

  const [syncRuns, setSyncRuns] = useState<Array<{ id: string; deviceId?: string | null; status: string; mode: string; sourceProtocol: string; startedAt: string; recordsNew: number; recordsDuplicate: number; recordsUnmatched: number; recordsOutOfWindow?: number; recordsAnnounced?: number | null; abnormalEnd?: boolean; retries: number; error?: string | null }>>([])
  // v1.9.3 (§2): client-side smart sorting of the operation log (newest first)
  const { sorted: sortedLogs, sortState: logsSort, onHeaderClick: onLogsHeaderClick } = useTableSort(logs, {
    createdAt: (l) => new Date(l.createdAt).getTime(),
    level: (l) => l.level,
    message: (l) => l.message,
  }, 'createdAt', 'desc')
  const loadLogs = async () => {
    const res = await api<{ logs: typeof logs; syncs?: typeof syncRuns }>('/api/devices?logs=1&syncs=1')
    setLogs(res.logs)
    setSyncRuns(res.syncs ?? [])
  }
  const loadGateway = async () => {
    try {
      const res = await api<{ result: GatewayStatus }>('/api/devices', { method: 'PATCH', body: JSON.stringify({ action: 'gateway' }) })
      setGateway(res.result)
    } catch { /* ignore */ }
  }
  // v1.5.0: STATUS-ONLY view of the internal FKAttend bridge service — the
  // user no longer starts/stops/configures it; this just shows its health.
  // v1.5.1: the SDK DLLs ship with the installer — the warning below only
  // fires on a broken install / antivirus quarantine (never a copy step).
  const [bridgeSvc, setBridgeSvc] = useState<{ running: boolean; external: boolean; pid: number | null; port: number | null; version: string | null; dllFound: boolean; platformOk: boolean; restarts: number; lastError: string | null } | null>(null)
  const loadBridgeStatus = async () => {
    try {
      const res = await api<{ bridge?: typeof bridgeSvc }>('/api/devices?bridge=1')
      setBridgeSvc(res.bridge ?? null)
    } catch { setBridgeSvc(null) }
  }
  useEffect(() => { loadLogs(); if (canManage) loadGateway(); loadBridgeStatus() }, [])

  const openNew = () => { setEditing(null); setForm({ ...blank }); setOpen(true) }
  const openEdit = (d: DeviceT) => {
    setEditing(d)
    // v1.3.0: the API never returns the password anymore — the edit form starts
    // empty and an empty field means "keep the stored secret" (PUT: no password key).
    // device-form fix: NO migration of existing devices — the stored family/port
    // are loaded verbatim; a legacy row without protocolFamily keeps the SBXPC
    // fallback exactly as before.
    // v1.9.2 (auto-receive fix ④): the interval input is normalized to the
    // SUGGESTED default (5) whenever auto-receive is OFF — the stored value 0
    // means "manual only" and used to prefill the field with 0, so switching
    // the toggle ON and saving immediately wrote 0 again: the switch silently
    // reverted to OFF when the dialog was reopened. Now an enabled
    // auto-receive always carries a sane interval (the toggle, not the
    // number, is what persists "off"). Same for the RT poll interval (30).
    const storedInterval = d.syncIntervalMin ?? 0
    const storedPoll = d.rtPollSec ?? 0
    setForm({
      name: d.name, type: d.type, protocolFamily: d.protocolFamily ?? 'SBXPC',
      ipAddress: d.ipAddress ?? '', port: d.port, protocol: d.protocol, location: d.location ?? '',
      enabled: d.enabled, autoSync: storedInterval > 0, syncIntervalMin: storedInterval > 0 ? storedInterval : 5,
      serialNumber: d.serialNumber ?? '', password: '',
      connTimeoutMs: d.connTimeoutMs ?? 5000, machineNumber: d.machineNumber ?? 1, sdkLicense: d.sdkLicense ?? 1261,
      rtEnabled: d.rtEnabled ?? false, rtPollSec: storedPoll >= 15 ? storedPoll : 30,
    })
    setOpen(true)
  }

  const save = async () => {
    if (!form.name.trim()) { toast({ title: 'نام دستگاه الزامی است', variant: 'destructive' }); return }
    if (form.type === 'NOVIN_NP' && !form.serialNumber.trim()) {
      toast({ title: 'شماره سریال الزامی است', description: 'پیام‌های دستگاه نوین پرداز با شماره سریال مطابقت داده می‌شوند (مثل نرم‌افزار اصلی).', variant: 'destructive' })
      return
    }
    // v1.9.2 (auto-receive fix ④): an ENABLED auto-receive needs a real
    // interval — a cleared/zero number field is rejected HERE (client) and by
    // the backend validator (server), instead of silently saving 0 = OFF
    // and the switch reverting to OFF on the next dialog open.
    if (form.autoSync && !(Number(form.syncIntervalMin) >= 1)) {
      toast({ title: 'فاصلهٔ دریافت خودکار نامعتبر است', description: 'با فعال‌بودن دریافت خودکار، فاصله باید حداقل ۱ دقیقه باشد (پیشنهادی: ۵).', variant: 'destructive' })
      return
    }
    if (form.type === 'NOVIN_NP' && form.rtEnabled && !(Number(form.rtPollSec) >= 15)) {
      toast({ title: 'فاصلهٔ Polling نامعتبر است', description: 'با فعال‌بودن دریافت شبه‌بی‌درنگ، فاصله باید حداقل ۱۵ ثانیه باشد (پیشنهادی: ۳۰).', variant: 'destructive' })
      return
    }
    try {
      // v1.3.0: send a password only when the admin typed one — empty field keeps
      // the stored secret on edit (PUT: undefined) and means "none" on create.
      // v1.5.0: bridge settings no longer exist in the payload (internal service).
      // device-form fix: the family in the payload is harmonized by the shared pure
      // module — a ZK device never carries a contradictory NP family to the server.
      // v1.9.2 (auto-receive fix ④): `autoSync` is now SENT EXPLICITLY so the
      // backend can validate the toggle↔interval pair (ON requires ≥1 minute);
      // the numeric 0 keeps its documented meaning "manual only" for OFF.
      const payload: Record<string, unknown> = { ...form }
      payload.autoSync = form.autoSync
      payload.syncIntervalMin = form.autoSync ? form.syncIntervalMin : 0
      payload.protocolFamily = serverPayloadFamilyFor(form.type === 'ZKTECO' ? 'ZKTECO' : 'NOVIN_NP', form.protocolFamily)
      if (String(form.password).trim() === '') delete payload.password
      if (editing) await api('/api/devices', { method: 'PUT', body: JSON.stringify({ id: editing.id, ...payload }) })
      else await api('/api/devices', { method: 'POST', body: JSON.stringify(payload) })
      setOpen(false)
      reloadBoot()
      loadLogs()
      toast({ title: 'ذخیره شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const action = async (id: string, act: 'test' | 'sync' | 'users', daysBack?: number | null) => {
    setBusy(`${id}:${act}`)
    setTestResult(null)
    try {
      const res = await api<{ result: Record<string, unknown> }>('/api/devices', {
        method: 'PATCH',
        body: JSON.stringify(daysBack !== undefined ? { id, action: act, daysBack } : { id, action: act }),
      })
      setTestResult(res.result)
      reloadBoot()
      loadLogs()
      if (act === 'sync') {
        const r = res.result as { created?: number; skipped?: number; unmatched?: number; total?: number; outOfWindow?: number; announced?: number | null; abnormalEnd?: boolean }
        toast({
          title: r.abnormalEnd ? 'دریافت انجام شد — اما خواندن ناقص بود' : 'دریافت از دستگاه انجام شد',
          description: `${faDigits(r.created ?? 0)} تردد جدید از ${faDigits(r.total ?? 0)} تردد تحویلی · ${faDigits(r.skipped ?? 0)} تکراری${r.outOfWindow ? ` · ${faDigits(r.outOfWindow)} خارج از بازه` : ''}${r.announced != null ? ` · دستگاه ${faDigits(r.announced)} رکورد اعلام کرده بود` : ''}${r.abnormalEnd ? ' — همان بازه را دوباره دانلود کنید تا رکوردهای باقی‌مانده برسند' : ''}`,
          variant: r.abnormalEnd ? 'destructive' : undefined,
        })
      }
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBusy(null) }
  }

  const doImport = async (file: File) => {
    setImporting(true)
    try {
      const fd = new FormData()
      fd.append('file', file)
      fd.append('mode', importMode)
      const res = await fetch('/api/import', { method: 'POST', body: fd })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'خطا')
      toast({
        title: 'ورود داده انجام شد',
        description: importMode === 'punches'
          ? `${faDigits(data.created)} تردد ثبت، ${faDigits(data.skipped)} تکراری، ${faDigits(data.unmatched)} بدون تطبیق`
          : `${faDigits(data.created)} پرسنل اضافه شد`,
      })
      setImportOpen(false)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setImporting(false) }
  }

  const LEVEL_COLOR: Record<string, string> = { SUCCESS: 'text-emerald-600', ERROR: 'text-red-600', WARN: 'text-amber-600', INFO: 'text-muted-foreground' }

  return (
    <Tabs defaultValue="devices" dir="rtl">
      <TabsList className="mb-4">
        <TabsTrigger value="devices">دستگاه‌ها</TabsTrigger>
        {canImport && <TabsTrigger value="import">ورود داده از فایل</TabsTrigger>}
        {canLogs && <TabsTrigger value="logs">تاریخچه عملیات</TabsTrigger>}
      </TabsList>

      <TabsContent value="devices" className="space-y-4">
        <div className="flex flex-wrap gap-2">
          {canManage && <Button onClick={openNew} className="gap-1.5"><Plus className="h-4 w-4" /> دستگاه جدید</Button>}
          {canImport && <Button variant="outline" onClick={() => setImportOpen(true)} className="gap-1.5"><Upload className="h-4 w-4" /> ورود سریع از فایل</Button>}
          {canManage && <Button variant="outline" onClick={loadGateway} className="gap-1.5"><Activity className="h-4 w-4" /> وضعیت گیت‌وی</Button>}
        </div>

        {/* Novin Pardaz push gateway status — the status itself is a
            devices.manage-gated PATCH, so the card is only rendered for
            managers (others would stare at an eternal spinner). */}
        {canManage && (
        <Card className={gateway?.running ? 'border-emerald-400' : 'border-amber-400'}>
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <RadioTower className="h-5 w-5 text-primary" />
              گیت‌وی اتصال دستگاه‌های نوین پرداز (NP)
              {gateway && (
                <Badge variant={gateway.running ? 'default' : 'destructive'} className={gateway.running ? 'bg-emerald-600' : ''}>
                  {gateway.running ? 'فعال' : 'غیرفعال'}
                </Badge>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground space-y-2">
            {gateway ? (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="flex justify-between md:block"><span className="md:text-xs">پورت شنود</span><span dir="ltr" className="font-mono">{faDigits(gateway.port)}</span></div>
                  <div className="flex justify-between md:block"><span className="md:text-xs">اتصال‌های فعال</span><span className="font-semibold text-foreground">{faDigits(gateway.connections)}</span></div>
                  <div className="flex justify-between md:block"><span className="md:text-xs">پیام‌های دریافتی</span><span className="font-semibold text-foreground">{faDigits(gateway.events)}</span></div>
                  <div className="flex justify-between md:block"><span className="md:text-xs">ترددهای ثبت‌شده</span><span className="font-semibold text-emerald-600">{faDigits(gateway.punches)}</span></div>
                </div>
                {gateway.lastEventAt && <div>آخرین پیام دستگاه: {faTime(gateway.lastEventAt)}</div>}
                {gateway.lastUnknownSerial && (
                  <div className="text-amber-600">آخرین سریال ناشناس: <span dir="ltr" className="font-mono">{gateway.lastUnknownSerial}</span> — این دستگاه ثبت نشده است؛ با همین سریال اضافه‌اش کنید.</div>
                )}
                {gateway.lastError && <div className="text-red-600">آخرین خطا: {gateway.lastError}</div>}
              </>
            ) : (
              <div className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> در حال دریافت وضعیت…</div>
            )}
            <div className="text-xs leading-6 border-t pt-2">
              دستگاه‌های سری NP با پروتکل SBXPC خودشان به این سرور وصل می‌شوند (دستگاه‌های FKAttend از این مسیر استفاده نمی‌کنند): در منوی دستگاه ← تنظیمات ← ارتباط، «آدرس سرور» را IP همین سیستم و پورت را {faDigits(gateway?.port ?? 5005)} قرار دهید.
              در ویندوز فایروال اگر پرسید، <b>Allow access</b> را بزنید.
            </div>
          </CardContent>
        </Card>
        )}

        {boot.devices.some((d) => d.type === 'NOVIN_NP' && d.protocolFamily === 'FKATTEND') && (
          <div className="flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-sm">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-primary" />
              <span>سرویس ارتباط دستگاه (داخلی):</span>
              {bridgeSvc === null ? <span className="text-muted-foreground text-xs">وضعیت نامشخص</span>
                : bridgeSvc.running ? <span className="text-emerald-600 text-xs font-medium">در حال اجرا{bridgeSvc.version ? ` · نسخه ${bridgeSvc.version}` : ''}{bridgeSvc.restarts > 0 ? ` · ${faDigits(bridgeSvc.restarts)} راه‌اندازی مجدد` : ''}</span>
                : <span className="text-amber-600 text-xs font-medium">آماده — هنگام اولین استفادهٔ دستگاه خودکار اجرا می‌شود</span>}
            </div>
            {bridgeSvc && !bridgeSvc.dllFound && (
              <span className="text-amber-600 text-[11px] leading-4">DLLهای SDK همراه خود بسته در tools\fkattend-bridge\bin هستند — اگر نبودند، بستهٔ نصب را دوباره باز کنید یا قرنطینهٔ آنتی‌ویروس را بررسی کنید</span>
            )}
            {bridgeSvc?.lastError && !bridgeSvc.running && (
              <span className="text-red-600 text-[11px] leading-4 max-w-[50%] truncate" title={bridgeSvc.lastError}>{bridgeSvc.lastError}</span>
            )}
          </div>
        )}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {boot.devices.map((d) => (
            <Card key={d.id} className={d.status === 'ONLINE' ? 'border-emerald-400' : ''}>
              <CardHeader className="pb-2">
                <CardTitle className="text-base flex items-center gap-2">
                  <Fingerprint className="h-5 w-5 text-primary" />
                  {d.name}
                  {d.status === 'ONLINE' ? <Wifi className="h-4 w-4 text-emerald-500" /> : d.status === 'OFFLINE' ? <WifiOff className="h-4 w-4 text-red-500" /> : null}
                  {d.type === 'NOVIN_NP' && d.protocolFamily === 'FKATTEND' && <Badge variant="secondary" className="text-[10px]">FKAttend · SDK رسمی</Badge>}
                  {d.type === 'NOVIN_NP' && d.protocolFamily !== 'FKATTEND' && <Badge variant="secondary" className="text-[10px]">NP پوش</Badge>}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                <div className="space-y-1 text-muted-foreground">
                  <div className="flex justify-between">
                    <span>نوع</span>
                    <span>{d.type === 'NOVIN_NP' ? 'نوین پرداز NP (پوش + دانلود)' : 'ZKTeco و سازگارها'}</span>
                  </div>
                  {d.type === 'NOVIN_NP' && <div className="flex justify-between"><span>سریال دستگاه</span><span dir="ltr" className="font-mono text-xs">{d.serialNumber ?? '—'}</span></div>}
                  {d.type === 'NOVIN_NP' && <div className="flex justify-between"><span>پروتکل SDK</span><span className="text-xs">{d.protocolFamily === 'FKATTEND' ? 'FKAttend (SDK رسمی FK623)' : 'SBXPC (باینری مستقیم)'}</span></div>}
                  {d.type === 'NOVIN_NP' && <div className="flex justify-between"><span>آدرس دستگاه</span><span dir="ltr" className="font-mono text-xs">{d.ipAddress ? `${d.ipAddress}:${d.port}` : '— (برای تست/دانلود وارد کنید)'}</span></div>}
                  {d.type === 'NOVIN_NP' && d.rtEnabled && <div className="flex justify-between"><span>شبه‌بی‌درنگ (Polling)</span><span className="text-xs">فعال — هر {faDigits(d.rtPollSec ?? 30)} ثانیه{d.rtLastPollAt ? ` · آخرین بررسی: ${faTime(d.rtLastPollAt)}` : ''}</span></div>}
                  {d.type === 'NOVIN_NP' && <div className="flex justify-between"><span>رمز شبکه</span><span dir="ltr" className="font-mono text-xs">{d.hasPassword ? '●●●● (تنظیم‌شده — نمایش داده نمی‌شود)' : '— (خالی)'}</span></div>}
                  {d.type !== 'NOVIN_NP' && <div className="flex justify-between"><span>پروتکل</span><span dir="ltr">ZKTeco · {d.protocol} · {faDigits(d.port)}</span></div>}
                  {d.type !== 'NOVIN_NP' && <div className="flex justify-between"><span>آدرس</span><span dir="ltr" className="font-mono text-xs">{d.ipAddress ?? '—'}</span></div>}
                  {d.serialNumber && d.type !== 'NOVIN_NP' && <div className="flex justify-between"><span>سریال</span><span dir="ltr" className="font-mono text-xs">{d.serialNumber}</span></div>}
                  {d.location && <div className="flex justify-between"><span>موقعیت</span><span>{d.location}</span></div>}
                  <div className="flex justify-between"><span>آخرین دریافت</span><span>{d.lastSyncAt ? faTime(d.lastSyncAt) : '—'}</span></div>
                  {d.type === 'NOVIN_NP' && d.lastLogAt && <div className="flex justify-between"><span>تا تاریخِ دریافت‌شده</span><span>{faTime(d.lastLogAt)}</span></div>}
                  {d.lastSyncCount ? <div className="flex justify-between"><span>آخرین تعداد دریافت</span><span>{faDigits(d.lastSyncCount)} تردد</span></div> : null}
                  {d.syncIntervalMin ? <div className="flex justify-between"><span>دریافت خودکار</span><span>هر {faDigits(d.syncIntervalMin)} دقیقه</span></div> : null}
                  {d.syncIntervalMin ? <div className="flex justify-between"><span>دریافت بعدی (طبق برنامه)</span><span>{d.lastSyncAt ? faTime(new Date(new Date(d.lastSyncAt).getTime() + d.syncIntervalMin * 60000).toISOString()) : 'بلافاصله پس از راه‌اندازی سرور'}</span></div> : null}
                  {d.lastSyncError ? <div className="text-xs text-red-600 leading-5 rounded-lg bg-red-50 dark:bg-red-950/30 p-2">آخرین خطا: {d.lastSyncError}</div> : null}
                  {(() => {
                    const runs = syncRuns.filter((r) => r.deviceId === d.id).slice(0, 2)
                    if (!runs.length) return null
                    return (
                      <div className="text-[11px] rounded-lg bg-muted/50 p-2 leading-5">
                        <div className="text-muted-foreground mb-0.5">آخرین اجراها (تاریخچهٔ همگام‌سازی):</div>
                        {runs.map((r) => (
                          <div key={r.id} className="flex items-center gap-1.5 flex-wrap" dir="rtl">
                            <span className={r.status === 'SUCCESS' ? 'text-emerald-600' : r.status === 'FAILED' ? 'text-red-600' : 'text-amber-600'}>●</span>
                            <span>{r.status === 'SUCCESS' ? 'موفق' : r.status === 'FAILED' ? 'ناموفق' : r.status}</span>
                            <span className="text-muted-foreground">· {faTime(r.startedAt)}</span>
                            <span className="text-muted-foreground">· {faDigits(r.recordsNew)} جدید / {faDigits(r.recordsDuplicate)} تکراری{r.recordsUnmatched ? ` / ${faDigits(r.recordsUnmatched)} بدون تطبیق` : ''}{r.recordsOutOfWindow ? ` / ${faDigits(r.recordsOutOfWindow)} خارج از بازه` : ''}</span>
                            {r.recordsAnnounced != null ? <span className="text-muted-foreground">· دستگاه {faDigits(r.recordsAnnounced)} رکورد اعلام کرده بود</span> : null}
                            {r.abnormalEnd ? <span className="text-amber-600">· ⚠ خواندن ناقص</span> : null}
                            {r.retries > 0 ? <span className="text-amber-600">· {faDigits(r.retries)} Retry</span> : null}
                            {r.mode === 'MOCK' ? <span className="text-purple-600">· آزمایشی (Mock)</span> : null}
                            {r.error ? <span className="text-red-600 truncate max-w-[160px]" title={r.error}>· {r.error}</span> : null}
                          </div>
                        ))}
                      </div>
                    )
                  })()}
                </div>
                {d.type === 'NOVIN_NP' ? (
                  <div className="space-y-2 pt-1">
                    <div className="flex flex-wrap gap-1.5">
                      {canManage && (
                        <Button size="sm" variant="outline" onClick={() => action(d.id, 'test')} disabled={busy !== null} className="gap-1">
                          {busy === `${d.id}:test` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plug className="h-3.5 w-3.5" />} تست اتصال
                        </Button>
                      )}
                    </div>
                    {canSync && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Select value={syncDays[d.id] ?? 'auto'} onValueChange={(v) => setSyncDays({ ...syncDays, [d.id]: v })}>
                          <SelectTrigger className="h-8 w-[170px] text-xs"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="auto" className="text-xs">ادامه از آخرین دریافت</SelectItem>
                            <SelectItem value="1" className="text-xs">۱ روز اخیر</SelectItem>
                            <SelectItem value="3" className="text-xs">۳ روز اخیر</SelectItem>
                            <SelectItem value="7" className="text-xs">۷ روز اخیر</SelectItem>
                            <SelectItem value="14" className="text-xs">۱۴ روز اخیر</SelectItem>
                            <SelectItem value="30" className="text-xs">۳۰ روز اخیر</SelectItem>
                            <SelectItem value="90" className="text-xs">۹۰ روز اخیر</SelectItem>
                            <SelectItem value="365" className="text-xs">یک سال اخیر</SelectItem>
                            <SelectItem value="3650" className="text-xs">همه ترددهای حافظه</SelectItem>
                          </SelectContent>
                        </Select>
                        <Button size="sm" onClick={() => action(d.id, 'sync', syncDays[d.id] === 'auto' ? null : Number(syncDays[d.id] ?? 'auto'))} disabled={busy !== null} className="gap-1">
                          {busy === `${d.id}:sync` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />} دانلود ترددها
                        </Button>
                      </div>
                    )}
                    <div className="text-xs rounded-lg bg-muted/60 p-2.5 leading-6 text-muted-foreground">
                      {d.protocolFamily === 'FKATTEND'
                        ? 'دکمه «دانلود ترددها» کل حافظهٔ دستگاه را از طریق سرویس ارتباط داخلی نرم‌افزار می‌خواند و فقط رکوردهای جدید را ذخیره می‌کند (تکراری‌ها idempotent نادیده گرفته می‌شوند). «تست اتصال» فقط وضعیت/زمان پاسخ را می‌خواند و چیزی روی دستگاه تغییر نمی‌دهد.'
                        : 'ترددهای جدید به‌صورت لحظه‌ای (پوش) هم دریافت می‌شوند؛ دکمه «دانلود ترددها» اطلاعات ذخیره‌شده در حافظه دستگاه را می‌گیرد و دفعه بعد به‌صورت خودکار از همان‌جا ادامه می‌دهد.'}
                    </div>
                    {/* v1.10.3 (§7.4): the NP756+ clock panel — FKATTEND devices only */}
                    {d.protocolFamily === 'FKATTEND' && (
                      <DeviceClockPanel deviceId={d.id} canManage={canManage} canSync={canSync} />
                    )}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {canManage && (
                      <>
                        <Button size="sm" variant="outline" onClick={() => action(d.id, 'test')} disabled={busy !== null} className="gap-1">
                          {busy === `${d.id}:test` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plug className="h-3.5 w-3.5" />} تست اتصال
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => action(d.id, 'users')} disabled={busy !== null} className="gap-1">
                          {busy === `${d.id}:users` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Users className="h-3.5 w-3.5" />} کاربران
                        </Button>
                      </>
                    )}
                    {canSync && (
                      <Button size="sm" onClick={() => action(d.id, 'sync')} disabled={busy !== null} className="gap-1">
                        {busy === `${d.id}:sync` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} همگام‌سازی ترددها
                      </Button>
                    )}
                  </div>
                )}
                {canManage && (
                  <div className="flex gap-1.5">
                    <Button size="sm" variant="ghost" onClick={() => openEdit(d)} title="ویرایش دستگاه"><Pencil className="h-3.5 w-3.5" /></Button>
                    <Button size="sm" variant="ghost" className="text-destructive" onClick={async () => { if (confirm('حذف دستگاه؟')) { await api(`/api/devices?id=${d.id}`, { method: 'DELETE' }); reloadBoot() } }} title="حذف دستگاه"><Trash2 className="h-3.5 w-3.5" /></Button>
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
          {boot.devices.length === 0 && <Card><CardContent className="text-center text-muted-foreground py-10">دستگاهی ثبت نشده</CardContent></Card>}
        </div>

        {testResult && (
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">نتیجه عملیات</CardTitle></CardHeader>
            <CardContent>
              {'cutoff' in testResult && 'created' in testResult ? (
                <SyncBreakdownCard r={testResult as Record<string, unknown>} />
              ) : typeof testResult.ok === 'boolean' && 'serialNumber' in testResult ? (
                <div className="space-y-2 text-sm">
                  {testResult.ok ? (
                    <>
                      <div className="flex items-center gap-2 font-semibold text-emerald-600"><Wifi className="h-4 w-4" /> ارتباط با دستگاه برقرار شد</div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        <div className="flex justify-between md:block rounded-lg bg-muted/60 p-2"><span className="text-xs text-muted-foreground">شماره سریال دستگاه</span><span dir="ltr" className="font-mono">{String(testResult.serialNumber ?? '—')}</span></div>
                        {testResult.deviceTime ? (
                          <div className="flex justify-between md:block rounded-lg bg-muted/60 p-2"><span className="text-xs text-muted-foreground">ساعت دستگاه</span><span>{faTime(String(testResult.deviceTime))}</span></div>
                        ) : null}
                        {testResult.dialect ? (
                          <div className="flex justify-between md:block rounded-lg bg-muted/60 p-2"><span className="text-xs text-muted-foreground">گویش پروتکل</span><span>{({ CLASSIC: 'کلاسیک (۱۶بایتی)', RESULT_DIRECT: 'کلاسیک بدون ACK', EXT: 'EXT (۱۲بایتی)', EXT_SECURE: 'رمزشده (رمز شبکه)', CLASSIC_SECURE: 'کلاسیک رمزشده', HTTP_JSON: 'API HTTP (نسل جدید)' } as Record<string, string>)[String(testResult.dialect)] ?? String(testResult.dialect)}</span></div>
                        ) : null}
                        {testResult.logCount != null ? (
                          <div className="flex justify-between md:block rounded-lg bg-muted/60 p-2"><span className="text-xs text-muted-foreground">ترددهای ذخیره‌شده روی دستگاه</span><span>{String(testResult.logCount)}</span></div>
                        ) : null}
                        {testResult.passwordFound ? (
                          <div className="flex justify-between md:block rounded-lg bg-muted/60 p-2"><span className="text-xs text-muted-foreground">رمز شبکه</span><span>تنظیم/یافت شد — مقدار نمایش داده نمی‌شود</span></div>
                        ) : null}
                        {testResult.serialMatch === false ? (
                          <div className="md:col-span-2 text-amber-600 text-xs leading-5 rounded-lg bg-amber-50 dark:bg-amber-950/30 p-2">این سریال با سریال ثبت‌شده در پرونده دستگاه یکی نیست — پیام‌های لحظه‌ای (پوش) با سریال پرونده مطابقت داده می‌شوند. پیشنهاد: سریال پرونده را اصلاح کنید.</div>
                        ) : null}
                      </div>
                      {testResult.note ? <div className="text-xs text-muted-foreground leading-5 rounded-lg bg-muted/40 p-2">{String(testResult.note)}</div> : null}
                    </>
                  ) : (
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 font-semibold text-red-600"><WifiOff className="h-4 w-4" /> ارتباط برقرار نشد</div>
                      <div className="text-sm">{String(testResult.error ?? '')}</div>
                      {testResult.detail ? <div dir="ltr" className="text-xs font-mono text-muted-foreground">{String(testResult.detail)}</div> : null}
                      {testResult.raw ? <pre dir="ltr" className="text-[10px] font-mono text-muted-foreground bg-muted rounded-lg p-2 overflow-auto max-h-40 leading-4">{String(testResult.raw)}</pre> : null}
                      <div className="text-xs text-muted-foreground leading-5 pt-1">راهنمایی: IP دستگاه را از منوی تنظیمات شبکه دستگاه بررسی کنید، مطمئن شوید سیستم و دستگاه در یک شبکه‌اند و پورتِ «ارتباط» دستگاه (مثلاً ۴۲۳۸ یا ۵۰۰۵) درست وارد شده است. اگر دستگاه رمز شبکه دارد، آن را در پرونده دستگاه (فیلد «رمز شبکه») وارد کنید — مدل‌های جدید NP فقط فرمان‌های رمزشده می‌پذیرند.</div>
                    </div>
                  )}
                </div>
              ) : (
                <pre className="text-xs bg-muted rounded-lg p-3 overflow-auto max-h-60" dir="ltr">{JSON.stringify(testResult, null, 2)}</pre>
              )}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardContent className="text-sm text-muted-foreground leading-7 p-4">
            <div className="font-semibold text-foreground mb-1">راهنمای اتصال دستگاه‌ها:</div>
            <div>• <b>دستگاه‌های نوین پرداز (NP756+، NP756، NP746، NP770 و…):</b> روی «دستگاه جدید» نوع را «نوین پرداز NP» بگذارید — پیش‌فرض FKAttend (SDK رسمی، پورت ۴۲۳۸) مسیر تأییدشدهٔ NP756+ است. <b>شماره سریال دستگاه</b> و <b>IP دستگاه</b> را وارد کنید، با <b>تست اتصال</b> ارتباط را بررسی کنید و با <b>دانلود ترددها</b> حافظهٔ دستگاه را بگیرید (دفعات بعدی خودکار از همان‌جا ادامه می‌یابد). اگر پروتکل SBXPC را انتخاب کنید، علاوه بر دانلود مستقیم، ترددها به‌صورت لحظه‌ای (پوش) هم دریافت می‌شوند: در منوی دستگاه ← تنظیمات ← ارتباط: آدرس سرور = IP همین سیستم و پورت ۵۰۰۵.</div>
            <div>• <b>ZKTeco و سازگارها:</b> IP و پورت ۴۳۷۰ دستگاه را وارد کنید و «تست اتصال» بزنید؛ ترددها با «همگام‌سازی» دریافت می‌شوند.</div>
            <div>• <b>سایر برندها (FK، SBX، Hysoon و…):</b> از خروجی Excel/CSV دستگاه استفاده کنید و از تب «ورود داده از فایل» بارگذاری کنید.</div>
            <div>• برای مطابقت خودکار، «شناسه روی دستگاه» هر پرسنلی را در پرونده‌اش ثبت کنید یا کد پرسنلی را با شماره کارت/شناسه دستگاه یکی نگه دارید.</div>
          </CardContent>
        </Card>
      </TabsContent>

      {canImport && (
      <TabsContent value="import" className="space-y-4">
        <Card>
          <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><Upload className="h-4 w-4 text-primary" /> ورود داده از فایل Excel / CSV</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="flex gap-2">
              <Button variant={importMode === 'punches' ? 'default' : 'outline'} onClick={() => setImportMode('punches')}>ترددها (خروجی دستگاه)</Button>
              <Button variant={importMode === 'personnel' ? 'default' : 'outline'} onClick={() => setImportMode('personnel')}>پرسنل</Button>
            </div>
            <div className="text-sm text-muted-foreground leading-7">
              {importMode === 'punches' ? (
                <>ستون‌های قابل تشخیص: <b>کد / uid</b> (کد پرسنلی یا شناسه دستگاه)، <b>تاریخ</b> + <b>ساعت</b> یا <b>datetime</b>، و اختیاری <b>ورود/خروج</b>.<br />مثال ردیف: <span dir="ltr" className="font-mono text-xs">1001, 2025-11-01, 08:03</span></>
              ) : (
                <>ستون‌های قابل تشخیص: <b>کد پرسنلی</b>، <b>نام و نام خانوادگی</b>، <b>کد ملی</b>، <b>موبایل</b></>
              )}
            </div>
            <input type="file" accept=".xlsx,.xls,.csv" className="w-full text-sm border rounded-lg p-4 cursor-pointer"
              onChange={(e) => e.target.files?.[0] && doImport(e.target.files[0])} disabled={importing} />
            {importing && <div className="flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" /> در حال پردازش…</div>}
          </CardContent>
        </Card>
      </TabsContent>
      )}

      {canLogs && (
      <TabsContent value="logs" className="space-y-4">
        <Card>
          <CardContent className="p-0">
            <div className="max-h-[70vh] overflow-auto">
              <Table>
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow>
                    <SortableHead label="زمان" sortKey="createdAt" sortState={logsSort} onHeaderClick={onLogsHeaderClick} />
                    <SortableHead label="سطح" sortKey="level" sortState={logsSort} onHeaderClick={onLogsHeaderClick} />
                    <SortableHead label="پیام" sortKey="message" sortState={logsSort} onHeaderClick={onLogsHeaderClick} />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sortedLogs.map((l) => (
                    <TableRow key={l.id}>
                      <TableCell className="text-xs whitespace-nowrap" dir="ltr">{faDigits(l.createdAt.slice(0, 10))} · {faTime(l.createdAt)}</TableCell>
                      <TableCell className={`text-xs font-semibold ${LEVEL_COLOR[l.level] ?? ''}`}>{l.level}</TableCell>
                      <TableCell className="text-sm">{l.message}</TableCell>
                    </TableRow>
                  ))}
                  {sortedLogs.length === 0 && <TableRow><TableCell colSpan={3} className="text-center text-muted-foreground py-10">رکوردی نیست</TableCell></TableRow>}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      </TabsContent>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        {/* device-form fix: wider dialog, FIXED header/footer, ONLY the body scrolls
            (grid-rows auto/minmax(0,1fr)/auto + min-h-0). Height never exceeds the
            viewport; width fills up to 48rem (56rem on lg), clamped to the screen
            at every step (calc(100vw-2rem)) and capped on the smallest screens
            (base max-w-[calc(100%-2rem)] — explicit here so the file does not rely
            on the ui/dialog.tsx default carrying it).
            Phase 3, item 11 archaeology: the dialog became responsive in 92d4dbc7
            (shipped in v1.7.0); the reported «فرم بیش از حد عریض» matches the
            v1.6.0-era artifact (max-w-2xl, uncapped → horizontal scroll on narrow
            windows). Byte-verified: the [min(…] classes are intact at HEAD. */}
        <DialogContent
          dir="rtl"
          className="p-0 gap-0 grid-rows-[auto_minmax(0,1fr)_auto] max-h-[calc(100dvh-4rem)] max-w-[calc(100%-2rem)] sm:max-w-[min(48rem,calc(100vw-2rem))] lg:max-w-[min(56rem,calc(100vw-2rem))]"
        >
          <DialogHeader className="px-5 pt-4 pb-3 border-b text-right sm:text-right shrink-0">
            <DialogTitle>{editing ? 'ویرایش دستگاه' : 'ثبت دستگاه جدید'}</DialogTitle>
            <p className="text-xs font-normal text-muted-foreground leading-5">
              {editing ? 'واقعیت‌های دستگاه و تنظیمات دریافت — سرویس‌ها و فایل‌ها را خود نرم‌افزار مدیریت می‌کند.' : 'فقط واقعیت‌های خودِ دستگاه را وارد می‌کنید؛ سرویس‌ها، فایل‌ها و توکن‌ها را خود نرم‌افزار مدیریت می‌کند.'}
            </p>
          </DialogHeader>
          <div className="px-5 py-4 min-h-0 overflow-y-auto overscroll-contain space-y-5">

            {/* ─── بخش ۱: شناسنامهٔ دستگاه ─── */}
            <section className="space-y-3">
              <SectionTitle>شناسنامهٔ دستگاه</SectionTitle>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>نوع دستگاه *</Label>
                  {/* device-form fix: type/protocolFamily/port are harmonized by ONE
                      pure module — the old handler changed the port without syncing
                      the family (NP+FKATTEND could end up on port 5005). */}
                  <Select value={form.type} onValueChange={(v) => setForm({ ...form, ...harmonizeTypeSelection(v === 'ZKTECO' ? 'ZKTECO' : 'NOVIN_NP', form.protocolFamily) })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="NOVIN_NP">نوین پرداز NP (NP756+، NP746 و…) — SDK رسمی یا پوش</SelectItem>
                      <SelectItem value="ZKTECO">ZKTeco و سازگارها — اتصال نرم‌افزار به دستگاه (TCP/UDP)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5"><Label>نام *</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="مثلاً دستگاه ورودی اصلی" /></div>
                <div className="space-y-1.5"><Label>موقعیت نصب</Label><Input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder="مثلاً ورودی ساختمان" /></div>
              </div>
              <div className="space-y-1.5">
                <Label>شماره سریال دستگاه {form.type === 'NOVIN_NP' ? '*' : '(اختیاری)'}</Label>
                <Input dir="ltr" className="font-mono" value={form.serialNumber} onChange={(e) => setForm({ ...form, serialNumber: e.target.value })} placeholder="7561202505176" />
                {form.type === 'NOVIN_NP' && (
                  <div className="text-xs text-muted-foreground leading-5">پیام‌های دستگاه با این سریال مطابقت داده می‌شوند — بدون سریال درست، دستگاه متصل نمی‌شود (مثل نرم‌افزار اصلی). سریال روی برچسب دستگاه یا در منوی «گزارش اطلاعات» دستگاه موجود است؛ با «تست اتصال» سریال واقعی از خود دستگاه خوانده می‌شود.</div>
                )}
              </div>
              <div className="flex items-center gap-2"><Switch id="dev-en" checked={form.enabled} onCheckedChange={(v) => setForm({ ...form, enabled: v })} /><Label htmlFor="dev-en">دستگاه فعال است</Label></div>
            </section>

            {/* ─── بخش ۲: اتصال به دستگاه ─── */}
            {form.type === 'NOVIN_NP' ? (
              <section className="space-y-3">
                <SectionTitle>اتصال به دستگاه</SectionTitle>
                <div className="space-y-1.5">
                  <Label>پروتکل ارتباطی (SDK) *</Label>
                  <Select value={form.protocolFamily} onValueChange={(v) => setForm({ ...form, ...harmonizeProtocolSelection(isNpProtocolFamily(v) ? v : 'FKATTEND') })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="FKATTEND">FKAttend — SDK رسمی FK623 نوین‌پرداز · مسیر تأییدشدهٔ NP756+ (پیشنهادی)</SelectItem>
                      <SelectItem value="SBXPC">SBXPC — پروتکل باینری مستقیم · مسیر قدیمی، کاملاً پشتیبانی‌شده</SelectItem>
                    </SelectContent>
                  </Select>
                  <div className="text-xs text-muted-foreground leading-5">پروتکل را صریح انتخاب می‌کنید (از روی پورت حدس زده نمی‌شود)؛ با تغییر آن پورت فقط پیشنهاد می‌شود و آزادانه قابل تغییر است. این انتخاب چیزی روی خود دستگاه عوض نمی‌کند.</div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="space-y-1.5 sm:col-span-2"><Label>IP دستگاه</Label><Input dir="ltr" value={form.ipAddress} onChange={(e) => setForm({ ...form, ipAddress: e.target.value })} placeholder="192.168.1.201" /></div>
                  <div className="space-y-1.5"><Label>پورت</Label><Input type="number" dir="ltr" value={form.port} onChange={(e) => setForm({ ...form, port: Number(e.target.value) })} placeholder="4238" /></div>
                </div>
                <div className="text-xs text-muted-foreground leading-5">IP همان آدرس دستگاه در شبکهٔ شماست و فقط برای «تست اتصال» و «دانلود مستقیم ترددها» لازم است. پورت باید با پورتِ «ارتباط» در منوی تنظیمات دستگاه یکی باشد: <b>۴۲۳۸</b> برای FKAttend و <b>۵۰۰۵</b> برای SBXPC.</div>
                <div className="space-y-1.5">
                  <Label>رمز شبکه (اختیاری)</Label>
                  <Input type="number" dir="ltr" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder={editing ? 'خالی = بدون تغییر (رمز ذخیره‌شده حفظ می‌شود)' : 'خالی = رمزهای رایج خودکار امتحان می‌شود'} />
                  <div className="text-xs text-muted-foreground leading-5">مدل‌های جدید NP فقط فرمان‌های رمزشده می‌پذیرند؛ کلید رمز از همین مقدار ساخته می‌شود (منوی دستگاه ← تنظیمات ← ارتباط ← رمز شبکه). اگر خالی بگذارید، «تست اتصال» رمزهای رایج را خودکار امتحان می‌کند. مقدار رمز هرگز نمایش داده یا در لاگ‌ها ثبت نمی‌شود.</div>
                </div>
                {form.protocolFamily === 'FKATTEND' && (
                  <div className="text-xs leading-6 rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30 p-2.5 text-emerald-800 dark:text-emerald-300">
                    <b>FKAttend — مسیر تأییدشدهٔ NP756+:</b> ترددها مستقیم از حافظهٔ دستگاه روی پورت ۴۲۳۸ دانلود می‌شود؛ سرویس ارتباط را خود نرم‌افزار به‌صورت خودکار اجرا و در صورت نیاز راه‌اندازی مجدد می‌کند. دریافت لحظه‌ای (Push) در این مسیر وجود ندارد؛ برای نزدیک‌شدن به لحظه‌ای، «دریافت شبه‌بی‌درنگ» (Polling) را در بخش پایین فعال کنید.
                  </div>
                )}
                {form.protocolFamily === 'SBXPC' && (
                  <div className="text-xs leading-6 rounded-lg bg-muted/60 p-2.5 text-muted-foreground">
                    <b>SBXPC — مسیر قدیمی، حفظ‌شده:</b> دریافت به دو روش کار می‌کند: <b>پوش لحظه‌ای</b> — دستگاه خودش به سرور وصل می‌شود؛ در منوی دستگاه ← تنظیمات ← ارتباط، «آدرس سرور» را IP همین سیستم و پورت را ۵۰۰۵ بگذارید. و <b>دانلود مستقیم</b> — با IP و پورت همین فرم، ترددهای ذخیره‌شدهٔ حافظهٔ دستگاه دریافت می‌شود (دفات بعدی از همان‌جا ادامه می‌یابد).
                  </div>
                )}
                {form.protocolFamily === 'FKATTEND' && (
                  <Collapsible className="rounded-lg border bg-muted/30">
                    <CollapsibleTrigger className="w-full flex items-center justify-between px-3 py-2 text-xs font-semibold text-muted-foreground">
                      تنظیمات پیشرفتهٔ SDK (پیش‌فرض‌ها برای NP756+ مناسب است)
                      <span className="text-[10px]">نمایش / پنهان</span>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="p-3 pt-0 space-y-2">
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        <div className="space-y-1.5"><Label>مهلت اتصال (ms)</Label><Input type="number" dir="ltr" value={form.connTimeoutMs} onChange={(e) => setForm({ ...form, connTimeoutMs: Number(e.target.value) })} /></div>
                        <div className="space-y-1.5"><Label>شمارهٔ دستگاه SDK</Label><Input type="number" dir="ltr" value={form.machineNumber} onChange={(e) => setForm({ ...form, machineNumber: Number(e.target.value) })} /></div>
                        <div className="space-y-1.5 col-span-2 sm:col-span-1"><Label>License SDK</Label><Input type="number" dir="ltr" value={form.sdkLicense} onChange={(e) => setForm({ ...form, sdkLicense: Number(e.target.value) })} /></div>
                      </div>
                      <div className="text-[10px] text-muted-foreground leading-4">سرویس ارتباط دستگاه به‌صورت خودکار و پنهان توسط خود نرم‌افزار اجرا و مدیریت می‌شود — روی دستگاه فقط عملیات خواندن انجام می‌شود.</div>
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </section>
            ) : (
              <section className="space-y-3">
                <SectionTitle>اتصال به دستگاه</SectionTitle>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="space-y-1.5 sm:col-span-1"><Label>IP</Label><Input dir="ltr" value={form.ipAddress} onChange={(e) => setForm({ ...form, ipAddress: e.target.value })} placeholder="192.168.1.201" /></div>
                  <div className="space-y-1.5"><Label>پورت</Label><Input type="number" dir="ltr" value={form.port} onChange={(e) => setForm({ ...form, port: Number(e.target.value) })} placeholder="4370" /></div>
                  <div className="space-y-1.5">
                    <Label>پروتکل</Label>
                    <Select value={form.protocol} onValueChange={(v) => setForm({ ...form, protocol: v })}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent><SelectItem value="TCP">TCP (پیش‌فرض)</SelectItem><SelectItem value="UDP">UDP</SelectItem></SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="text-xs text-muted-foreground leading-5">ZKTeco به‌صورت پیش‌فرض روی پورت ۴۳۷۰ و با TCP پاسخ می‌دهد؛ «تست اتصال» را بزنید تا از ارتباط مطمئن شوید.</div>
              </section>
            )}

            {/* ─── بخش ۳: دریافت خودکار ترددها ─── */}
            <section className="space-y-3 rounded-lg border p-3">
              <SectionTitle>دریافت خودکار ترددها</SectionTitle>
              <div className="flex items-center gap-2"><Switch id="dev-auto" checked={form.autoSync} onCheckedChange={(v) => setForm({ ...form, autoSync: v })} /><Label htmlFor="dev-auto">فعال — دریافت خودکار (زمان‌بندی در سرور)</Label></div>
              {form.autoSync && (
                <div className="space-y-1.5">
                  <Label>فاصلهٔ دریافت (دقیقه)</Label>
                  <Input type="number" dir="ltr" value={form.syncIntervalMin} onChange={(e) => setForm({ ...form, syncIntervalMin: Number(e.target.value) })} placeholder="۵ (پیشنهادی)" />
                  <div className="text-xs text-muted-foreground leading-5">زمان‌بندی در سرور انجام می‌شود (نه مرورگر) — با بستن مرورگر یا ری‌استارت سرور ادامه می‌یابد و از تنظیمات همین دستگاه خوانده می‌شود. بازهٔ مجاز: ۱ تا ۱۴۴۰ دقیقه.</div>
                </div>
              )}
              {form.type === 'NOVIN_NP' && (
                <div className="space-y-2 pt-1 border-t">
                  <div className="flex items-center gap-2"><Switch id="dev-rt" checked={form.rtEnabled} onCheckedChange={(v) => setForm({ ...form, rtEnabled: v })} /><Label htmlFor="dev-rt">دریافت شبه‌بی‌درنگ (Polling)</Label></div>
                  {form.rtEnabled && (
                    <div className="space-y-1.5">
                      <Label>فاصلهٔ Polling (ثانیه)</Label>
                      <Input type="number" dir="ltr" value={form.rtPollSec} onChange={(e) => setForm({ ...form, rtPollSec: Number(e.target.value) })} placeholder="۳۰ (پیشنهادی)" />
                      <div className="text-xs text-muted-foreground leading-5">هر بارِ Poll کل حافظهٔ دستگاه خوانده و فقط رکوردهای جدید (idempotent) ذخیره می‌شود — با تکرار دریافت، هیچ رکوردی دوباره ثبت نمی‌شود. این حالت <b>شبه‌بی‌درنگ</b> است (تأخیر تا حد فاصلهٔ Polling) — Polling است، نه Real Push واقعی؛ بازهٔ مجاز: ۱۵ تا ۶۰۰ ثانیه. برای دستگاه هم‌زمان با Scheduler معمولی تداخل ایجاد نمی‌کند (قفل هر دستگاه).</div>
                    </div>
                  )}
                </div>
              )}
              <div className="text-[10px] text-muted-foreground leading-4">خاموش کردن دریافت خودکار هیچ داده‌ای حذف نمی‌کند و «دانلود ترددها» دستی همیشه کار می‌کند.</div>
            </section>
          </div>
          <DialogFooter className="px-5 py-3 border-t bg-muted/30 shrink-0">
            <Button variant="outline" onClick={() => setOpen(false)}>انصراف</Button>
            <Button onClick={save}>{editing ? 'ذخیرهٔ تغییرات' : 'ثبت دستگاه'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>ورود سریع از فایل</DialogTitle></DialogHeader>
          <Select value={importMode} onValueChange={setImportMode}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="punches">ترددها</SelectItem><SelectItem value="personnel">پرسنل</SelectItem></SelectContent>
          </Select>
          <input type="file" accept=".xlsx,.xls,.csv" className="w-full text-sm border rounded-lg p-3"
            onChange={(e) => e.target.files?.[0] && doImport(e.target.files[0])} disabled={importing} />
          {importing && <div className="flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" /> در حال پردازش…</div>}
        </DialogContent>
      </Dialog>
    </Tabs>
  )
}

/* -------- Phase 3 stage 2: full download accounting (the 9 counters) -------- */
function SyncBreakdownCard({ r }: { r: Record<string, unknown> }) {
  const num = (k: string) => (typeof r[k] === 'number' ? faDigits(r[k] as number) : null)
  const announced = typeof r.announced === 'number' ? faDigits(r.announced as number) : null
  const abnormalEnd = r.abnormalEnd === true
  const mode = String(r.mode ?? 'HARDWARE')
  const rows: Array<[string, string | null]> = [
    ['۱. اعلام‌شده توسط دستگاه/SDK', announced ?? (mode === 'HARDWARE' ? 'این پروتکل عدد اعلام نمی‌دهد (FK623)' : '—')],
    ['۲. تحویل‌شده به برنامه', num('total')],
    ['۳. داخل بازهٔ انتخابی', num('imported')],
    ['۴. رکورد جدید ذخیره‌شده', num('created')],
    ['۵. تکراری (دینوپه)', num('skipped')],
    ['۶. خارج از بازهٔ انتخابی', num('outOfWindow')],
    ['۷. قرنطینه‌شده (نامعتبر)', num('rejected')],
    ['۸. بدون تطبیق پرسنل (نگه‌داشته)', num('unmatched')],
    ['۹. مهر زمانی غیرقابل‌خواندن', num('invalidTimestamps')],
  ]
  const valid = (typeof r.total === 'number' ? r.total : 0) - (typeof r.rejected === 'number' ? r.rejected : 0) - (typeof r.invalidTimestamps === 'number' ? r.invalidTimestamps : 0)
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-2 font-semibold">
        <Download className="h-4 w-4 text-primary" />
        گزارش دریافت ترددها (شمارش کامل)
        {mode === 'MOCK' ? <Badge variant="secondary" className="text-[10px]">آزمایشی — Mock</Badge> : null}
      </div>
      {abnormalEnd && (
        <div className="text-amber-600 text-xs leading-5 rounded-lg bg-amber-50 dark:bg-amber-950/30 p-2.5 border border-amber-200 dark:border-amber-800">
          ⚠️ خواندن حافظهٔ دستگاه <b>ناقص</b> تمام شد (کد پایانی {String(r.endCode ?? 'نامشخص')}). رکوردهای رسیده ذخیره شدند اما ممکن است رکوردهای دیگری در حافظهٔ دستگاه باقی مانده باشد — <b>همان بازه را یک بار دیگر دانلود کنید</b>؛ تکراری‌ها به‌صورت خودکار نادیده گرفته می‌شوند و چیزی از دست نمی‌رود.
        </div>
      )}
      {announced != null && typeof r.total === 'number' && (r.announced as number) > (r.total as number) && !abnormalEnd && (
        <div className="text-amber-600 text-xs leading-5 rounded-lg bg-amber-50 dark:bg-amber-950/30 p-2.5">
          دستگاه {announced} رکورد اعلام کرده بود اما {num('total')} رکورد تحویل شد — این اختلاف را به پشتیبانی گزارش کنید.
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between md:block rounded-lg bg-muted/60 p-2">
            <span className="text-xs text-muted-foreground">{label}</span>
            <span className="font-semibold">{value ?? '—'}</span>
          </div>
        ))}
      </div>
      <div className="text-[11px] text-muted-foreground leading-5">
        رکوردهای معتبر = تحویل‌شده منهای قرنطینه‌شده و غیرقابل‌خواندن = {faDigits(Math.max(0, valid))} · لبهٔ بازه (حد پایین): {r.cutoff ? String(r.cutoff).slice(0, 10) : '—'} · بوکمارک جدید: {r.newBookmark ? String(r.newBookmark).slice(0, 10) : '—'}
        <br />
        اگر با انتخاب بازهٔ بزرگ (مثلاً ۹۰ روز) تعداد کمی رکورد می‌رسد: این گزارش نشان می‌دهد مشکل از کجاست — اگر «اعلام‌شده» و «تحویل‌شده» خودش کوچک است، رکورد بیشتر در حافظهٔ دستگاه نیست (حافظهٔ دستگاه/سیاست نگهداری خود دستگاه)؛ اگر تحویل‌شده بزرگ ولی «داخل بازه» کوچک است، بازه/ساعت دستگاه را بررسی کنید؛ اگر جدید کوچک ولی تکراری بزرگ است، رکوردها از قبل ذخیره‌شده‌اند.
      </div>
    </div>
  )
}
