import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm } from '@/lib/rbac'
import {
  appRoot, envFilePath, toPort, runningPort, runningRealtimePort, runningAsService,
  configuredPort, writeConfiguredPort, portInUse, lanAddresses,
} from '@/lib/ports'
import { firewallStatus, setFirewallRules } from '@/lib/firewall'

/**
 * v1.12.0 — «شبکه و دسترسی» (Settings → Network).
 * =====================================================================
 * GET  → the real state of THIS process (never a stored value):
 *        the port it is listening on, the port the NEXT restart will use
 *        (.env), the machine's LAN addresses with ready-to-type URLs, and the
 *        two Windows Firewall rules (web + realtime) as they exist right now.
 * PUT  → { port?: number, firewall?: boolean } — needs settings.edit.
 *        * port: validated, checked for a live listener, persisted to .env
 *          through scripts/env-set.js (the SAME writer the installer uses).
 *          It applies on the NEXT restart — a running server cannot move its
 *          own listener, and pretending otherwise would break the UI.
 *        * firewall: creates/removes BOTH inbound rules for the CURRENT ports.
 *          Needs elevation (the Windows Service is LocalSystem → works; a
 *          non-elevated console start gets an explicit «run as administrator»).
 *
 * The app binds 0.0.0.0 in both launcher modes, so LAN access is purely a
 * firewall concern — no restart, no config flag, no code change needed.
 */

export async function GET() {
  try {
    await requirePerm('settings.view')
    const port = runningPort()
    const rtPort = runningRealtimePort()
    const lan = lanAddresses()
    const fw = firewallStatus()
    const conf = configuredPort()
    const urls = lan.map((a) => `http://${a.address}:${port}`)
    const webRule = fw.rules.find((r) => r.name === 'HozorPlus Web')
    const rtRule = fw.rules.find((r) => r.name === 'HozorPlus Realtime')
    return NextResponse.json({
      supported: process.platform === 'win32',
      platform: process.platform,
      root: appRoot(),
      envFile: envFilePath(),
      running: { port, realtimePort: rtPort, asService: runningAsService(), bind: '0.0.0.0' },
      configured: { port: conf.port, raw: conf.raw, error: conf.error },
      lan,
      urls,
      firewall: {
        supported: fw.supported,
        elevated: fw.elevated,
        error: fw.error,
        rules: fw.rules,
        // "enabled" = BOTH rules exist, are enabled and point at the live ports
        enabled: !!(webRule?.exists && webRule.enabled && webRule.port === port
          && rtRule?.exists && rtRule.enabled && rtRule.port === rtPort),
      },
    })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('settings.edit')
    const b = await req.json()
    const port = runningPort()
    const rtPort = runningRealtimePort()
    const result: Record<string, unknown> = { ok: true }

    /* ------------------------------- port ------------------------------- */
    if (b?.port !== undefined) {
      const next = toPort(b.port)
      if (next == null) {
        throw new ApiError(400, 'پورت باید یک عدد بین ۱ تا ۶۵۵۳۵ باشد')
      }
      if (next === rtPort) {
        throw new ApiError(400, `پورت ${next} در حال استفادهٔ سرویس «زمان واقعی» است — پورت دیگری انتخاب کنید`)
      }
      if (next !== port && (await portInUse(next))) {
        throw new ApiError(409, `پورت ${next} همین حالا توسط برنامهٔ دیگری اشغال شده است — پورت آزاد دیگری انتخاب کنید`)
      }
      // the realtime port follows the web port (web + 3) unless .env pins it
      const nextRt = next + 3
      if (nextRt !== rtPort && (await portInUse(nextRt))) {
        throw new ApiError(409, `پورت زمان واقعی (${nextRt}) اشغال است — پورت وب دیگری انتخاب کنید`)
      }
      const w = writeConfiguredPort(next, nextRt)
      if (!w.ok) throw new ApiError(500, 'نوشتن .env ناموفق بود: ' + w.detail)
      // keep the firewall in sync with the new port — otherwise the rule keeps
      // the OLD port open and the new one blocked (the worst of both worlds)
      const fw = firewallStatus()
      if (fw.supported && fw.rules.some((r) => r.exists && r.enabled)) {
        const f = setFirewallRules(next, nextRt, true)
        result.firewall = f.ok ? 'updated' : 'failed: ' + f.detail
      }
      await db.auditLog.create({
        data: {
          userId: ctx.user.id,
          action: 'NETWORK_PORT_CHANGE',
          entity: 'Setting',
          entityId: 'PORT',
          details: JSON.stringify({ from: port, to: next, realtimePort: nextRt, restartRequired: true }),
        },
      })
      result.port = { from: port, to: next, realtimePort: nextRt }
      result.restartRequired = true
      result.restartMode = runningAsService() ? 'service' : 'console'
      result.message = `پورت به ${next} تغییر کرد. برای اعمال، برنامه باید مجدداً راه‌اندازی شود.`
    }

    /* ----------------------------- firewall ----------------------------- */
    if (b?.firewall !== undefined) {
      const enable = b.firewall === true
      const f = setFirewallRules(port, rtPort, enable)
      if (!f.ok) {
        throw new ApiError(403, f.detail || 'تغییر فایروال ممکن نشد')
      }
      await db.auditLog.create({
        data: {
          userId: ctx.user.id,
          action: enable ? 'NETWORK_LAN_ALLOWED' : 'NETWORK_LAN_BLOCKED',
          entity: 'Firewall',
          entityId: 'HozorPlus',
          details: JSON.stringify({ port, realtimePort: rtPort }),
        },
      })
      result.firewall = { enabled: enable, port, realtimePort: rtPort }
      result.message = enable
        ? `دسترسی از شبکه فعال شد — از سایر سیستم‌ها به http://<IP-این-سرور>:${port} بروید.`
        : 'دسترسی از شبکه غیرفعال شد (قواعد فایروال حذف شدند).'
    }

    if (b?.port === undefined && b?.firewall === undefined) {
      throw new ApiError(400, 'هیچ تغییری ارسال نشد — port یا firewall را مشخص کنید')
    }

    return NextResponse.json(result)
  } catch (err) {
    return fail(err)
  }
}
