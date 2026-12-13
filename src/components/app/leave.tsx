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
import { Switch } from '@/components/ui/switch'
import { SessionUser, Bootstrap, api, LeaveRequestT, Person, full_name, hasPerm } from './types'
import { JalaliDatePicker, TimeInput, faDigits, durationFa, faTime, gregKeyToJalali } from './jalali-ui'
import { useTableSort, SortableHead } from './sort-utils'
import { tehranTodayMarker, markerKey, tehranWallClockStringToInstant } from '@/lib/time'
import { useToast } from '@/hooks/use-toast'
import { Plus, Check, X, Trash2, Loader2, Palmtree, FileUp, Stethoscope, ListPlus } from 'lucide-react'

interface Props { user: SessionUser; boot: Bootstrap; reloadBoot: () => void }

/* v1.9.3 (10): sick-leave certificate / compensation status labels */
const CERT_STATUS_FA: Record<string, string> = {
  NONE: 'بدون گواهی', SUBMITTED: 'ارائه‌شده', VERIFIED: 'تأییدشده', REJECTED: 'ردشده',
}
const CERT_STATUS_COLOR: Record<string, string> = {
  NONE: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
  SUBMITTED: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  VERIFIED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  REJECTED: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
}
const COMP_STATUS_FA: Record<string, string> = {
  UNKNOWN: 'نامشخص',
  PENDING_SOCIAL_SECURITY: 'در انتظار تأمین اجتماعی',
  APPROVED_SOCIAL_SECURITY: 'تأیید تأمین اجتماعی',
  REJECTED_SOCIAL_SECURITY: 'رد تأمین اجتماعی',
  PAID_BY_EMPLOYER: 'پرداخت توسط کارفرما',
}

/** Per-row certificate upload (sick leaves only) — raw multipart fetch (the
 * api() helper is JSON-only). APPROVER+/ADMIN rows or the owner's PENDING row. */
function CertUploadButton({ leaveRequestId, onDone }: { leaveRequestId: string; onDone: () => void }) {
  const { toast } = useToast()
  const [busy, setBusy] = useState(false)
  const upload = async (f: File) => {
    setBusy(true)
    try {
      const fd = new FormData()
      fd.append('leaveRequestId', leaveRequestId)
      fd.append('file', f)
      const res = await fetch('/api/leave/certificate', { method: 'POST', body: fd, credentials: 'include' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error((data as { error?: string }).error || 'خطا در بارگذاری گواهی')
      toast({ title: 'گواهی پزشکی بارگذاری شد' })
      onDone()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBusy(false) }
  }
  return (
    <label title="بارگذاری گواهی پزشکی (تصویر یا PDF)" className="inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-accent cursor-pointer">
      <input
        type="file"
        accept="image/*,application/pdf"
        className="hidden"
        onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.currentTarget.value = '' }}
      />
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileUp className="h-4 w-4" />}
    </label>
  )
}

export function LeaveView({ user, boot, reloadBoot }: Props) {
  const [items, setItems] = useState<LeaveRequestT[]>([])
  const [status, setStatus] = useState('all')
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [persons, setPersons] = useState<Person[]>([])
  // v1.10.0 (§2): server-driven permission gating (API re-checks everything)
  const canDecide = hasPerm(boot.access, 'leave.approve')
  const canCreateAny = hasPerm(boot.access, 'leave.create_any')
  const canSeeAll = hasPerm(boot.access, 'leave.view_all')
  const canDeleteAny = hasPerm(boot.access, 'leave.delete')
  const isAdmin = canCreateAny || canDeleteAny
  const isEmployee = !canSeeAll && !canCreateAny // own-requests-only UX copy
  void user
  const { toast } = useToast()

  const [form, setForm] = useState({ personId: '', leaveTypeId: '', kind: 'DAILY', date: '', time: '08:00', endDate: '', endTime: '16:00', reason: '', certNumber: '', certDate: '' })
  // v1.9.3 (10): sick-leave certificate/compensation status dialog (ADMIN)
  const [sickRow, setSickRow] = useState<LeaveRequestT | null>(null)
  const [sickForm, setSickForm] = useState({ certificateStatus: 'NONE', sickCompensationStatus: 'UNKNOWN' })
  const [sickBusy, setSickBusy] = useState(false)
  // ADMIN leave-types manager dialog
  const [typesOpen, setTypesOpen] = useState(false)

  const selType = boot.leaveTypes.find((t) => t.id === form.leaveTypeId)
  const isSickType = !!selType?.isSick

  useEffect(() => { api<{ personnel: Person[] }>('/api/personnel').then((r) => setPersons(r.personnel)).catch(() => {}) }, [])

  const load = async () => {
    const mine = canSeeAll ? '' : '&mine=1' // API also enforces this server-side
    const res = await api<{ items: LeaveRequestT[] }>(`/api/leave/requests?status=${status === 'all' ? '' : status}${mine}`)
    setItems(res.items)
  }
  useEffect(() => { load()   }, [status])

  // v1.9.3 (§2): client-side smart sorting on both tables
  const { sorted, sortState, onHeaderClick } = useTableSort(items, {
    person: (r) => `${r.person?.lastName ?? ''} ${r.person?.firstName ?? ''}`,
    type: (r) => r.leaveType?.name ?? '',
    range: (r) => new Date(r.startDateTime).getTime(),
    duration: (r) => r.durationMinutes,
    status: (r) => r.status,
  })

  const openNew = () => {
    setForm({
      personId: user.personId ?? '', leaveTypeId: boot.leaveTypes[0]?.id ?? '', kind: 'DAILY',
      date: '', time: '08:00', endDate: '', endTime: '16:00', reason: '', certNumber: '', certDate: '',
    })
    setOpen(true)
  }

  const submit = async () => {
    if (!form.leaveTypeId || !form.date) { toast({ title: 'نوع و تاریخ شروع الزامی است', variant: 'destructive' }); return }
    setSaving(true)
    try {
      const isHourly = form.kind === 'HOURLY'
      // v1.6.0 (phase 1 stage 4): Tehran wall-clock instants (was browser-local new Date)
      const start = tehranWallClockStringToInstant(`${form.date} ${isHourly ? form.time : '08:00'}`)
      const end = isHourly
        ? tehranWallClockStringToInstant(`${form.date} ${form.endTime}`)
        : tehranWallClockStringToInstant(`${form.endDate || form.date} 16:00`)
      if (!start || !end) { toast({ title: 'زمان نامعتبر است', variant: 'destructive' }); return }
      if (end <= start) { toast({ title: 'پایان باید بعد از شروع باشد', variant: 'destructive' }); return }
      await api('/api/leave/requests', {
        method: 'POST',
        body: JSON.stringify({
          personId: canCreateAny ? form.personId || undefined : undefined,
          leaveTypeId: form.leaveTypeId, kind: form.kind,
          startDateTime: start.toISOString(), endDateTime: end.toISOString(), reason: form.reason,
          // v1.9.3 (10): sick-leave certificate metadata (isSick types only)
          ...(isSickType
            ? {
                certificateNumber: form.certNumber.trim() || undefined,
                certificateIssuedAt: form.certDate ? `${form.certDate}T00:00:00+03:30` : undefined,
              }
            : {}),
        }),
      })
      setOpen(false)
      load()
      toast({ title: 'درخواست ثبت شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const decide = async (id: string, newStatus: string) => {
    try {
      await api('/api/leave/requests', { method: 'PUT', body: JSON.stringify({ id, status: newStatus }) })
      load()
      toast({ title: newStatus === 'APPROVED' ? 'تأیید شد' : newStatus === 'REJECTED' ? 'رد شد' : 'لغو شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  const remove = async (id: string) => {
    if (!confirm('حذف درخواست؟')) return
    try {
      await api(`/api/leave/requests?id=${id}`, { method: 'DELETE' })
      load()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    }
  }

  // v1.9.3 (10): save the manager's certificate/compensation verdicts
  const saveSickStatus = async () => {
    if (!sickRow) return
    setSickBusy(true)
    try {
      await api('/api/leave/requests', {
        method: 'PUT',
        body: JSON.stringify({ action: 'certificate', id: sickRow.id, certificateStatus: sickForm.certificateStatus, sickCompensationStatus: sickForm.sickCompensationStatus }),
      })
      setSickRow(null)
      load()
      toast({ title: 'وضعیت گواهی و غرامت به‌روزرسانی شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSickBusy(false) }
  }

  const STATUS_BADGE: Record<string, string> = {
    PENDING: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
    APPROVED: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-200',
    REJECTED: 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200',
    CANCELLED: 'bg-gray-100 text-gray-500 dark:bg-gray-800',
  }
  const STATUS_TEXT: Record<string, string> = { PENDING: 'در انتظار', APPROVED: 'تأییدشده', REJECTED: 'ردشده', CANCELLED: 'لغوشده' }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همه وضعیت‌ها</SelectItem>
            {Object.entries(STATUS_TEXT).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button onClick={openNew} className="gap-1.5"><Plus className="h-4 w-4" /> {isEmployee ? 'درخواست مرخصی' : 'ثبت مرخصی'}</Button>
        <div className="flex gap-1.5 flex-wrap items-center">
          {boot.leaveTypes.map((t) => (
            <Badge key={t.id} variant="outline" className="gap-1">
              <span className="h-2 w-2 rounded-full" style={{ background: t.color }} />
              {t.name} {t.paid ? '(استحقاقی)' : '(بدون حقوق)'}
            </Badge>
          ))}
          {isAdmin && (
            <Button variant="ghost" size="sm" className="h-7 gap-1 text-muted-foreground" onClick={() => setTypesOpen(true)} title="مدیریت انواع مرخصی">
              <ListPlus className="h-3.5 w-3.5" /> مدیریت انواع مرخصی
            </Button>
          )}
        </div>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="max-h-[70vh] overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  <SortableHead label="پرسنل" sortKey="person" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="نوع" sortKey="type" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="بازه" sortKey="range" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="مدت" sortKey="duration" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <TableHead className="hidden md:table-cell">دلیل</TableHead>
                  <SortableHead label="وضعیت" sortKey="status" sortState={sortState} onHeaderClick={onHeaderClick} />
                  {(canDecide || true) && <TableHead>عملیات</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.map((r) => {
                  const sick = !!r.leaveType?.isSick
                  const canUploadCert = sick && (canDecide || (r.personId === user.personId && r.status === 'PENDING'))
                  return (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium text-sm">{full_name(r.person)}</TableCell>
                      <TableCell>
                        <span className="inline-flex items-center gap-1.5 text-sm">
                          <span className="h-2 w-2 rounded-full" style={{ background: r.leaveType?.color }} />
                          {r.leaveType?.name}
                        </span>
                        {/* v1.9.3 (10): certificate/compensation mini-badges (sick rows) */}
                        {sick && (
                          <div className="flex flex-col items-start gap-0.5 mt-1">
                            <span className={`px-1.5 py-0.5 rounded text-[9px] ${CERT_STATUS_COLOR[r.certificateStatus ?? 'NONE'] ?? 'bg-gray-100 text-gray-600 dark:bg-gray-800'}`}>
                              گواهی: {CERT_STATUS_FA[r.certificateStatus ?? 'NONE'] ?? r.certificateStatus}
                            </span>
                            <span className="px-1.5 py-0.5 rounded text-[9px] bg-muted text-muted-foreground">
                              غرامت: {COMP_STATUS_FA[r.sickCompensationStatus ?? 'UNKNOWN'] ?? r.sickCompensationStatus}
                            </span>
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs" dir="ltr">
                        {/* v1.6.0: Jalali dates + TEHRAN time (was UTC slice + Gregorian) */}
                        {gregKeyToJalali(r.startDateTime.slice(0, 10))}{r.kind === 'HOURLY' ? ` · ${faTime(r.startDateTime)}` : ''} → {gregKeyToJalali(r.endDateTime.slice(0, 10))}
                      </TableCell>
                      <TableCell className="text-xs">{r.kind === 'DAILY' ? `${faDigits(Math.round(r.durationMinutes / 480))} روز` : durationFa(r.durationMinutes)}</TableCell>
                      <TableCell className="hidden md:table-cell text-xs text-muted-foreground max-w-40 truncate">{r.reason}</TableCell>
                      <TableCell>
                        <span className={`px-2 py-0.5 rounded-full text-[11px] ${STATUS_BADGE[r.status]}`}>{STATUS_TEXT[r.status]}</span>
                        {r.decisionNote && <div className="text-[10px] text-muted-foreground mt-0.5 max-w-36 truncate">{r.decisionNote}</div>}
                      </TableCell>
                      <TableCell>
                        <div className="flex gap-1 items-center">
                          {r.status === 'PENDING' && canDecide && (
                            <>
                              <Button variant="ghost" size="icon" className="h-7 w-7 text-emerald-600" title="تأیید" onClick={() => decide(r.id, 'APPROVED')}><Check className="h-4 w-4" /></Button>
                              <Button variant="ghost" size="icon" className="h-7 w-7 text-red-600" title="رد" onClick={() => decide(r.id, 'REJECTED')}><X className="h-4 w-4" /></Button>
                            </>
                          )}
                          {canUploadCert && <CertUploadButton leaveRequestId={r.id} onDone={load} />}
                          {isAdmin && sick && (
                            <Button
                              variant="ghost" size="icon" className="h-7 w-7" title="وضعیت گواهی و غرامت"
                              onClick={() => { setSickRow(r); setSickForm({ certificateStatus: r.certificateStatus ?? 'NONE', sickCompensationStatus: r.sickCompensationStatus ?? 'UNKNOWN' }) }}
                            >
                              <Stethoscope className="h-4 w-4" />
                            </Button>
                          )}
                          {(r.status === 'PENDING' || canDeleteAny) && (
                            <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" title="حذف" onClick={() => remove(r.id)}><Trash2 className="h-3.5 w-3.5" /></Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
                {sorted.length === 0 && <TableRow><TableCell colSpan={7} className="text-center text-muted-foreground py-10">درخواستی نیست</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader><DialogTitle className="flex items-center gap-2"><Palmtree className="h-5 w-5 text-primary" /> {isEmployee ? 'درخواست مرخصی' : 'ثبت مرخصی'}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            {!isEmployee && (
              <div className="space-y-1.5">
                <Label>پرسنل</Label>
                <Select value={form.personId} onValueChange={(v) => setForm({ ...form, personId: v })}>
                  <SelectTrigger><SelectValue placeholder={user.personId ? 'خودم' : 'انتخاب…'} /></SelectTrigger>
                  <SelectContent>
                    {user.personId && <SelectItem value={user.personId}>خودم ({user.fullName})</SelectItem>}
                    {persons.map((p) => <SelectItem key={p.id} value={p.id}>{full_name(p)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-1.5">
              <Label>نوع مرخصی</Label>
              <Select value={form.leaveTypeId} onValueChange={(v) => setForm({ ...form, leaveTypeId: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{boot.leaveTypes.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}{t.paid ? ' (با حقوق)' : ' (بدون حقوق)'}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>نوع بازه</Label>
              <div className="flex gap-2">
                <Button type="button" variant={form.kind === 'DAILY' ? 'default' : 'outline'} className="flex-1" onClick={() => setForm({ ...form, kind: 'DAILY' })}>روزانه</Button>
                <Button type="button" variant={form.kind === 'HOURLY' ? 'default' : 'outline'} className="flex-1" onClick={() => setForm({ ...form, kind: 'HOURLY' })}>ساعتی</Button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1.5">
                <Label>{form.kind === 'HOURLY' ? 'روز' : 'از تاریخ'}</Label>
                <JalaliDatePicker value={form.date} onChange={(v) => setForm({ ...form, date: v })} />
              </div>
              {form.kind === 'DAILY' ? (
                <div className="space-y-1.5">
                  <Label>تا تاریخ</Label>
                  <JalaliDatePicker value={form.endDate} onChange={(v) => setForm({ ...form, endDate: v })} />
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <Label>از ساعت (تهران)</Label>
                    <TimeInput value={form.time} onChange={(v) => setForm({ ...form, time: v })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label>تا ساعت (تهران)</Label>
                    <TimeInput value={form.endTime} onChange={(v) => setForm({ ...form, endTime: v })} />
                  </div>
                </>
              )}
            </div>
            {/* v1.9.3 (10): sick-leave certificate metadata */}
            {isSickType && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1.5">
                    <Label>شماره گواهی</Label>
                    <Input dir="ltr" value={form.certNumber} onChange={(e) => setForm({ ...form, certNumber: e.target.value })} placeholder="مثلاً ۱۲۳۴۵" />
                  </div>
                  <div className="space-y-1.5">
                    <Label>تاریخ ارائه گواهی</Label>
                    <JalaliDatePicker value={form.certDate} onChange={(v) => setForm({ ...form, certDate: v })} placeholder="انتخاب تاریخ" />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">گواهی پزشکی را پس از ثبت، از دکمهٔ گواهی بارگذاری کنید (فقط برای نوع استعلاجی).</p>
              </>
            )}
            <div className="space-y-1.5"><Label>دلیل</Label><Textarea value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} rows={2} placeholder="مثلاً امور شخصی / بیماری" /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>انصراف</Button>
            <Button onClick={submit} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} ثبت درخواست</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* v1.9.3 (10): certificate & compensation status dialog (ADMIN, sick rows) */}
      <Dialog open={!!sickRow} onOpenChange={(o) => !o && setSickRow(null)}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>وضعیت گواهی و غرامت</DialogTitle></DialogHeader>
          {sickRow && (
            <div className="text-xs text-muted-foreground">{full_name(sickRow.person)} — {sickRow.leaveType?.name}</div>
          )}
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>وضعیت گواهی</Label>
              <Select value={sickForm.certificateStatus} onValueChange={(v) => setSickForm({ ...sickForm, certificateStatus: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(CERT_STATUS_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>وضعیت غرامت</Label>
              <Select value={sickForm.sickCompensationStatus} onValueChange={(v) => setSickForm({ ...sickForm, sickCompensationStatus: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(COMP_STATUS_FA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <p className="text-[11px] text-muted-foreground">وضعیت گواهی مستقل از تأیید/رد خودِ مرخصی است و غرامت ایام بیماری هرگز به‌صورت خودکار فرض نمی‌شود.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSickRow(null)}>انصراف</Button>
            <Button onClick={saveSickStatus} disabled={sickBusy}>{sickBusy && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ADMIN leave-types manager */}
      <LeaveTypesManager open={typesOpen} onOpenChange={setTypesOpen} boot={boot} reloadBoot={reloadBoot} />
    </div>
  )
}

/* ---------------- Leave types manager (ADMIN) ---------------- */
interface LeaveTypeFormT {
  id: string; name: string; paid: boolean; requiresApproval: boolean
  countsTowardsBalance: boolean; isMission: boolean; isSick: boolean; color: string
}

function LeaveTypesManager({ open, onOpenChange, boot, reloadBoot }: { open: boolean; onOpenChange: (o: boolean) => void; boot: Bootstrap; reloadBoot: () => void }) {
  const { toast } = useToast()
  const [edit, setEdit] = useState<LeaveTypeFormT | null>(null)
  const [busy, setBusy] = useState(false)

  const blank = (): LeaveTypeFormT => ({ id: '', name: '', paid: true, requiresApproval: true, countsTowardsBalance: true, isMission: false, isSick: false, color: '#f59e0b' })

  const save = async () => {
    if (!edit) return
    if (!edit.name.trim()) { toast({ title: 'نام الزامی است', variant: 'destructive' }); return }
    setBusy(true)
    try {
      const body = JSON.stringify({
        ...(edit.id ? { id: edit.id } : {}),
        name: edit.name.trim(), paid: edit.paid, color: edit.color,
        requiresApproval: edit.requiresApproval, countsTowardsBalance: edit.countsTowardsBalance,
        isMission: edit.isMission, isSick: edit.isSick,
      })
      await api('/api/leave/types', { method: edit.id ? 'PUT' : 'POST', body })
      setEdit(null)
      reloadBoot()
      toast({ title: edit.id ? 'نوع مرخصی ویرایش شد' : 'نوع مرخصی ساخته شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBusy(false) }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) setEdit(null) }}>
      <DialogContent dir="rtl" className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><ListPlus className="h-5 w-5 text-primary" /> مدیریت انواع مرخصی</DialogTitle>
        </DialogHeader>
        {!edit ? (
          <div className="space-y-3">
            <div className="max-h-80 overflow-y-auto">
              <Table>
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow><TableHead>نام</TableHead><TableHead>با حقوق</TableHead><TableHead>مشمول مانده</TableHead><TableHead>مأموریت</TableHead><TableHead>استعلاجی</TableHead><TableHead /></TableRow>
                </TableHeader>
                <TableBody>
                  {boot.leaveTypes.map((t) => (
                    <TableRow key={t.id}>
                      <TableCell className="text-sm">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-full" style={{ background: t.color }} />
                          {t.name}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">{t.paid ? 'بله' : '—'}</TableCell>
                      <TableCell className="text-xs">{t.countsTowardsBalance ? 'بله' : '—'}</TableCell>
                      <TableCell className="text-xs">{t.isMission ? 'بله' : '—'}</TableCell>
                      <TableCell className="text-xs">{t.isSick ? 'بله' : '—'}</TableCell>
                      <TableCell>
                        <Button variant="ghost" size="sm" className="h-7 gap-1" onClick={() => setEdit({
                          id: t.id, name: t.name, paid: t.paid, requiresApproval: t.requiresApproval,
                          countsTowardsBalance: t.countsTowardsBalance, isMission: !!t.isMission, isSick: !!t.isSick, color: t.color,
                        })}>
                          ویرایش
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {boot.leaveTypes.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-6">نوعی تعریف نشده</TableCell></TableRow>}
                </TableBody>
              </Table>
            </div>
            <Button onClick={() => setEdit(blank())} className="gap-1.5"><Plus className="h-4 w-4" /> نوع مرخصی جدید</Button>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-[1fr_auto] gap-2 items-end">
              <div className="space-y-1.5"><Label>نام *</Label><Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="مثلاً استعلاجی" /></div>
              <div className="space-y-1.5"><Label className="text-xs">رنگ</Label><input type="color" className="h-9 w-12 rounded-md border border-input bg-background cursor-pointer" value={edit.color} onChange={(e) => setEdit({ ...edit, color: e.target.value })} /></div>
            </div>
            <div className="space-y-2 rounded-lg border p-3">
              <label className="flex items-center justify-between text-sm cursor-pointer">
                <span>با حقوق (استحقاقی)</span>
                <Switch checked={edit.paid} onCheckedChange={(v) => setEdit({ ...edit, paid: v })} />
              </label>
              <label className="flex items-center justify-between text-sm cursor-pointer">
                <span>نیاز به تأیید مدیر</span>
                <Switch checked={edit.requiresApproval} onCheckedChange={(v) => setEdit({ ...edit, requiresApproval: v })} />
              </label>
              <label className="flex items-center justify-between text-sm cursor-pointer">
                <span>مشمول ماندهٔ مرخصی</span>
                <Switch checked={edit.countsTowardsBalance} onCheckedChange={(v) => setEdit({ ...edit, countsTowardsBalance: v })} />
              </label>
              <label className="flex items-center justify-between text-sm cursor-pointer">
                <span>مأموریت (کسر از مانده نمی‌شود)</span>
                <Switch checked={edit.isMission} onCheckedChange={(v) => setEdit({ ...edit, isMission: v })} />
              </label>
              <label className="flex items-center justify-between text-sm cursor-pointer">
                <span>استعلاجی (گواهی پزشکی و غرامت)</span>
                <Switch checked={edit.isSick} onCheckedChange={(v) => setEdit({ ...edit, isSick: v })} />
              </label>
            </div>
            <p className="text-[11px] text-muted-foreground">پرچم‌ها معنای هر نوع را برای موتور محاسبات مشخص می‌کنند (مأموریت/استعلاجی هرگز از روی نام تشخیص داده نمی‌شوند).</p>
          </div>
        )}
        <DialogFooter>
          {edit && <Button variant="outline" onClick={() => setEdit(null)}>بازگشت به فهرست</Button>}
          <Button variant="outline" onClick={() => { onOpenChange(false); setEdit(null) }}>بستن</Button>
          {edit && <Button onClick={save} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} ذخیره</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ---------------- Overtime ---------------- */
export function OvertimeView({ user, boot, reloadBoot }: Props) {
  const [items, setItems] = useState<Array<{ id: string; personId: string; date: string; minutes: number; reason?: string | null; status: string; person?: { firstName: string; lastName: string; personnelCode: string } }>>([])
  const [status, setStatus] = useState('all')
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [persons, setPersons] = useState<Person[]>([])
  // v1.10.0 (§2): server-driven permissions
  const canDecide = hasPerm(boot.access, 'overtime.approve')
  const canCreateAny = hasPerm(boot.access, 'overtime.create_any')
  const canDeleteAny = hasPerm(boot.access, 'overtime.delete')
  const isEmployee = !canDecide && !canCreateAny
  const { toast } = useToast()
  // v1.6.0 (phase 1 stage 4): Tehran-based default day (was UTC slice)
  const [form, setForm] = useState({ personId: '', date: markerKey(tehranTodayMarker()), hours: 2, minutes: 0, reason: '' })

  useEffect(() => { api<{ personnel: Person[] }>('/api/personnel').then((r) => setPersons(r.personnel)).catch(() => {}) }, [])

  const load = async () => {
    const res = await api<{ items: typeof items }>(`/api/overtime?status=${status === 'all' ? '' : status}`)
    setItems(res.items)
  }
  useEffect(() => { load()   }, [status])

  // v1.9.3 (§2): client-side smart sorting
  const { sorted, sortState, onHeaderClick } = useTableSort(items, {
    person: (r) => `${r.person?.lastName ?? ''} ${r.person?.firstName ?? ''}`,
    date: (r) => new Date(r.date).getTime(),
    duration: (r) => r.minutes,
    status: (r) => r.status,
  })

  const submit = async () => {
    const total = Number(form.hours) * 60 + Number(form.minutes)
    if (!form.date || total <= 0) { toast({ title: 'تاریخ و مدت معتبر وارد کنید', variant: 'destructive' }); return }
    setSaving(true)
    try {
      await api('/api/overtime', {
        method: 'POST',
        body: JSON.stringify({ personId: isEmployee ? undefined : form.personId || undefined, date: form.date, minutes: total, reason: form.reason }),
      })
      setOpen(false)
      load()
      toast({ title: 'درخواست ثبت شد' })
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const decide = async (id: string, newStatus: string) => {
    await api('/api/overtime', { method: 'PUT', body: JSON.stringify({ id, status: newStatus }) })
    load()
  }

  const STATUS_BADGE: Record<string, string> = {
    PENDING: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
    APPROVED: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-200',
    REJECTED: 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200',
  }
  const STATUS_TEXT: Record<string, string> = { PENDING: 'در انتظار', APPROVED: 'تأییدشده', REJECTED: 'ردشده' }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همه وضعیت‌ها</SelectItem>
            {Object.entries(STATUS_TEXT).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button onClick={() => { setForm({ ...form, personId: user.personId ?? '' }); setOpen(true) }} className="gap-1.5"><Plus className="h-4 w-4" /> ثبت اضافه‌کاری</Button>
        <div className="text-xs text-muted-foreground flex gap-3">
          <span>ضریب عادی: {faDigits(boot.settings?.ot_rate_normal ?? '1.4')}</span>
          <span>جمعه: {faDigits(boot.settings?.ot_rate_friday ?? '1.6')}</span>
          <span>تعطیل: {faDigits(boot.settings?.ot_rate_holiday ?? '2')}</span>
        </div>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="max-h-[70vh] overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  <SortableHead label="پرسنل" sortKey="person" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="تاریخ" sortKey="date" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <SortableHead label="مدت" sortKey="duration" sortState={sortState} onHeaderClick={onHeaderClick} />
                  <TableHead className="hidden md:table-cell">دلیل</TableHead>
                  <SortableHead label="وضعیت" sortKey="status" sortState={sortState} onHeaderClick={onHeaderClick} />
                  {canDecide && <TableHead>عملیات</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="font-medium text-sm">{full_name(r.person)}</TableCell>
                    <TableCell className="text-xs" dir="ltr">{gregKeyToJalali(r.date)}</TableCell>
                    <TableCell className="text-sm font-medium text-teal-600">{durationFa(r.minutes)}</TableCell>
                    <TableCell className="hidden md:table-cell text-xs text-muted-foreground max-w-40 truncate">{r.reason}</TableCell>
                    <TableCell><span className={`px-2 py-0.5 rounded-full text-[11px] ${STATUS_BADGE[r.status]}`}>{STATUS_TEXT[r.status]}</span></TableCell>
                    {canDecide && (
                      <TableCell>
                        {r.status === 'PENDING' && (
                          <div className="flex gap-1">
                            <Button variant="ghost" size="icon" className="h-7 w-7 text-emerald-600" onClick={() => decide(r.id, 'APPROVED')}><Check className="h-4 w-4" /></Button>
                            <Button variant="ghost" size="icon" className="h-7 w-7 text-red-600" onClick={() => decide(r.id, 'REJECTED')}><X className="h-4 w-4" /></Button>
                          </div>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
                {sorted.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-10">درخواستی نیست</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader><DialogTitle>ثبت درخواست اضافه‌کاری</DialogTitle></DialogHeader>
          <div className="space-y-3">
            {!isEmployee && (
              <div className="space-y-1.5">
                <Label>پرسنل</Label>
                <Select value={form.personId} onValueChange={(v) => setForm({ ...form, personId: v })}>
                  <SelectTrigger><SelectValue placeholder={user.personId ? 'خودم' : 'انتخاب…'} /></SelectTrigger>
                  <SelectContent>
                    {user.personId && <SelectItem value={user.personId}>خودم ({user.fullName})</SelectItem>}
                    {persons.map((p) => <SelectItem key={p.id} value={p.id}>{full_name(p)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1.5"><Label>تاریخ (شمسی)</Label><JalaliDatePicker value={form.date} onChange={(v) => setForm({ ...form, date: v })} /></div>
              <div className="space-y-1.5"><Label>مدت (ساعت)</Label><Input type="number" dir="ltr" min="0" step="0.5" value={form.hours} onChange={(e) => setForm({ ...form, hours: Number(e.target.value) })} /></div>
            </div>
            <div className="space-y-1.5"><Label>دلیل</Label><Textarea value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} rows={2} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>انصراف</Button>
            <Button onClick={submit} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} ثبت</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
