/**
 * v1.12.0 — Windows Firewall inbound rules for LAN access (Settings → Network).
 * =====================================================================
 * The app already binds 0.0.0.0 (both launchers set HOSTNAME=0.0.0.0), so a
 * co-worker CAN reach the server — as soon as Windows lets the packet in.
 * That is exactly what this module manages: two inbound ALLOW rules,
 *
 *   «HozorPlus Web»       TCP <web port>      (the UI + the API)
 *   «HozorPlus Realtime»  TCP <rt port>       (socket.io live feed)
 *
 * Both are created with the port that is CURRENTLY configured, and are
 * re-created whenever the port changes (a stale rule would silently keep the
 * OLD port open — worse than no rule at all).
 *
 * WHY PowerShell and not netsh: `netsh advfirewall firewall show rule` prints
 * LOCALIZED headers (a Persian Windows says «نام قانون:»), so any regex on
 * the English words breaks on the very machines this app is installed on.
 * Get-NetFirewallRule returns OBJECTS — ConvertTo-Json keeps the property
 * names stable in every UI language. PowerShell 5.1 ships with Windows 8+.
 *
 * Requires elevation to change rules. The Windows Service runs as LocalSystem
 * (elevated by definition), so this works there; a console start that was not
 * launched as administrator gets an explicit, honest «needs admin» answer
 * instead of a silent failure.
 */
import { spawnSync } from 'child_process'
import path from 'path'

export const FW_RULE_WEB = 'HozorPlus Web'
export const FW_RULE_RT = 'HozorPlus Realtime'

export interface FirewallRuleState {
  name: string
  exists: boolean
  enabled: boolean
  port: number | null
  direction: string | null
}

export interface FirewallStatus {
  supported: boolean
  elevated: boolean
  rules: FirewallRuleState[]
  error: string | null
}

function powershellExe(): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** Run a PowerShell snippet (absolute path — never a PATH lookup). */
function ps(script: string, timeoutMs = 30_000): { code: number; out: string } {
  if (process.platform !== 'win32') return { code: 1, out: 'not windows' }
  const r = spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  })
  return { code: r.status ?? 1, out: String((r.stdout || '') + (r.stderr || '')).trim() }
}

/** Is this process running elevated (administrator / LocalSystem)? */
export function isElevated(): boolean {
  if (process.platform !== 'win32') return false
  const r = ps('[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) | ConvertTo-Json -Compress', 15_000)
  return /^true$/i.test(r.out.split(/\r?\n/)[0] || '')
}

/** Parse ConvertTo-Json output that may be a single object or an array. */
function parseJsonObjects(raw: string): Record<string, unknown>[] {
  const text = raw.trim()
  if (!text) return []
  try {
    const v = JSON.parse(text)
    return Array.isArray(v) ? v : [v]
  } catch {
    return []
  }
}

/** The two HozorPlus rules as they exist RIGHT NOW in the firewall. */
export function firewallStatus(): FirewallStatus {
  if (process.platform !== 'win32') {
    return { supported: false, elevated: false, rules: [], error: null }
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    "$r = @(Get-NetFirewallRule -DisplayName 'HozorPlus*' -ErrorAction SilentlyContinue)",
    '$o = @($r | ForEach-Object { $p = $_ | Get-NetFirewallPortFilter; [pscustomobject]@{ Name = [string]$_.DisplayName; Enabled = [string]$_.Enabled; Port = [string]$p.LocalPort; Dir = [string]$_.Direction } })',
    'ConvertTo-Json -InputObject $o -Compress',
  ].join('; ')
  const r = ps(script)
  if (r.code !== 0) {
    return { supported: true, elevated: isElevated(), rules: [], error: r.out.split(/\r?\n/)[0] || 'firewall query failed' }
  }
  const rules: FirewallRuleState[] = []
  for (const o of parseJsonObjects(r.out)) {
    const name = String(o.Name ?? '')
    const ports = String(o.Port ?? '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0)
    rules.push({
      name,
      exists: true,
      enabled: String(o.Enabled) === 'True',
      port: ports[0] ?? null,
      direction: o.Dir ? String(o.Dir) : null,
    })
  }
  // report a rule that SHOULD exist but does not, so the UI can say "not created"
  for (const expected of [FW_RULE_WEB, FW_RULE_RT]) {
    if (!rules.some((x) => x.name === expected)) rules.push({ name: expected, exists: false, enabled: false, port: null, direction: null })
  }
  return { supported: true, elevated: isElevated(), rules, error: null }
}

/**
 * Create/enable BOTH inbound rules for the given ports. Idempotent: existing
 * HozorPlus rules are replaced (a port change must not leave the old port open).
 */
export function setFirewallRules(port: number, rtPort: number, enabled: boolean): { ok: boolean; detail: string } {
  if (process.platform !== 'win32') return { ok: false, detail: 'Windows only' }
  const script = [
    "$ErrorActionPreference='Stop'",
    "Get-NetFirewallRule -DisplayName 'HozorPlus*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue",
  ]
  if (enabled) {
    script.push(
      "New-NetFirewallRule -DisplayName '" + FW_RULE_WEB + "' -Direction Inbound -Protocol TCP -LocalPort " + port + " -Action Allow -Profile Any | Out-Null",
      "New-NetFirewallRule -DisplayName '" + FW_RULE_RT + "' -Direction Inbound -Protocol TCP -LocalPort " + rtPort + " -Action Allow -Profile Any | Out-Null",
    )
  }
  script.push("'OK'")
  const r = ps(script.join('; '), 45_000)
  if (r.code !== 0 || !/\bOK\b/.test(r.out)) {
    const first = r.out.split(/\r?\n/).find((l) => l.trim()) ?? ''
    const denied = /access is denied|elevation|administrator|required|privilege/i.test(first)
    return {
      ok: false,
      detail: denied
        ? 'تغییر قواعد فایروال نیازمند اجرای برنامه با دسترسی مدیر (Administrator) است.'
        : first || 'فایروال تغییر نکرد',
    }
  }
  return { ok: true, detail: enabled ? `inbound TCP ${port} + ${rtPort} allowed` : 'rules removed' }
}
