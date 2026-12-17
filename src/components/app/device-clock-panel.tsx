'use client'

/**
 * v1.10.3 (§7.4) — the NP756+ CLOCK panel (per-device, FKATTEND only).
 * =====================================================================
 * Shows the live clock state (device time vs SERVER time + drift), the
 * per-device sync settings (auto flag / threshold / interval — auto ships
 * OFF until real-hardware verification, §7.6), the last check / last
 * verified sync / last error, and the «همگام‌سازی ساعت اکنون» button.
 * Every value comes from /api/devices/[id]/clock — the panel NEVER infers
 * the reference time from the browser (§7.3: the reference is the server,
 * Asia/Tehran).
 */

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Loader2, Clock, Clock4, Timer, History } from 'lucide-react'
import { api } from './types'
import { faDigits } from './jalali-ui'
import { useToast } from '@/hooks/use-toast'

interface ClockState {
  supported: boolean
  message?: string
  serverTime: string
  autoSyncHardwareVerified?: boolean
  settings: { clockSyncEnabled: boolean; clockSyncThresholdSec: number; clockSyncIntervalHours: number }
  last: { checkAt: string | null; syncAt: string | null; status: string | null; error: string | null }
}

const STATUS_FA: Record<string, string> = {
  SUCCESS: 'موفق (تأییدشده)',
  NO_CHANGE: 'بدون نیاز به تغییر',
  FAILED: 'ناموفق',
  UNVERIFIED: 'تأییدنشده',
  UNSUPPORTED: 'پشتیبانی‌نشده',
}
const STATUS_COLOR: Record<string, string> = {
  SUCCESS: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-200',
  NO_CHANGE: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  FAILED: 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200',
  UNVERIFIED: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  UNSUPPORTED: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
}

function fmt(instant: string | null): string {
  if (!instant) return '—'
  const d = new Date(instant)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${faDigits(d.getFullYear())}/${faDigits(p(d.getMonth() + 1))}/${faDigits(p(d.getDate()))} ${faDigits(p(d.getHours()))}:${faDigits(p(d.getMinutes()))}:${faDigits(p(d.getSeconds()))}`
}

export function DeviceClockPanel({ deviceId, canManage, canSync }: { deviceId: string; canManage: boolean; canSync: boolean }) {
  const [st, setSt] = useState<ClockState | null>(null)
  const [busy, setBusy] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)
  const [form, setForm] = useState<{ clockSyncEnabled: boolean; clockSyncThresholdSec: string; clockSyncIntervalHours: string } | null>(null)
  const { toast } = useToast()

  const load = async () => {
    try {
      const res = await api<ClockState>(`/api/devices/${deviceId}/clock`)
      setSt(res)
      setForm({
        clockSyncEnabled: res.settings.clockSyncEnabled,
        clockSyncThresholdSec: String(res.settings.clockSyncThresholdSec ?? 60),
        clockSyncIntervalHours: String(res.settings.clockSyncIntervalHours ?? 6),
      })
    } catch { setSt(null) }
  }
  useEffect(() => { load() }, [deviceId])

  if (st && !st.supported) {
    return <div className="text-xs text-muted-foreground rounded-lg bg-muted/40 p-2 leading-5">{st.message ?? 'همگام‌سازی ساعت برای این دستگاه پشتیبانی نمی‌شود'}</div>
  }

  const syncNow = async () => {
    setBusy(true)
    try {
      const res = await api<{ ok: boolean; outcome: { status: string; beforeDiffSec: number | null; afterDiffSec: number | null; error: string | null } }>(`/api/devices/${deviceId}/clock`, { method: 'POST' })
      const o = res.outcome
      if (o.status === 'SUCCESS') {
        toast({ title: 'ساعت دستگاه همگام شد', description: `اختلاف پیش از تنظیم ${faDigits(Math.abs(o.beforeDiffSec ?? 0))} ثانیه بود؛ پس از تنظیم و خواندن مجدد، تأیید شد.` })
      } else if (o.status === 'NO_CHANGE') {
        toast({ title: 'نیازی به تغییر نبود', description: `اختلاف ساعت دستگاه با سرور (${faDigits(Math.abs(o.beforeDiffSec ?? 0))} ثانیه) کمتر یا مساوی آستانه است — ساعتی تنظیم نشد.` })
      } else if (o.status === 'UNVERIFIED') {
        toast({ title: 'تنظیم ارسال شد اما تأیید نشد', description: o.error ?? 'خواندن مجدد ساعت پس از تنظیم ممکن نشد — وضعیت: تأییدنشده.', variant: 'destructive' })
      } else {
        toast({ title: 'همگام‌سازی ناموفق بود', description: o.error ?? '', variant: 'destructive' })
      }
      await load()
    } catch (err) {
      toast({ title: 'خطا در همگام‌سازی ساعت', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setBusy(false) }
  }

  const saveSettings = async () => {
    if (!form) return
    setSavingSettings(true)
    try {
      await api(`/api/devices/${deviceId}/clock`, {
        method: 'PUT',
        body: JSON.stringify({
          clockSyncEnabled: form.clockSyncEnabled,
          clockSyncThresholdSec: Number(form.clockSyncThresholdSec),
          clockSyncIntervalHours: Number(form.clockSyncIntervalHours),
        }),
      })
      toast({ title: 'تنظیمات همگام‌سازی ساعت ذخیره شد' })
      await load()
    } catch (err) {
      toast({ title: 'خطا', description: err instanceof Error ? err.message : '', variant: 'destructive' })
    } finally { setSavingSettings(false) }
  }

  return (
    <div className="rounded-lg border bg-muted/20 p-3 space-y-3">
      <div className="flex items-center gap-2 text-xs font-bold text-primary">
        <Clock className="h-3.5 w-3.5" /> همگام‌سازی ساعت دستگاه (NP756+)
        {st?.last.status && (
          <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-normal ${STATUS_COLOR[st.last.status] ?? 'bg-muted'}`}>{STATUS_FA[st.last.status] ?? st.last.status}</span>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
        <div className="rounded-md bg-background border p-2">
          <div className="text-muted-foreground flex items-center gap-1"><Clock4 className="h-3 w-3" /> ساعت سرور (مرجع)</div>
          <div className="font-mono" dir="ltr">{st ? fmt(st.serverTime) : '…'}</div>
        </div>
        <div className="rounded-md bg-background border p-2">
          <div className="text-muted-foreground flex items-center gap-1"><History className="h-3 w-3" /> آخرین بررسی</div>
          <div className="font-mono" dir="ltr">{st ? fmt(st.last.checkAt) : '—'}</div>
        </div>
        <div className="rounded-md bg-background border p-2">
          <div className="text-muted-foreground">آخرین همگام‌سازی موفق</div>
          <div className="font-mono" dir="ltr">{st ? fmt(st.last.syncAt) : '—'}</div>
        </div>
        <div className="rounded-md bg-background border p-2">
          <div className="text-muted-foreground flex items-center gap-1"><Timer className="h-3 w-3" /> آخرین خطا</div>
          <div className="truncate" title={st?.last.error ?? undefined}>{st?.last.error ? st.last.error : '—'}</div>
        </div>
      </div>

      {canSync && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={syncNow} disabled={busy} className="gap-1.5">
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Clock className="h-3.5 w-3.5" />} همگام‌سازی ساعت اکنون
          </Button>
          <span className="text-[10px] text-muted-foreground leading-4">
            مرجع، ساعت همین سرور است (تهران)؛ پس از تنظیم، ساعت دستگاه دوباره خوانده و مقایسه می‌شود — موفقیت فقط با تأیید واقعی ثبت می‌شود.
          </span>
        </div>
      )}

      {canManage && form && (
        <div className="border-t pt-3 space-y-2">
          <div className="text-[11px] text-muted-foreground">تنظیمات همگام‌سازی خودکار (این دستگاه)</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
            <div className="flex items-center justify-between rounded-md border bg-background p-2">
              <Label className="text-xs">همگام‌سازی خودکار</Label>
              <Switch checked={form.clockSyncEnabled} onCheckedChange={(v) => setForm({ ...form, clockSyncEnabled: v })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">آستانهٔ اختلاف (ثانیه)</Label>
              <Input dir="ltr" type="number" min={5} max={86400} value={form.clockSyncThresholdSec} onChange={(e) => setForm({ ...form, clockSyncThresholdSec: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">فاصلهٔ بررسی (ساعت)</Label>
              <Input dir="ltr" type="number" min={1} max={168} value={form.clockSyncIntervalHours} onChange={(e) => setForm({ ...form, clockSyncIntervalHours: e.target.value })} />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={saveSettings} disabled={savingSettings} className="gap-1.5">
              {savingSettings ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} ذخیرهٔ تنظیمات ساعت
            </Button>
            <span className="text-[10px] text-muted-foreground leading-4">
              {st?.autoSyncHardwareVerified
                ? 'تأیید سخت‌افزاری ثبت شده است؛ فعال‌کردن همگام‌سازی خودکار مجاز است. وضعیت‌های «تأییدنشده» هرگز «موفق» ثبت نمی‌شوند.'
                : 'همگام‌سازی خودکار تا پیش از ثبت تأیید سخت‌افزاری معتبر (تست واقعی NP756+) روی سرور قفل است — دکمهٔ «همگام‌سازی ساعت اکنون» همیشه فعال است.'}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
