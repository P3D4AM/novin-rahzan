'use client'

import { useEffect, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { SessionUser, Bootstrap, api, Person, full_name } from './types'
import { JalaliDatePicker, FA_MONTHS, faDigits, durationFa, gregKeyToJalali, jFormatFa } from './jalali-ui'
import { useTableSort, SortableHead } from './sort-utils'
import { useToast } from '@/hooks/use-toast'
import { Calculator, Loader2, Check, X, Undo2, Pencil, Lock, FileSpreadsheet, AlertTriangle, Info, Plus, RefreshCw, Printer, FilePen } from 'lucide-react'

/* ============================================================
 * v1.9.3 (§7) — payroll module: annual rules, per-person salary
 * profiles and payroll runs (periods & payslips). ADMIN+ only —
 * the API enforces the same boundary; salary data never reaches
 * lower roles.
 * ============================================================ */

const YEARS = [1403, 1404, 1405, 1406, 1407]

/** Persian grouping for money/number cells (ریال و اعداد بزرگ). */
function rial(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : Number(n).toLocaleString('fa-IR')
}

const RULE_STATUS_FA: Record<string, string> = { DRAFT: 'پیشنهادی', APPROVED: 'تأییدشده', REJECTED: 'ردشده' }
const RULE_STATUS_COLOR: Record<string, string> = {
  DRAFT: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  APPROVED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  REJECTED: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
}

function unitLabelFa(unit: string): string {
  if (unit.startsWith('rial')) return 'ریال'
  if (unit === 'multiplier') return 'ضریب'
  if (unit === 'percent') return 'درصد'
  if (unit === 'days') return 'روز'
  if (unit === 'hours') return 'ساعت'
  if (unit === 'structure') return 'ساختار'
  return unit
}

const CONTRACT_FA: Record<string, string> = { FULL_TIME: 'تمام‌وقت', PART_TIME: 'پاره‌وقت', TEMP: 'موقت', CONTRACTOR: 'پیمانی' }
const INSURANCE_FA: Record<string, string> = { INSURED: 'بیمه‌دار', NOT_INSURED: 'بدون بیمه', EXEMPT: 'معاف' }
const TAX_FA: Record<string, string> = { TAXABLE: 'مشمول', EXEMPT: 'معاف' }
const PAYMENT_FA: Record<string, string> = { BANK: 'بانکی', CASH: 'نقدی', CHEQUE: 'چک' }
const OT_METHOD_FA: Record<string, string> = { FIXED_HOURLY: 'مبلغ ثابت ساعتی', WAGE_MULTIPLIER: 'ضریب مزد ساعتی', LEGAL: 'نرخ قانونی' }

interface RuleRegistryDef { key: string; fa: string; unit: string; category: string; hint?: string }
interface YearRuleRow {
  id: string; jYear: number; key: string; value: number | null; unit: string
  valueJson?: string | null; source?: string | null; status: string; note?: string | null
  fetchedAt?: string | null; editedAt?: string | null
}

export function PayrollView({ user }: { boot: Bootstrap; user: SessionUser; reloadBoot: () => void }) {
  return (
    <Tabs defaultValue="rules" dir="rtl">
      <TabsList className="mb-4 flex-wrap">
        <TabsTrigger value="rules">قوانین سالانه</TabsTrigger>
        <TabsTrigger value="profiles">پروفایل حقوقی پرسنل</TabsTrigger>
        <TabsTrigger value="runs">دوره‌ها و فیش‌ها</TabsTrigger>
      </TabsList>
      <TabsContent value="rules"><RulesTab /></TabsContent>
      <TabsContent value="profiles"><ProfilesTab /></TabsContent>
      <TabsContent value="runs"><RunsTab user={user} /></TabsContent>
    </Tabs>
  )
}

/* ---------------- Tab 1: annual rules (قوانین سالانه) ---------------- */
function RulesTab() {
  const { toast } = useToast()
  const [jYear, setJYear] = useState(1405)
  const [registry, setRegistry] = useState<RuleRegistryDef[]>([])
  const [rules, setRules] = useState<YearRuleRow[]>([])
  const [loading, setLoading] = useState(false)
  const [seeding, setSeeding] = useState(false)
  // edit dialog (upsert → always DRAFT until approved)
  const [editing, setEditing] = useState<RuleRegistryDef | null>(null)
  const [form, setForm] = useState({ value: '', source: '', note: '' })
  const [saving, setSaving] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      const res = await api<{ registry: RuleRegistryDef[]; rules: YearRuleRow[] }>(`/api/payroll/rules?jYear=${jYear}`)
      setRegistry(res.registry)
      setRules(res.rules)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [jYear])

  // one row per registry key (+ stored keys outside the registry), with the
  // year's stored rule attached (rule === none → «نامشخص»)
  const rows = registry.map((def) => ({ def, rule: rules.find((r) => r.key === def.key) ?? null }))
  for (const r of rules) {
    if (!registry.some((d) => d.key === r.key)) rows.push({ def: { key: r.key, fa: r.key, unit: r.unit, category: 'other' }, rule: r })
  }
  const { sorted, sortState, onHeaderClick } = useTableSort(rows, {
    key: (r) => r.def.key,
    fa: (r) => r.def.fa,
    status: (r) => r.rule?.status ?? '',
  }, 'fa', 'asc')

  const openEdit = (def: RuleRegistryDef, rule: YearRuleRow | null) => {
    setEditing(def)
    setForm({ value: rule?.value === null || rule?.value === undefined ? '' : String(rule.value), source: rule?.source ?? '', note: rule?.note ?? '' })
  }

  const save = async () => {
    if (!editing) return
    setSaving(true)
    try {
      await api('/api/payroll/rules', {
        method: 'POST',
        body: JSON.stringify({
          jYear, key: editing.key,
          value: form.value.trim() === '' ? null : Number(form.value),
          source: form.source.trim() || null,
          note: form.note.trim() || null,
        }),
      })
      setEditing(null)
      load()
      toast({ title: 'ذخیره شد', description: 'مقدار با وضعیت «پیشنهادی» ثبت شد — پیش از استفاده در محاسبات باید تأیید شود.' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const setStatus = async (id: string, action: 'approve' | 'reject' | 'revert') => {
    try {
      await api('/api/payroll/rules', { method: 'PUT', body: JSON.stringify({ id, action }) })
      load()
      toast({ title: action === 'approve' ? 'تأیید شد' : action === 'reject' ? 'رد شد' : 'به پیشنهادی بازگشت' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const seed = async () => {
    setSeeding(true)
    try {
      const r = await api<{ created: string[]; existing: string[] }>('/api/payroll/rules', {
        method: 'POST', body: JSON.stringify({ action: 'seed', jYear }),
      })
      load()
      toast({
        title: `درج مقادیر پیشنهادی سال ${faDigits(jYear)}`,
        description: `${faDigits(r.created.length)} قانون جدید درج شد${r.existing.length ? ` · ${faDigits(r.existing.length)} قانون از قبل موجود بود و دست نخورد` : ''} — همه پیشنهادی‌اند و پیش از استفاده باید تأیید شوند.`,
      })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSeeding(false) }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={String(jYear)} onValueChange={(v) => setJYear(Number(v))}>
          <SelectTrigger className="w-28"><SelectValue /></SelectTrigger>
          <SelectContent>{YEARS.map((y) => <SelectItem key={y} value={String(y)}>{faDigits(y)}</SelectItem>)}</SelectContent>
        </Select>
        <Button variant="outline" onClick={load} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></Button>
        <Button onClick={seed} disabled={seeding} className="gap-1.5">
          {seeding ? <Loader2 className="h-4 w-4 animate-spin" /> : null} درج مقادیر پیشنهادی این سال از منابع
        </Button>
      </div>

      <div className="rounded-lg border bg-muted/40 p-3 text-xs leading-6 text-muted-foreground flex items-start gap-2">
        <Info className="h-4 w-4 mt-0.5 shrink-0 text-primary" />
        <span>هیچ رقم قانونی بدون تأیید مدیر در محاسبات استفاده نمی‌شود. منابع هر مقدار در ستون منبع قابل مشاهده است.</span>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="max-h-[65vh] overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  <SortableHead label="عنوان" sortKey="fa" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <TableHead>مقدار</TableHead>
                  <SortableHead label="وضعیت" sortKey="status" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <TableHead className="hidden md:table-cell">منبع</TableHead>
                  <TableHead className="hidden lg:table-cell">آخرین اصلاح</TableHead>
                  <TableHead>عملیات</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.map(({ def, rule }) => (
                  <TableRow key={def.key}>
                    <TableCell className="text-sm font-medium">
                      <span title={def.hint ?? def.key}>{def.fa}</span>
                      {def.hint && <div className="text-[10px] text-muted-foreground mt-0.5 max-w-48 truncate">{def.hint}</div>}
                    </TableCell>
                    <TableCell className="text-sm whitespace-nowrap">
                      {rule == null || rule.value == null ? (
                        <Badge variant="secondary">نامشخص</Badge>
                      ) : (
                        <span>{rial(rule.value)} <span className="text-[10px] text-muted-foreground">{unitLabelFa(rule.unit || def.unit)}</span></span>
                      )}
                    </TableCell>
                    <TableCell>
                      <span className={`px-2 py-0.5 rounded-full text-[11px] ${RULE_STATUS_COLOR[rule?.status ?? ''] ?? 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300'}`}>
                        {RULE_STATUS_FA[rule?.status ?? ''] ?? 'ثبت نشده'}
                      </span>
                    </TableCell>
                    <TableCell className="hidden md:table-cell max-w-40 truncate text-xs text-muted-foreground" title={rule?.source ?? ''}>
                      {!rule?.source ? '—' : rule.source.startsWith('http')
                        ? <a href={rule.source} target="_blank" rel="noreferrer" className="underline decoration-dotted" title={rule.source}>{rule.source}</a>
                        : rule.source}
                    </TableCell>
                    <TableCell className="hidden lg:table-cell text-xs text-muted-foreground" dir="ltr">{rule?.editedAt ? jFormatFa(rule.editedAt) : '—'}</TableCell>
                    <TableCell onClick={(e) => e.stopPropagation()}>
                      <div className="flex gap-1">
                        <Button variant="ghost" size="icon" className="h-7 w-7" title="ویرایش مقدار" onClick={() => openEdit(def, rule)}><Pencil className="h-3.5 w-3.5" /></Button>
                        {rule && rule.status !== 'APPROVED' && (
                          <Button variant="ghost" size="icon" className="h-7 w-7 text-emerald-600" title="تأیید" onClick={() => setStatus(rule.id, 'approve')}><Check className="h-4 w-4" /></Button>
                        )}
                        {rule && rule.status !== 'REJECTED' && (
                          <Button variant="ghost" size="icon" className="h-7 w-7 text-red-600" title="رد" onClick={() => setStatus(rule.id, 'reject')}><X className="h-4 w-4" /></Button>
                        )}
                        {rule && rule.status !== 'DRAFT' && (
                          <Button variant="ghost" size="icon" className="h-7 w-7" title="بازگشت به پیشنهادی" onClick={() => setStatus(rule.id, 'revert')}><Undo2 className="h-4 w-4" /></Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {sorted.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-10">قانونی ثبت نشده است</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader><DialogTitle>ویرایش قانون — {editing?.fa}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>مقدار (خالی = نامشخص)</Label>
              <Input dir="ltr" type="number" step="any" min="0" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} placeholder="مثلاً 541850" />
            </div>
            <div className="space-y-1.5">
              <Label>منبع (URL یا مرجع)</Label>
              <Input dir="ltr" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} placeholder="https://…" />
            </div>
            <div className="space-y-1.5">
              <Label>توضیح</Label>
              <Textarea rows={2} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
            </div>
            <p className="text-xs text-muted-foreground">ذخیره، مقدار را با وضعیت «پیشنهادی» ثبت می‌کند و تا تأیید مدیر در محاسبات استفاده نمی‌شود.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>انصراف</Button>
            <Button onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/* ---------------- Tab 2: salary profiles (پروفایل حقوقی پرسنل) ---------------- */
interface SalaryProfileRow {
  id: string; personnelId: string; effectiveFrom: string; effectiveTo: string | null
  contractType: string; baseSalaryMonthly: number; dailyWage: number | null
  housingAllowance: number; foodAllowance: number; childAllowance: number; childCount: number
  baseSeniority: number; otherAllowancesJson: string | null; otherDeductionsJson: string | null
  insuranceStatus: string; taxStatus: string; paymentMethod: string; bankAccount: string | null
  otPayMethod: string | null; otFixedHourly: number | null; otWageMultiplier: number | null
  note: string | null; changedBy: string | null
}

const blankProfileForm = () => ({
  effectiveFrom: '', contractType: 'FULL_TIME', baseSalaryMonthly: '', dailyWage: '',
  housingAllowance: '', foodAllowance: '', childAllowance: '', childCount: '', baseSeniority: '',
  insuranceStatus: 'INSURED', taxStatus: 'TAXABLE', paymentMethod: 'BANK', bankAccount: '',
  otPayMethod: '', otFixedHourly: '', otWageMultiplier: '',
  otherAllowances: '', otherDeductions: '', note: '',
})

function ProfilesTab() {
  const { toast } = useToast()
  const [persons, setPersons] = useState<Person[]>([])
  const [personnelId, setPersonnelId] = useState('')
  const [profiles, setProfiles] = useState<SalaryProfileRow[]>([])
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<SalaryProfileRow | null>(null)
  const [form, setForm] = useState(blankProfileForm)
  const [saving, setSaving] = useState(false)

  useEffect(() => { api<{ personnel: Person[] }>('/api/personnel').then((r) => setPersons(r.personnel)).catch(() => {}) }, [])

  const load = async () => {
    if (!personnelId) { setProfiles([]); return }
    setLoading(true)
    try {
      const res = await api<{ profiles: SalaryProfileRow[] }>(`/api/payroll/profiles?personnelId=${personnelId}`)
      setProfiles(res.profiles)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [personnelId])

  const { sorted, sortState, onHeaderClick } = useTableSort(profiles, {
    from: (p) => new Date(p.effectiveFrom).getTime(),
    to: (p) => (p.effectiveTo ? new Date(p.effectiveTo).getTime() : null),
    contract: (p) => CONTRACT_FA[p.contractType] ?? p.contractType,
    base: (p) => p.baseSalaryMonthly,
  }, 'from', 'desc')

  const openNew = () => {
    setEditing(null)
    setForm(blankProfileForm())
    setOpen(true)
  }
  const openEdit = (p: SalaryProfileRow) => {
    setEditing(p)
    setForm({
      ...blankProfileForm(),
      effectiveFrom: p.effectiveFrom.slice(0, 10),
      contractType: p.contractType,
      baseSalaryMonthly: String(p.baseSalaryMonthly ?? ''),
      dailyWage: p.dailyWage == null ? '' : String(p.dailyWage),
      housingAllowance: String(p.housingAllowance ?? ''),
      foodAllowance: String(p.foodAllowance ?? ''),
      childAllowance: String(p.childAllowance ?? ''),
      childCount: String(p.childCount ?? ''),
      baseSeniority: String(p.baseSeniority ?? ''),
      insuranceStatus: p.insuranceStatus, taxStatus: p.taxStatus, paymentMethod: p.paymentMethod,
      bankAccount: p.bankAccount ?? '',
      otPayMethod: p.otPayMethod ?? '',
      otFixedHourly: p.otFixedHourly == null ? '' : String(p.otFixedHourly),
      otWageMultiplier: p.otWageMultiplier == null ? '' : String(p.otWageMultiplier),
      otherAllowances: p.otherAllowancesJson ?? '',
      otherDeductions: p.otherDeductionsJson ?? '',
      note: p.note ?? '',
    })
    setOpen(true)
  }

  const save = async () => {
    if (!personnelId) { toast({ title: 'ابتدا پرسنل را انتخاب کنید', variant: 'destructive' }); return }
    if (!editing && !form.effectiveFrom) { toast({ title: 'تاریخ اعتبار الزامی است', variant: 'destructive' }); return }
    // client-side JSON sanity (the API requires a JSON array)
    for (const [label, raw] of [['سایر مزایا', form.otherAllowances], ['سایر کسورات', form.otherDeductions]] as const) {
      if (raw.trim()) {
        try {
          if (!Array.isArray(JSON.parse(raw))) throw new Error('not array')
        } catch {
          toast({ title: `ساختار JSON ${label} نامعتبر است`, description: 'مثال: [{"key":"x","label":"شرح","amount":100000}]', variant: 'destructive' })
          return
        }
      }
    }
    setSaving(true)
    try {
      const num = (s: string) => Number(s || 0)
      const body: Record<string, unknown> = {
        contractType: form.contractType,
        baseSalaryMonthly: num(form.baseSalaryMonthly),
        dailyWage: form.dailyWage.trim() === '' ? null : Number(form.dailyWage),
        housingAllowance: num(form.housingAllowance),
        foodAllowance: num(form.foodAllowance),
        childAllowance: num(form.childAllowance),
        childCount: num(form.childCount),
        baseSeniority: num(form.baseSeniority),
        insuranceStatus: form.insuranceStatus,
        taxStatus: form.taxStatus,
        paymentMethod: form.paymentMethod,
        bankAccount: form.bankAccount.trim() || null,
        // '' = شرکت (no override); sending null clears an existing override
        otPayMethod: form.otPayMethod || null,
        ...(form.otPayMethod === 'FIXED_HOURLY' && form.otFixedHourly.trim() ? { otFixedHourly: Number(form.otFixedHourly) } : {}),
        ...(form.otPayMethod === 'WAGE_MULTIPLIER' && form.otWageMultiplier.trim() ? { otWageMultiplier: Number(form.otWageMultiplier) } : {}),
        otherAllowancesJson: form.otherAllowances.trim() || null,
        otherDeductionsJson: form.otherDeductions.trim() || null,
        note: form.note.trim() || null,
      }
      if (editing) {
        await api('/api/payroll/profiles', { method: 'PUT', body: JSON.stringify({ id: editing.id, ...body }) })
      } else {
        await api('/api/payroll/profiles', { method: 'POST', body: JSON.stringify({ personnelId, effectiveFrom: form.effectiveFrom, ...body }) })
      }
      setOpen(false)
      load()
      toast({ title: editing ? 'پروفایل ویرایش شد' : 'پروفایل جدید ثبت شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={personnelId || 'none'} onValueChange={(v) => setPersonnelId(v === 'none' ? '' : v)}>
          <SelectTrigger className="w-64"><SelectValue placeholder="انتخاب پرسنل…" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="none">— انتخاب پرسنل —</SelectItem>
            {persons.map((p) => <SelectItem key={p.id} value={p.id}>{full_name(p)} ({p.personnelCode})</SelectItem>)}
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={load} disabled={loading || !personnelId}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></Button>
        <Button onClick={openNew} disabled={!personnelId} className="gap-1.5"><Plus className="h-4 w-4" /> ثبت پروفایل جدید</Button>
      </div>

      {!personnelId && (
        <Card><CardContent className="text-center text-muted-foreground py-10 text-sm">برای مشاهده یا ثبت پروفایل حقوقی، ابتدا پرسنل را انتخاب کنید.</CardContent></Card>
      )}

      {personnelId && (
        <Card>
          <CardContent className="p-0">
            <div className="max-h-[60vh] overflow-auto">
              <Table>
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow>
                    <SortableHead label="اعتبار از" sortKey="from" sortState={sortState} onHeaderClick={onHeaderClick} />
                    <SortableHead label="تا" sortKey="to" sortState={sortState} onHeaderClick={onHeaderClick} />
                    <SortableHead label="نوع قرارداد" sortKey="contract" sortState={sortState} onHeaderClick={onHeaderClick} />
                    <SortableHead label="حقوق پایه" sortKey="base" sortState={sortState} onHeaderClick={onHeaderClick} />
                    <TableHead className="hidden md:table-cell">وضعیت بیمه/مالیات</TableHead>
                    <TableHead className="hidden lg:table-cell">تغییردهنده</TableHead>
                    <TableHead>عملیات</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sorted.map((p) => (
                    <TableRow key={p.id} className={p.effectiveTo === null ? 'bg-emerald-50 dark:bg-emerald-950/30' : ''}>
                      <TableCell className="text-xs" dir="ltr">{gregKeyToJalali(p.effectiveFrom.slice(0, 10))}</TableCell>
                      <TableCell>{p.effectiveTo === null ? <Badge variant="secondary">اکنون</Badge> : <span className="text-xs" dir="ltr">{gregKeyToJalali(p.effectiveTo.slice(0, 10))}</span>}</TableCell>
                      <TableCell className="text-sm">{CONTRACT_FA[p.contractType] ?? p.contractType}</TableCell>
                      <TableCell className="text-sm whitespace-nowrap">{rial(p.baseSalaryMonthly)} <span className="text-[10px] text-muted-foreground">ریال</span></TableCell>
                      <TableCell className="hidden md:table-cell text-xs">{INSURANCE_FA[p.insuranceStatus] ?? p.insuranceStatus} / {TAX_FA[p.taxStatus] ?? p.taxStatus}</TableCell>
                      <TableCell className="hidden lg:table-cell text-xs text-muted-foreground">{p.changedBy ?? '—'}</TableCell>
                      <TableCell>
                        {p.effectiveTo === null
                          ? <Button variant="ghost" size="sm" className="h-7 gap-1" onClick={() => openEdit(p)}><Pencil className="h-3.5 w-3.5" /> ویرایش</Button>
                          : <span className="text-xs text-muted-foreground">—</span>}
                      </TableCell>
                    </TableRow>
                  ))}
                  {sorted.length === 0 && <TableRow><TableCell colSpan={7} className="text-center text-muted-foreground py-10">پروفایلی ثبت نشده است</TableCell></TableRow>}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent dir="rtl" className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle>{editing ? 'ویرایش پروفایل حقوقی جاری' : 'ثبت پروفایل حقوقی جدید'}</DialogTitle></DialogHeader>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>تاریخ اعتبار *</Label>
              <JalaliDatePicker value={form.effectiveFrom} onChange={(v) => setForm({ ...form, effectiveFrom: v })} placeholder="از این تاریخ" />
              {editing && <p className="text-[10px] text-muted-foreground">تاریخ اعتبار در ویرایش تغییر نمی‌کند.</p>}
            </div>
            <div className="space-y-1.5">
              <Label>نوع قرارداد</Label>
              <Select value={form.contractType} onValueChange={(v) => setForm({ ...form, contractType: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{Object.entries(CONTRACT_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5"><Label>حقوق پایه ماهانه (ریال) *</Label><Input dir="ltr" type="number" min="0" value={form.baseSalaryMonthly} onChange={(e) => setForm({ ...form, baseSalaryMonthly: e.target.value })} /></div>
            <div className="space-y-1.5"><Label>مزد روزانه (اختیاری — خالی = محاسبه از ماهانه)</Label><Input dir="ltr" type="number" min="0" value={form.dailyWage} onChange={(e) => setForm({ ...form, dailyWage: e.target.value })} /></div>
            <div className="space-y-1.5"><Label>حق مسکن (ریال)</Label><Input dir="ltr" type="number" min="0" value={form.housingAllowance} onChange={(e) => setForm({ ...form, housingAllowance: e.target.value })} /></div>
            <div className="space-y-1.5"><Label>بن کارگری (ریال)</Label><Input dir="ltr" type="number" min="0" value={form.foodAllowance} onChange={(e) => setForm({ ...form, foodAllowance: e.target.value })} /></div>
            <div className="space-y-1.5"><Label>حق اولاد به‌ازای هر فرزند (ریال)</Label><Input dir="ltr" type="number" min="0" value={form.childAllowance} onChange={(e) => setForm({ ...form, childAllowance: e.target.value })} /></div>
            <div className="space-y-1.5"><Label>تعداد فرزندان مشمول</Label><Input dir="ltr" type="number" min="0" value={form.childCount} onChange={(e) => setForm({ ...form, childCount: e.target.value })} /></div>
            <div className="space-y-1.5"><Label>پایه سنوات (ریال)</Label><Input dir="ltr" type="number" min="0" value={form.baseSeniority} onChange={(e) => setForm({ ...form, baseSeniority: e.target.value })} /></div>
            <div className="space-y-1.5">
              <Label>وضعیت بیمه</Label>
              <Select value={form.insuranceStatus} onValueChange={(v) => setForm({ ...form, insuranceStatus: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{Object.entries(INSURANCE_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>وضعیت مالیات</Label>
              <Select value={form.taxStatus} onValueChange={(v) => setForm({ ...form, taxStatus: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{Object.entries(TAX_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>روش پرداخت</Label>
              <Select value={form.paymentMethod} onValueChange={(v) => setForm({ ...form, paymentMethod: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{Object.entries(PAYMENT_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5"><Label>شماره حساب</Label><Input dir="ltr" value={form.bankAccount} onChange={(e) => setForm({ ...form, bankAccount: e.target.value })} /></div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>روش اضافه‌کاری</Label>
              <Select value={form.otPayMethod || 'default'} onValueChange={(v) => setForm({ ...form, otPayMethod: v === 'default' ? '' : v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">پیش‌فرض شرکت</SelectItem>
                  {Object.entries(OT_METHOD_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                </SelectContent>
              </Select>
              {form.otPayMethod === 'FIXED_HOURLY' && (
                <div className="space-y-1.5 pt-2"><Label className="text-xs">مبلغ ثابت هر ساعت اضافه‌کاری (ریال)</Label><Input dir="ltr" type="number" min="0" value={form.otFixedHourly} onChange={(e) => setForm({ ...form, otFixedHourly: e.target.value })} /></div>
              )}
              {form.otPayMethod === 'WAGE_MULTIPLIER' && (
                <div className="space-y-1.5 pt-2"><Label className="text-xs">ضریب روی مزد ساعتی</Label><Input dir="ltr" type="number" step="0.1" min="0.1" value={form.otWageMultiplier} onChange={(e) => setForm({ ...form, otWageMultiplier: e.target.value })} /></div>
              )}
            </div>
            <div className="space-y-1.5"><Label>سایر مزایا (JSON)</Label><Textarea dir="ltr" rows={2} value={form.otherAllowances} onChange={(e) => setForm({ ...form, otherAllowances: e.target.value })} placeholder='اختیاری — JSON مثل [{"key":"x","label":"شرح","amount":100000}]' /></div>
            <div className="space-y-1.5"><Label>سایر کسورات (JSON)</Label><Textarea dir="ltr" rows={2} value={form.otherDeductions} onChange={(e) => setForm({ ...form, otherDeductions: e.target.value })} placeholder='اختیاری — JSON مثل [{"key":"x","label":"قسط","amount":50000}]' /></div>
            <div className="space-y-1.5 sm:col-span-2"><Label>توضیح</Label><Textarea rows={2} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>انصراف</Button>
            <Button onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/* ---------------- Tab 3: runs & payslips (دوره‌ها و فیش‌ها) ---------------- */
interface RunSummary {
  id: string; jYear: number; jMonth: number; status: string; lineCount: number
  totalGross: number; totalDeductions: number; totalNet: number; adjustedCount: number
  finalizedAt?: string | null; finalizedBy?: string | null
}

interface PayrollLineRow {
  id: string; personnelId: string; workedMinutes: number; presentDays: number; absentDays: number
  leaveDaysAnnual: number; leaveDaysSick: number; leaveDaysUnpaid: number; missionDays: number
  lateMinutes: number; earlyMinutes: number; overtimeMinutes: number; holidayOvertimeMinutes: number; nightMinutes: number
  earningsJson: string; deductionsJson: string; grossEarnings: number; totalDeductions: number; netPay: number
  adjusted: boolean; adjustmentReason: string | null; amendedFromLineId: string | null; warningsJson: string | null
  salaryProfileId: string | null
  personnel: { personnelCode: string; firstName: string; lastName: string; department?: { name: string } | null }
}

interface RunDetail { id: string; jYear: number; jMonth: number; status: string; lines: PayrollLineRow[] }

interface PayLineItem { key: string; label: string; formula: string; amount: number }

function parseLineItems(s: string | null | undefined): PayLineItem[] {
  try {
    const v = JSON.parse(s ?? '[]')
    return Array.isArray(v) ? (v as PayLineItem[]) : []
  } catch {
    return []
  }
}

function lineWarnings(l: PayrollLineRow): string[] {
  try {
    const v = JSON.parse(l.warningsJson ?? '[]')
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

const periodFa = (jy: number, jm: number) => faDigits(`${jy}/${String(jm).padStart(2, '0')}`)

function RunsTab({ user }: { user: SessionUser }) {
  const { toast } = useToast()
  const isAdmin = user.role === 'ADMIN' || user.role === 'SUPER_ADMIN'
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [run, setRun] = useState<RunDetail | null>(null)
  const [runLoading, setRunLoading] = useState(false)
  // compute-new dialog
  const [calcOpen, setCalcOpen] = useState(false)
  const [calcBusy, setCalcBusy] = useState(false)
  const [calcForm, setCalcForm] = useState({ jYear: 1405, jMonth: 1 })
  // finalize confirm dialog
  const [finalizeOpen, setFinalizeOpen] = useState(false)
  const [finalizeBusy, setFinalizeBusy] = useState(false)
  // payslip + adjust dialogs
  const [slip, setSlip] = useState<PayrollLineRow | null>(null)
  const [adjustOpen, setAdjustOpen] = useState(false)
  const [adjustForm, setAdjustForm] = useState({ kind: 'earning', label: '', amount: '', reason: '' })
  const [adjustBusy, setAdjustBusy] = useState(false)

  const loadRuns = async () => {
    setLoading(true)
    try {
      const res = await api<{ runs: RunSummary[] }>('/api/payroll/runs')
      setRuns(res.runs)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setLoading(false) }
  }
  useEffect(() => { loadRuns() }, [])

  const loadRun = async (id: string | null) => {
    setSelectedRunId(id)
    setRun(null)
    if (!id) return
    setRunLoading(true)
    try {
      const res = await api<{ run: RunDetail }>(`/api/payroll/runs?id=${id}`)
      setRun(res.run)
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setRunLoading(false) }
  }

  const { sorted, sortState, onHeaderClick } = useTableSort(runs, {
    period: (r) => r.jYear * 12 + r.jMonth,
    status: (r) => r.status,
    lineCount: (r) => r.lineCount,
    gross: (r) => r.totalGross,
    deductions: (r) => r.totalDeductions,
    net: (r) => r.totalNet,
  }, 'period', 'desc')

  const computeRun = async (jYear: number, jMonth: number) => {
    setCalcBusy(true)
    setSlip(null)
    try {
      const res = await api<{ runId: string; lines: number; skippedNoProfile: string[]; warnings: string[] }>('/api/payroll/runs', {
        method: 'POST', body: JSON.stringify({ jYear, jMonth }),
      })
      setCalcOpen(false)
      await loadRuns()
      await loadRun(res.runId)
      const parts = [`${faDigits(res.lines)} فیش محاسبه شد`]
      if (res.skippedNoProfile.length) parts.push(`پرسنل بدون پروفایل حقوقی: ${faDigits(res.skippedNoProfile.length)}`)
      if (res.warnings.length) parts.push(res.warnings.join(' '))
      toast({ title: 'دوره محاسبه شد', description: parts.join(' — ') })
    } catch (err) {
      toast({ title: 'خطا در محاسبه دوره', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setCalcBusy(false) }
  }

  const finalize = async () => {
    if (!run) return
    setFinalizeBusy(true)
    try {
      await api('/api/payroll/runs', { method: 'PUT', body: JSON.stringify({ id: run.id, action: 'finalize' }) })
      setFinalizeOpen(false)
      await loadRuns()
      await loadRun(run.id)
      toast({ title: 'دوره نهایی شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setFinalizeBusy(false) }
  }

  /** re-fetch the open run; keeps an OPEN payslip dialog in sync too. */
  const refreshRun = async () => {
    if (!run) return
    const res = await api<{ run: RunDetail }>(`/api/payroll/runs?id=${run.id}`)
    setRun(res.run)
    setSlip((s) => (s ? res.run.lines.find((l) => l.id === s.id) ?? s : s))
    await loadRuns()
  }

  const saveAdjust = async () => {
    if (!slip) return
    if (!adjustForm.label.trim() || !adjustForm.reason.trim() || !adjustForm.amount.trim()) {
      toast({ title: 'عنوان، مبلغ و دلیل اصلاح الزامی است', variant: 'destructive' })
      return
    }
    setAdjustBusy(true)
    try {
      await api('/api/payroll/runs', {
        method: 'PUT',
        body: JSON.stringify({
          action: 'adjust', lineId: slip.id, kind: adjustForm.kind, key: 'manual',
          label: adjustForm.label.trim(), amount: Number(adjustForm.amount), reason: adjustForm.reason.trim(),
        }),
      })
      setAdjustOpen(false)
      setAdjustForm({ kind: 'earning', label: '', amount: '', reason: '' })
      await refreshRun()
      toast({ title: 'اصلاح دستی ثبت شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setAdjustBusy(false) }
  }

  const amendLine = async (lineId: string) => {
    try {
      await api('/api/payroll/runs', { method: 'PUT', body: JSON.stringify({ action: 'amend', lineId }) })
      setSlip(null)
      if (run) await loadRun(run.id)
      await loadRuns()
      toast({ title: 'اصلاحیه صادر شد', description: 'فیش اصلاحی با قوانین و پروفایل فعلی بازمحاسبه و به دوره اضافه شد.' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const lineSort = useTableSort(run?.lines ?? [], {
    code: (l) => l.personnel.personnelCode,
    name: (l) => `${l.personnel.lastName} ${l.personnel.firstName}`,
    department: (l) => l.personnel.department?.name ?? '',
    present: (l) => l.presentDays,
    absent: (l) => l.absentDays,
    sick: (l) => l.leaveDaysSick,
    ot: (l) => l.overtimeMinutes + l.holidayOvertimeMinutes,
    gross: (l) => l.grossEarnings,
    deductions: (l) => l.totalDeductions,
    net: (l) => l.netPay,
  }, 'code', 'asc')

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => { setCalcForm({ jYear: 1405, jMonth: 1 }); setCalcOpen(true) }} className="gap-1.5">
          <Calculator className="h-4 w-4" /> محاسبه دورهٔ جدید
        </Button>
        <Button variant="outline" onClick={loadRuns} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></Button>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="max-h-72 overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  <SortableHead label="دوره" sortKey="period" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="وضعیت" sortKey="status" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="تعداد فیش" sortKey="lineCount" sortState={sortState} onHeaderClick={onHeaderClick} align="center" />
                  <SortableHead label="جمع مزایا" sortKey="gross" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="جمع کسور" sortKey="deductions" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="خالص پرداختی" sortKey="net" sortState={sortState} onHeaderClick={onHeaderClick} />
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.map((r) => (
                  <TableRow key={r.id} className={`cursor-pointer ${selectedRunId === r.id ? 'bg-accent/50' : ''}`} onClick={() => loadRun(r.id)}>
                    <TableCell className="font-medium text-sm" dir="ltr">{periodFa(r.jYear, r.jMonth)}</TableCell>
                    <TableCell>
                      <span className={`px-2 py-0.5 rounded-full text-[11px] ${r.status === 'FINALIZED' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'}`}>
                        {r.status === 'FINALIZED' ? 'نهایی‌شده' : 'در پیش‌نویس'}
                      </span>
                    </TableCell>
                    <TableCell className="text-sm text-center">{faDigits(r.lineCount)}</TableCell>
                    <TableCell className="text-sm whitespace-nowrap">{rial(r.totalGross)} <span className="text-[10px] text-muted-foreground">ریال</span></TableCell>
                    <TableCell className="text-sm whitespace-nowrap">{rial(r.totalDeductions)} <span className="text-[10px] text-muted-foreground">ریال</span></TableCell>
                    <TableCell className="text-sm font-medium whitespace-nowrap">{rial(r.totalNet)} <span className="text-[10px] text-muted-foreground">ریال</span></TableCell>
                  </TableRow>
                ))}
                {sorted.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-10">دوره‌ای محاسبه نشده است</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {/* ---- run detail ---- */}
      {selectedRunId && (
        runLoading ? (
          <div className="flex items-center justify-center py-10 text-muted-foreground text-sm gap-2"><Loader2 className="h-4 w-4 animate-spin" /> در حال بارگذاری دوره…</div>
        ) : run ? (
          <Card>
            <CardContent className="p-4 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary" dir="ltr">{periodFa(run.jYear, run.jMonth)}</Badge>
                <span className={`px-2 py-0.5 rounded-full text-[11px] ${run.status === 'FINALIZED' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'}`}>
                  {run.status === 'FINALIZED' ? 'نهایی‌شده' : 'در پیش‌نویس'}
                </span>
                <div className="flex-1" />
                <Button variant="outline" size="sm" className="gap-1.5" disabled={run.status === 'FINALIZED'} onClick={() => computeRun(run.jYear, run.jMonth)}>
                  <RefreshCw className="h-4 w-4" /> بازمحاسبه
                </Button>
                <Button size="sm" className="gap-1.5" disabled={run.status === 'FINALIZED'} onClick={() => setFinalizeOpen(true)}>
                  <Lock className="h-4 w-4" /> نهایی‌سازی دوره
                </Button>
                <a href={`/api/payroll/export?runId=${run.id}`} title="خروجی Excel">
                  <Button variant="outline" size="sm" className="gap-1.5"><FileSpreadsheet className="h-4 w-4" /> خروجی Excel</Button>
                </a>
              </div>

              <div className="overflow-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <SortableHead label="کد" sortKey="code" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} />
                      <SortableHead label="نام" sortKey="name" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} />
                      <TableHead className="hidden md:table-cell">دپارتمان</TableHead>
                      <SortableHead label="روز حضور" sortKey="present" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} align="center" />
                      <SortableHead label="روز غیبت" sortKey="absent" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} align="center" />
                      <SortableHead label="مرخصی استعلاجی" sortKey="sick" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} align="center" />
                      <SortableHead label="دقیقه اضافه‌کاری" sortKey="ot" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} />
                      <SortableHead label="جمع مزایا" sortKey="gross" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} />
                      <SortableHead label="جمع کسور" sortKey="deductions" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} />
                      <SortableHead label="خالص" sortKey="net" sortState={lineSort.sortState} onHeaderClick={lineSort.onHeaderClick} />
                      <TableHead>نشان‌ها</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {lineSort.sorted.map((l) => {
                      const warns = lineWarnings(l)
                      return (
                        <TableRow key={l.id} className="cursor-pointer" onClick={() => setSlip(l)}>
                          <TableCell dir="ltr" className="font-mono text-xs">{l.personnel.personnelCode}</TableCell>
                          <TableCell className="font-medium text-sm">{full_name(l.personnel)}</TableCell>
                          <TableCell className="hidden md:table-cell text-xs text-muted-foreground">{l.personnel.department?.name ?? '—'}</TableCell>
                          <TableCell className="text-sm text-center">{faDigits(l.presentDays)}</TableCell>
                          <TableCell className="text-sm text-center">{l.absentDays ? faDigits(l.absentDays) : '—'}</TableCell>
                          <TableCell className="text-sm text-center">{l.leaveDaysSick ? faDigits(l.leaveDaysSick) : '—'}</TableCell>
                          <TableCell className="text-sm">{durationFa(l.overtimeMinutes + l.holidayOvertimeMinutes)}</TableCell>
                          <TableCell className="text-sm whitespace-nowrap">{rial(l.grossEarnings)}</TableCell>
                          <TableCell className="text-sm whitespace-nowrap">{rial(l.totalDeductions)}</TableCell>
                          <TableCell className="text-sm font-medium whitespace-nowrap">{rial(l.netPay)}</TableCell>
                          <TableCell>
                            <div className="flex items-center gap-1 flex-wrap">
                              {l.adjusted && <Badge variant="outline" className="text-[10px]">اصلاح‌شده</Badge>}
                              {l.amendedFromLineId && <Badge variant="outline" className="text-[10px] text-amber-700 dark:text-amber-300">اصلاحیه</Badge>}
                              {warns.length > 0 && (
                                <span title={warns.join(' | ')} className="inline-flex">
                                  <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                                </span>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                    {lineSort.sorted.length === 0 && <TableRow><TableCell colSpan={11} className="text-center text-muted-foreground py-10">فیشی در این دوره نیست</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        ) : null
      )}

      {/* ---- compute-new dialog ---- */}
      <Dialog open={calcOpen} onOpenChange={setCalcOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>محاسبه دورهٔ جدید</DialogTitle></DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>سال</Label>
              <Select value={String(calcForm.jYear)} onValueChange={(v) => setCalcForm({ ...calcForm, jYear: Number(v) })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{YEARS.map((y) => <SelectItem key={y} value={String(y)}>{faDigits(y)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>ماه</Label>
              <Select value={String(calcForm.jMonth)} onValueChange={(v) => setCalcForm({ ...calcForm, jMonth: Number(v) })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{FA_MONTHS.map((m, i) => <SelectItem key={m} value={String(i + 1)}>{m}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">فیش همهٔ پرسنلِ دارای پروفایل حقوقی برای این دوره محاسبه می‌شود؛ دورهٔ نهایی‌شده بازمحاسبه نمی‌شود.</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCalcOpen(false)}>انصراف</Button>
            <Button onClick={() => computeRun(calcForm.jYear, calcForm.jMonth)} disabled={calcBusy}>{calcBusy && <Loader2 className="h-4 w-4 animate-spin" />} محاسبه</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---- finalize confirm ---- */}
      <Dialog open={finalizeOpen} onOpenChange={setFinalizeOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>نهایی‌سازی دوره</DialogTitle></DialogHeader>
          <p className="text-sm leading-6">پس از نهایی‌سازی، دوره قفل می‌شود و تغییرات فقط از مسیر اصلاحیه ممکن است.</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFinalizeOpen(false)}>انصراف</Button>
            <Button onClick={finalize} disabled={finalizeBusy} className="gap-1.5">{finalizeBusy && <Loader2 className="h-4 w-4 animate-spin" />} <Lock className="h-4 w-4" /> نهایی‌سازی</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---- payslip dialog ---- */}
      <Dialog open={!!slip} onOpenChange={(o) => !o && setSlip(null)}>
        <DialogContent dir="rtl" className="max-w-2xl max-h-[90vh] overflow-y-auto">
          {slip && (() => {
            const earnings = parseLineItems(slip.earningsJson)
            const deductions = parseLineItems(slip.deductionsJson)
            const warns = lineWarnings(slip)
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="flex flex-wrap items-center gap-2">
                    فیش حقوقی — {full_name(slip.personnel)}
                    <Badge variant="secondary" className="text-[10px]" dir="ltr">{slip.personnel.personnelCode}</Badge>
                    {run && <Badge variant="secondary" className="text-[10px]" dir="ltr">{periodFa(run.jYear, run.jMonth)}</Badge>}
                    {slip.adjusted && <Badge variant="outline" className="text-[10px]">اصلاح‌شده</Badge>}
                    {slip.amendedFromLineId && <Badge variant="outline" className="text-[10px] text-amber-700 dark:text-amber-300">اصلاحیه</Badge>}
                  </DialogTitle>
                </DialogHeader>
                <div className="space-y-3 text-sm">
                  {warns.length > 0 && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/40 p-2 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-1.5">
                      <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                      <span>{warns.join(' | ')}</span>
                    </div>
                  )}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                    <div className="rounded-md bg-muted/50 p-2">روز حضور: <b>{faDigits(slip.presentDays)}</b></div>
                    <div className="rounded-md bg-muted/50 p-2">روز غیبت: <b>{faDigits(slip.absentDays)}</b></div>
                    <div className="rounded-md bg-muted/50 p-2">اضافه‌کاری: <b>{durationFa(slip.overtimeMinutes + slip.holidayOvertimeMinutes)}</b></div>
                    <div className="rounded-md bg-muted/50 p-2">شب‌کاری: <b>{durationFa(slip.nightMinutes)}</b></div>
                  </div>
                  <div>
                    <div className="font-semibold text-xs mb-1">مزایا</div>
                    <Table>
                      <TableHeader><TableRow><TableHead>ردیف</TableHead><TableHead>فرمول</TableHead><TableHead>مبلغ</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {earnings.map((e, i) => (
                          <TableRow key={`${e.key}-${i}`}>
                            <TableCell className="text-xs">{e.label}</TableCell>
                            <TableCell className="text-[11px] text-muted-foreground max-w-52">{e.formula}</TableCell>
                            <TableCell className="text-xs whitespace-nowrap" dir="ltr">{rial(e.amount)}</TableCell>
                          </TableRow>
                        ))}
                        <TableRow><TableCell className="text-xs font-medium">جمع مزایا</TableCell><TableCell /><TableCell className="text-xs font-medium whitespace-nowrap" dir="ltr">{rial(slip.grossEarnings)}</TableCell></TableRow>
                      </TableBody>
                    </Table>
                  </div>
                  <div>
                    <div className="font-semibold text-xs mb-1">کسورات</div>
                    <Table>
                      <TableHeader><TableRow><TableHead>ردیف</TableHead><TableHead>فرمول</TableHead><TableHead>مبلغ</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {deductions.map((d, i) => (
                          <TableRow key={`${d.key}-${i}`}>
                            <TableCell className="text-xs">{d.label}</TableCell>
                            <TableCell className="text-[11px] text-muted-foreground max-w-52">{d.formula}</TableCell>
                            <TableCell className="text-xs whitespace-nowrap" dir="ltr">{rial(d.amount)}</TableCell>
                          </TableRow>
                        ))}
                        <TableRow><TableCell className="text-xs font-medium">جمع کسورات</TableCell><TableCell /><TableCell className="text-xs font-medium whitespace-nowrap" dir="ltr">{rial(slip.totalDeductions)}</TableCell></TableRow>
                      </TableBody>
                    </Table>
                  </div>
                  <div className="rounded-md bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 p-2.5 flex items-center justify-between">
                    <span className="font-medium">خالص پرداختی</span>
                    <span className="font-bold" dir="ltr">{rial(slip.netPay)} ریال</span>
                  </div>
                </div>
                <DialogFooter className="flex-wrap gap-2">
                  <Button variant="outline" onClick={() => window.print()} className="gap-1.5"><Printer className="h-4 w-4" /> چاپ فیش</Button>
                  {isAdmin && (
                    <Button variant="outline" onClick={() => { setAdjustForm({ kind: 'earning', label: '', amount: '', reason: '' }); setAdjustOpen(true) }} className="gap-1.5">
                      <FilePen className="h-4 w-4" /> اصلاح دستی
                    </Button>
                  )}
                  {run?.status === 'FINALIZED' && (
                    <Button onClick={() => amendLine(slip.id)} className="gap-1.5"><FileSpreadsheet className="h-4 w-4" /> اصلاحیه</Button>
                  )}
                </DialogFooter>
              </>
            )
          })()}
        </DialogContent>
      </Dialog>

      {/* ---- manual adjust dialog ---- */}
      <Dialog open={adjustOpen} onOpenChange={setAdjustOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>اصلاح دستی فیش</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>نوع</Label>
              <Select value={adjustForm.kind} onValueChange={(v) => setAdjustForm({ ...adjustForm, kind: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="earning">مزایا (افزودن)</SelectItem>
                  <SelectItem value="deduction">کسورات (کم کردن)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5"><Label>عنوان *</Label><Input value={adjustForm.label} onChange={(e) => setAdjustForm({ ...adjustForm, label: e.target.value })} placeholder="مثلاً پاداش / قسط" /></div>
            <div className="space-y-1.5"><Label>مبلغ (ریال) *</Label><Input dir="ltr" type="number" min="0" value={adjustForm.amount} onChange={(e) => setAdjustForm({ ...adjustForm, amount: e.target.value })} /></div>
            <div className="space-y-1.5"><Label>دلیل (الزامی — در AuditLog ثبت می‌شود) *</Label><Textarea rows={2} value={adjustForm.reason} onChange={(e) => setAdjustForm({ ...adjustForm, reason: e.target.value })} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdjustOpen(false)}>انصراف</Button>
            <Button onClick={saveAdjust} disabled={adjustBusy}>{adjustBusy && <Loader2 className="h-4 w-4 animate-spin" />} ثبت اصلاح</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
