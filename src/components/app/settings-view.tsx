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
import { SessionUser, Bootstrap, api, Person, ROLE_FA, full_name, Role } from './types'
import { faDigits, jFormatFa } from './jalali-ui'
import { useToast } from '@/hooks/use-toast'
import { Save, Plus, Trash2, Loader2, Bell, Shield, Building, Percent, Database, HardDriveDownload, DatabaseBackup, AlertTriangle, Calendar, Globe, Pencil, Info, RefreshCw } from 'lucide-react'
import { JalaliDatePicker } from './jalali-ui'
import { categoryFa } from './calendar-ui'

interface Props { user: SessionUser; boot: Bootstrap; reloadBoot: () => void }

const RULE_FA: Record<string, string> = {
  ABSENT: 'اعلان غیبت روزانه',
  LATE: 'اعلان تأخیر',
  CHECKIN: 'اعلان هر ورود',
  LEAVE_REQUEST: 'اعلان درخواست مرخصی',
  OT_REQUEST: 'اعلان درخواست اضافه‌کاری',
}

export function SettingsView({ user, boot, reloadBoot }: Props) {
  return (
    <Tabs defaultValue="general" dir="rtl">
      <TabsList className="mb-4 flex-wrap">
        <TabsTrigger value="general">عمومی</TabsTrigger>
        <TabsTrigger value="notifications">اعلان‌های هوشمند</TabsTrigger>
        <TabsTrigger value="users">کاربران و نقش‌ها</TabsTrigger>
        <TabsTrigger value="audit">گزارش فعالیت</TabsTrigger>
        {user.role !== 'EMPLOYEE' && <TabsTrigger value="calendar">تقویم و تعطیلات</TabsTrigger>}
        {user.role === 'SUPER_ADMIN' && <TabsTrigger value="database">مدیریت دیتابیس</TabsTrigger>}
      </TabsList>
      <TabsContent value="general"><GeneralTab boot={boot} reloadBoot={reloadBoot} /></TabsContent>
      <TabsContent value="notifications"><RulesTab boot={boot} reloadBoot={reloadBoot} /></TabsContent>
      <TabsContent value="users"><UsersTab boot={boot} reloadBoot={reloadBoot} /></TabsContent>
      <TabsContent value="audit"><AuditTab /></TabsContent>
      {user.role !== 'EMPLOYEE' && <TabsContent value="calendar"><CalendarTab /></TabsContent>}
      {user.role === 'SUPER_ADMIN' && <TabsContent value="database"><DatabaseTab /></TabsContent>}
    </Tabs>
  )
}

/* -------- general -------- */
function GeneralTab({ boot, reloadBoot }: { boot: Bootstrap; reloadBoot: () => void }) {
  const [form, setForm] = useState({
    org_name: boot.settings?.org_name ?? '',
    ot_rate_normal: boot.settings?.ot_rate_normal ?? '1.4',
    ot_rate_friday: boot.settings?.ot_rate_friday ?? '1.6',
    ot_rate_holiday: boot.settings?.ot_rate_holiday ?? '2',
    // Phase 2 S3 (min_excess): overtime activation threshold (minutes) — gates
    // activation, never subtracted from the excess; server validates integer ≥ 0.
    ot_threshold_minutes: boot.settings?.ot_threshold_minutes ?? '30',
    sms_api_key: boot.settings?.sms_api_key ?? '',
    sms_sender: boot.settings?.sms_sender ?? '',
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

  const runSweep = async () => {
    try {
      const res = await api<{ checked: number; absents: number }>('/api/notifications', { method: 'POST' })
      toast({ title: 'بررسی غیبت انجام شد', description: `${faDigits(res.absents)} غیبت جدید از ${faDigits(res.checked)} نفر` })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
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

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><Bell className="h-4 w-4 text-primary" /> پیامک (کاوه‌نگار)</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1.5"><Label>کلید API</Label><Input dir="ltr" type="password" value={form.sms_api_key} onChange={(e) => setForm({ ...form, sms_api_key: e.target.value })} placeholder="اختیاری — برای ارسال پیامک" /></div>
          <div className="space-y-1.5"><Label>شماره فرستنده</Label><Input dir="ltr" value={form.sms_sender} onChange={(e) => setForm({ ...form, sms_sender: e.target.value })} /></div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base">عمليات خودکار</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">بررسی غیبت دیروز و ارسال اعلان به مدیران:</p>
          <Button variant="outline" onClick={runSweep} className="gap-1.5"><Bell className="h-4 w-4" /> اجرای بررسی غیبت</Button>
        </CardContent>
      </Card>

      <div className="md:col-span-2">
        <Button onClick={save} disabled={saving} className="gap-1.5">{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} ذخیره تنظیمات</Button>
      </div>
    </div>
  )
}

/* -------- notification rules -------- */
function RulesTab({ boot, reloadBoot }: { boot: Bootstrap; reloadBoot: () => void }) {
  const { toast } = useToast()
  const [rules, setRules] = useState(boot.rules)

  const update = async (id: string, patch: Record<string, unknown>) => {
    setRules(rules.map((r) => (r.id === id ? { ...r, ...patch } as typeof r : r)))
    try {
      await api('/api/notification-rules', { method: 'PUT', body: JSON.stringify({ id, ...patch }) })
    } catch {
      toast({ title: 'خطا در ذخیره', variant: 'destructive' })
      reloadBoot()
    }
  }

  return (
    <Card className="max-w-3xl">
      <CardHeader className="pb-3"><CardTitle className="text-base flex items-center gap-2"><Bell className="h-4 w-4 text-primary" /> قوانین اعلان هوشمند</CardTitle></CardHeader>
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
        <p className="text-xs text-muted-foreground pt-2">اعلان‌ها به صورت درون‌برنامه‌ای (زنگ بالا) ارسال می‌شوند و در داشبورد زنده قابل مشاهده‌اند.</p>
      </CardContent>
    </Card>
  )
}

/* -------- users -------- */
function UsersTab({ boot, reloadBoot }: { boot: Bootstrap; reloadBoot: () => void }) {
  const { toast } = useToast()
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [persons, setPersons] = useState<Person[]>([])
  const [form, setForm] = useState({ username: '', password: '', role: 'EMPLOYEE', fullName: '', personnelId: '' })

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
    await api('/api/users', { method: 'PUT', body: JSON.stringify({ id: u.id, active: !u.active }) })
    reloadBoot()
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
    <Card className="max-w-3xl">
      <CardHeader className="pb-3 flex flex-row items-center justify-between">
        <CardTitle className="text-base flex items-center gap-2"><Shield className="h-4 w-4 text-primary" /> کاربران و سطوح دسترسی</CardTitle>
        <Button size="sm" onClick={() => setOpen(true)} className="gap-1"><Plus className="h-4 w-4" /> کاربر جدید</Button>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow><TableHead>نام کاربری</TableHead><TableHead>نام</TableHead><TableHead>نقش</TableHead><TableHead>پرسنل متصل</TableHead><TableHead>فعال</TableHead><TableHead /></TableRow>
          </TableHeader>
          <TableBody>
            {boot.users.map((u) => (
              <TableRow key={u.id}>
                <TableCell dir="ltr" className="font-mono text-xs">{u.username}</TableCell>
                <TableCell className="text-sm">{u.fullName}</TableCell>
                <TableCell><Badge variant={u.role === 'SUPER_ADMIN' ? 'default' : 'secondary'} className="text-[11px]">{ROLE_FA[u.role as Role] ?? u.role}</Badge></TableCell>
                <TableCell className="text-xs text-muted-foreground">{persons.find((p) => p.id === u.personnelId) ? full_name(persons.find((p) => p.id === u.personnelId)) : '—'}</TableCell>
                <TableCell><Switch checked={u.active} onCheckedChange={() => toggleActive(u)} /></TableCell>
                <TableCell><Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => remove(u.id)}><Trash2 className="h-3.5 w-3.5" /></Button></TableCell>
              </TableRow>
            ))}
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
                  {(Object.keys(ROLE_FA) as Role[]).map((role) => <SelectItem key={role} value={role}>{ROLE_FA[role]}</SelectItem>)}
                </SelectContent>
              </Select>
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

  useEffect(() => {
    api<{ logs: typeof logs }>('/api/users').then((r) => setLogs(r.logs)).catch(() => {})
  }, [])

  const ACTION_FA: Record<string, string> = { PUNCH_CREATE: 'ثبت تردد', PUNCH_EDIT: 'ویرایش تردد', PUNCH_DELETE: 'حذف تردد' }

  return (
    <Card className="max-w-3xl">
      <CardHeader className="pb-3"><CardTitle className="text-base">گزارش فعالیت مدیران</CardTitle></CardHeader>
      <CardContent className="p-0">
        <div className="max-h-[60vh] overflow-auto">
          <Table>
            <TableHeader><TableRow><TableHead>زمان</TableHead><TableHead>عملیات</TableHead><TableHead>جزئیات</TableHead></TableRow></TableHeader>
            <TableBody>
              {logs.map((l) => (
                <TableRow key={l.id}>
                  <TableCell className="text-xs" dir="ltr">{faDigits(l.createdAt.replace('T', ' ').slice(0, 16))}</TableCell>
                  <TableCell className="text-sm">{ACTION_FA[l.action] ?? l.action}</TableCell>
                  <TableCell className="text-xs text-muted-foreground truncate max-w-60">{l.details ?? '—'}</TableCell>
                </TableRow>
              ))}
              {logs.length === 0 && <TableRow><TableCell colSpan={3} className="text-center text-muted-foreground py-8">رکوردی نیست</TableCell></TableRow>}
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
