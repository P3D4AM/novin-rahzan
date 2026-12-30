'use client'

import { useEffect, useRef, useState } from 'react'
import { io, Socket } from 'socket.io-client'
// v1.10.0-audit: the footer version is taken from package.json (the previous
// hardcoded «۱٫۷٫۰» had been stale since v1.7.0)
import { version as APP_VERSION } from '../../../package.json'
import { SessionUser, Bootstrap, NotificationT, api, hasPerm, AccessT } from './types'
import { faDigits } from './jalali-ui'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useTheme } from 'next-themes'
import { Toaster } from '@/components/ui/toaster'
import { useToast } from '@/hooks/use-toast'
import {
  LayoutDashboard, Users, CalendarClock, ClipboardList, Palmtree, Clock4,
  FileBarChart, Fingerprint, Bell, LogOut, Sun, Moon, Sparkles, Settings,
  CreditCard, Monitor, Menu, X, CheckCheck, Wallet } from 'lucide-react'

import { DashboardView } from './dashboard'
import { PersonnelView } from './personnel'
import { ShiftsView } from './shifts'
import { AttendanceView } from './attendance'
import { LeaveView, OvertimeView } from './leave'
import { ReportsView } from './reports'
import { PayrollView } from './payroll'
import { DevicesView } from './devices'
import { AssistantView } from './assistant'
import { SettingsView } from './settings-view'
import { MyCardView } from './mycard'

export type ViewId =
  | 'dashboard' | 'personnel' | 'shifts' | 'attendance' | 'leave' | 'overtime'
  | 'payroll' | 'reports' | 'devices' | 'assistant' | 'settings' | 'mycard'

interface NavItem {
  id: ViewId
  label: string
  icon: React.ComponentType<{ className?: string }>
  /** v1.10.0 (§2): permission keys — the nav is driven by the SERVER-provided
   *  permission list (any of these grants the item; hiding is cosmetic only). */
  perms?: string[]
  onlyPersonnel?: boolean
}

const NAV: NavItem[] = [
  { id: 'dashboard', label: 'داشبورد زنده', icon: LayoutDashboard, perms: ['dashboard.view'] },
  { id: 'mycard', label: 'کارت من', icon: CreditCard, perms: ['mycard.view'], onlyPersonnel: true },
  { id: 'attendance', label: 'ترددها و کارکرد', icon: ClipboardList, perms: ['attendance.view', 'attendance.view_others'] },
  { id: 'personnel', label: 'پرسنل و سازمان', icon: Users, perms: ['personnel.view'] },
  { id: 'shifts', label: 'شیفت‌ها و تقویم', icon: CalendarClock, perms: ['shifts.view', 'calendar.view'] },
  { id: 'leave', label: 'مرخصی‌ها', icon: Palmtree, perms: ['leave.view_own'] },
  { id: 'overtime', label: 'اضافه‌کاری', icon: Clock4, perms: ['overtime.view_own'] },
  // v1.9.3 (§7) + v1.10.0: payroll is permission-gated (payroll.view) — salary
  // data never reaches unauthorized roles; the API enforces the same boundary.
  { id: 'payroll', label: 'حقوق و دستمزد', icon: Wallet, perms: ['payroll.view'] },
  { id: 'reports', label: 'گزارش‌ها', icon: FileBarChart, perms: ['reports.view'] },
  { id: 'devices', label: 'دستگاه‌ها و ورود داده', icon: Fingerprint, perms: ['devices.view'] },
  { id: 'assistant', label: 'دستیار هوشمند', icon: Sparkles, perms: ['ai.use'] },
  { id: 'settings', label: 'تنظیمات', icon: Settings, perms: ['settings.view', 'settings.edit'] },
]

export function AppShell({ user, onLogout }: { user: SessionUser; onLogout: () => void }) {
  const [view, setView] = useState<ViewId>('dashboard')
  const [boot, setBoot] = useState<Bootstrap | null>(null)
  const [bootError, setBootError] = useState('')
  const [notifications, setNotifications] = useState<NotificationT[]>([])
  const [unread, setUnread] = useState(0)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [liveFeed, setLiveFeed] = useState<Array<{ personName: string; direction: string; time: string; source: string }>>([])
  // v1.4.3 (addendum P4): bumped on every device-sync event so the data views
  // (attendance/reports) refetch WITHOUT a manual page refresh
  const [dataVersion, setDataVersion] = useState(0)
  // lazy init from the persisted opt-in (no setState-in-effect)
  const [browserNotif, setBrowserNotif] = useState(() => {
    if (typeof window === 'undefined' || typeof Notification === 'undefined') return false
    try { return localStorage.getItem('hozorBrowserNotif') === '1' && Notification.permission === 'granted' } catch { return false }
  })
  const browserNotifRef = useRef(browserNotif) // mirror for the socket handler (no stale closure)
  const socketRef = useRef<Socket | null>(null)
  const { theme, setTheme } = useTheme()
  const { toast } = useToast()

  const loadBoot = async () => {
    try {
      const b = await api<Bootstrap>('/api/bootstrap')
      setBoot(b)
      setBootError('')
    } catch (err) {
      setBootError(err instanceof Error ? err.message : 'خطا در بارگذاری')
    }
  }

  const loadNotifications = async () => {
    try {
      const res = await api<{ items: NotificationT[]; unread: number }>('/api/notifications?all=1')
      setNotifications(res.items)
      setUnread(res.unread)
    } catch { /* ignore */ }
  }

  useEffect(() => {
    const t = setTimeout(() => {
      loadBoot()
      loadNotifications()
    }, 0)
    return () => clearTimeout(t)
  }, [])

  // v1.12.0: the realtime feed connects only once the bootstrap payload has
  // told us which ports THIS server uses (the port is configurable now, and a
  // LAN client must reach the realtime service on the server's address, not on
  // a hardcoded 3003). Two modes, decided by the server from the Host header:
  //  • direct  (a LAN client or a local install on a custom port) → http://<host>:<rtPort>
  //  • gateway (behind Caddy on another port) → same origin + ?XTransformPort=
  const rtPort = boot?.network?.realtimePort ?? null
  const rtDirect = boot?.network?.realtimeDirect ?? true
  useEffect(() => {
    if (!rtPort) return
    const rtUrl = rtDirect
      ? `http://${window.location.hostname}:${rtPort}`
      : `/?XTransformPort=${rtPort}`
    const socket = io(rtUrl, {
      transports: ['websocket', 'polling'],
      forceNew: true,
      reconnection: true,
      reconnectionAttempts: 10,
      reconnectionDelay: 1500,
    })
    socketRef.current = socket
    // v1.10.1 (final-audit §6): the realtime service is AUTHENTICATED — a
    // socket hears NOTHING until it presents a signed, short-lived room
    // ticket issued by the app for THIS user's CURRENT permissions + org
    // scope. On any failure the live feed degrades to silence (never to an
    // anonymous broadcast); every reconnect re-fetches a fresh ticket.
    const authenticateSocket = async () => {
      try {
        const res = await fetch('/api/realtime/ticket', { cache: 'no-store' })
        if (!res.ok) return
        const data = await res.json()
        if (data?.ticket) socket.emit('auth', { ticket: data.ticket })
      } catch { /* realtime feed degrades silently */ }
    }
    socket.on('connect', authenticateSocket)
    socket.on('rt', (msg: { event: string; payload: Record<string, unknown> }) => {
      if (msg.event === 'punch') {
        const time = new Intl.DateTimeFormat('fa-IR', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tehran' }).format(new Date(msg.payload.timestamp as string))
        setLiveFeed((prev) => [{ personName: msg.payload.personName as string, direction: msg.payload.direction as string, time, source: msg.payload.source as string }, ...prev].slice(0, 30))
      }
      if (msg.event === 'notification') {
        loadNotifications()
        toast({ title: msg.payload.title as string, description: msg.payload.body as string })
        // v1.4.3 (addendum P5): optional browser notification — only when the
        // user EXPLICITLY granted permission; denial never affects the in-app
        // notifications above
        if (browserNotifRef.current && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          try { new Notification(msg.payload.title as string, { body: msg.payload.body as string, tag: 'hozorplus-notification' }) } catch { /* ignore */ }
        }
      }
      if (msg.event === 'device-sync') {
        toast({ title: 'همگام‌سازی دستگاه', description: `${msg.payload.created} تردد جدید دریافت شد` })
        loadBoot()
        // live reports: notifications list + data views refetch without a
        // manual page refresh (the event payload carries counts only — no
        // person-level data is broadcast)
        loadNotifications()
        setDataVersion((v) => v + 1)
      }
    })
    return () => { socket.disconnect() }
  }, [rtPort, rtDirect])

  const enableBrowserNotifications = async () => {
    if (typeof Notification === 'undefined') {
      toast({ title: 'مرورگر شما از اعلان دسکتاپ پشتیبانی نمی‌کند', description: 'اعلان‌های داخل نرم‌افزار همچنان کار می‌کنند.' })
      return
    }
    let perm: NotificationPermission = Notification.permission
    if (perm === 'default') {
      // transparent permission request — the user decides
      perm = await Notification.requestPermission().catch(() => 'denied' as NotificationPermission)
    }
    if (perm === 'granted') {
      try { localStorage.setItem('hozorBrowserNotif', '1') } catch { /* ignore */ }
      browserNotifRef.current = true
      setBrowserNotif(true)
      toast({ title: 'اعلان مرورگر فعال شد' })
      try { new Notification('اعلان‌های حضور+ فعال شد', { tag: 'hozorplus-notification' }) } catch { /* ignore */ }
    } else {
      try { localStorage.setItem('hozorBrowserNotif', '0') } catch { /* ignore */ }
      browserNotifRef.current = false
      setBrowserNotif(false)
      toast({ title: 'مجوز اعلان مرورگر داده نشد', description: 'هیچ مشکلی نیست — اعلان‌های داخل نرم‌افزار مستقل از آن کار می‌کنند و اطلاعاتی از دست نمی‌رود.' })
    }
  }

  const markAllRead = async () => {
    await api('/api/notifications', { method: 'PUT', body: JSON.stringify({}) })
    loadNotifications()
  }

  const access: AccessT | null = boot?.access ?? null
  const navItems = NAV.filter((n) => {
    if (n.perms && !n.perms.some((p) => hasPerm(access, p))) return false
    if (n.onlyPersonnel && !user.personId) return false
    return true
  })
  // v1.10.0: after permissions load, drop the user onto an allowed view if the
  // current one is not permitted for them (e.g. role downgraded mid-session)
  useEffect(() => {
    if (boot && navItems.length && !navItems.some((n) => n.id === view)) setView(navItems[0].id)
  }, [boot?.access?.roleSlug, boot?.access?.scopeType])

  // views render only inside the `!boot ? loading : …` branch — the cast documents that guard
  const viewProps = { user, boot: boot as Bootstrap, reloadBoot: loadBoot }

  return (
    <div className="min-h-screen flex bg-background" dir="rtl">
      {/* Sidebar */}
      <aside
        className={`fixed lg:static inset-y-0 right-0 z-40 w-64 shrink-0 bg-sidebar text-sidebar-foreground border-l border-sidebar-border flex flex-col transition-transform ${sidebarOpen ? 'translate-x-0' : 'translate-x-full lg:translate-x-0'}`}
      >
        <div className="p-4 flex items-center gap-3 border-b border-sidebar-border">
          <div className="h-10 w-10 rounded-xl bg-sidebar-primary flex items-center justify-center text-sidebar-primary-foreground font-bold text-lg">ح+</div>
          <div>
            <div className="font-bold text-base leading-tight">حضور+</div>
            <div className="text-xs text-sidebar-foreground/70">{boot?.settings?.org_name || 'سامانه حضور و غیاب'}</div>
          </div>
          <Button variant="ghost" size="icon" className="lg:hidden ml-auto text-sidebar-foreground" onClick={() => setSidebarOpen(false)}>
            <X className="h-5 w-5" />
          </Button>
        </div>

        <nav className="flex-1 overflow-y-auto p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon
            const active = view === item.id
            return (
              <button
                key={item.id}
                onClick={() => { setView(item.id); setSidebarOpen(false) }}
                className={`w-full flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-colors ${
                  active ? 'bg-sidebar-primary text-sidebar-primary-foreground font-semibold' : 'hover:bg-sidebar-accent text-sidebar-foreground/90'
                }`}
              >
                <Icon className="h-5 w-5 shrink-0" />
                {item.label}
              </button>
            )
          })}
        </nav>

        <div className="p-3 border-t border-sidebar-border">
          <div className="flex items-center gap-2 px-2 py-2 rounded-lg bg-sidebar-accent/50">
            <div className="h-8 w-8 rounded-full bg-sidebar-primary/40 flex items-center justify-center text-xs font-bold">
              {user.fullName.split(' ').map((x) => x[0]).slice(0, 2).join('')}
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-semibold truncate">{user.fullName}</div>
              <div className="text-[10px] text-sidebar-foreground/70">{access?.roleName ?? user.role}</div>
            </div>
            <Button variant="ghost" size="icon" onClick={onLogout} className="h-8 w-8 text-sidebar-foreground hover:text-red-300" title="خروج">
              <LogOut className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </aside>

      {/* Main */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="sticky top-0 z-30 h-14 border-b bg-background/80 backdrop-blur flex items-center gap-2 px-4 no-print">
          <Button variant="ghost" size="icon" className="lg:hidden" onClick={() => setSidebarOpen(true)}>
            <Menu className="h-5 w-5" />
          </Button>
          <h2 className="font-semibold text-foreground hidden sm:block">{navItems.find((n) => n.id === view)?.label}</h2>
          <div className="flex-1" />
          <div className="flex items-center gap-1.5">
            <span className="hidden md:inline-flex items-center gap-1.5 text-xs text-muted-foreground px-2">
              <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
              زنده
            </span>
            <Button variant="ghost" size="icon" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} title="تغییر پوسته">
              {theme === 'dark' ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
            </Button>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon" className="relative" title="اعلان‌ها">
                  <Bell className="h-5 w-5" />
                  {unread > 0 && (
                    <span className="absolute -top-0.5 -left-0.5 h-4 min-w-4 px-0.5 rounded-full bg-destructive text-[10px] text-white flex items-center justify-center">
                      {unread > 9 ? '۹+' : String(unread).replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)])}
                    </span>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-80 p-0" align="end">
                <div className="p-3 border-b flex items-center justify-between">
                  <span className="font-semibold text-sm">اعلان‌ها</span>
                  <div className="flex items-center gap-1">
                    {/* v1.4.3: transparent opt-in for BROWSER notifications —
                        denial never blocks the in-app notifications */}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={enableBrowserNotifications}
                      className="h-7 text-xs gap-1"
                      title={browserNotif ? 'اعلان مرورگر فعال است' : 'فعال‌سازی اعلان مرورگر (اختیاری)'}
                    >
                      {browserNotif ? '🔔' : '🔕'} {browserNotif ? 'اعلان مرورگر روشن' : 'اعلان مرورگر'}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={markAllRead} className="h-7 text-xs gap-1">
                      <CheckCheck className="h-3.5 w-3.5" /> خواندن همه
                    </Button>
                  </div>
                </div>
                <div className="max-h-96 overflow-y-auto">
                  {notifications.length === 0 && <p className="p-4 text-center text-sm text-muted-foreground">اعلانی نیست</p>}
                  {notifications.map((n) => (
                    <div key={n.id} className={`p-3 border-b text-sm ${!n.read ? 'bg-accent/50' : ''}`}>
                      <div className="font-medium">{n.title}</div>
                      <div className="text-xs text-muted-foreground mt-1">{n.body}</div>
                      <div className="text-[10px] text-muted-foreground mt-1" dir="ltr">
                        {new Intl.DateTimeFormat('fa-IR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Tehran' }).format(new Date(n.createdAt))}
                      </div>
                    </div>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
            {user.personId && (
              <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setView('mycard')}>
                <Monitor className="h-4 w-4" /> کارت من
              </Button>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6 min-w-0">
          {bootError ? (
            <div className="text-center text-destructive space-y-2">
              <p>{bootError}</p>
              <Button onClick={loadBoot} variant="outline">تلاش مجدد</Button>
            </div>
          ) : !boot ? (
            <div className="flex items-center justify-center h-64 text-muted-foreground">در حال بارگذاری…</div>
          ) : (
            <>
              {view === 'dashboard' && <DashboardView {...viewProps} liveFeed={liveFeed} />}
              {view === 'personnel' && <PersonnelView {...viewProps} />}
              {view === 'shifts' && <ShiftsView {...viewProps} />}
              {view === 'attendance' && <AttendanceView {...viewProps} dataVersion={dataVersion} />}
              {view === 'leave' && <LeaveView {...viewProps} />}
              {view === 'overtime' && <OvertimeView {...viewProps} />}
              {view === 'payroll' && <PayrollView {...viewProps} />}
              {view === 'reports' && <ReportsView {...viewProps} />}
              {view === 'devices' && <DevicesView {...viewProps} />}
              {view === 'assistant' && <AssistantView user={user} />}
              {view === 'settings' && <SettingsView {...viewProps} />}
              {view === 'mycard' && user.personId && <MyCardView user={user} onPunched={() => {}} />}
            </>
          )}
        </main>

        <footer className="mt-auto border-t py-3 px-6 text-center text-xs text-muted-foreground no-print">
          حضور+ · سامانه شخصی حضور و غیاب · نسخه {faDigits(String(APP_VERSION))}
        </footer>
      </div>

      {sidebarOpen && <div className="fixed inset-0 bg-black/40 z-30 lg:hidden" onClick={() => setSidebarOpen(false)} />}
      <Toaster />
    </div>
  )
}
