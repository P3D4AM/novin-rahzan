/**
 * v1.12.0 — canonical install-root paths for the per-install secret files.
 * =====================================================================
 * WHY THIS EXISTS (a real production bug this module closes):
 *
 *   The Next.js standalone server does `process.chdir(__dirname)` on boot,
 *   so in PRODUCTION process.cwd() is `<install>\.next\standalone` — NOT the
 *   install root. Both at-rest secret files were resolved cwd-relative:
 *
 *     src/lib/secret-box.ts  →  db/.hozor-secret.key   (the AES-256-GCM key
 *                              for encrypted Setting values — «Secret Box»)
 *     src/lib/rt-secret.ts   →  db/.rt-secret          (the realtime shared
 *                              secret — /emit bearer + ticket signing)
 *
 *   Consequences before this fix (all production-only — in dev cwd IS the
 *   root, which is why every test passed):
 *     * The Next process read/wrote BOTH files under `.next\standalone\db\`
 *       while the realtime sidecar (cwd = install root) used `<root>\db\`
 *       for .rt-secret. Two different secrets → every /emit was 401 and
 *       every room ticket failed verification: live notifications silently
 *       never worked in production.
 *     * The Secret Box key lived INSIDE `.next\standalone` — a directory the
 *       installer replaces on upgrade and may delete on uninstall — so an
 *       uninstall/reinstall cycle (which deliberately keeps `db\`) could
 *       orphan encrypted settings with their key gone.
 *
 * THE RULE (one source of truth, shared with the launchers):
 *     canonical secret file  =  HOZOR_SECRET_KEY_FILE / RT_SECRET_FILE env
 *                              (explicit override, used by tests)
 *                            ||  <HOZORPLUS_ROOT>\db\<name>
 *                                  (both launchers export HOZORPLUS_ROOT)
 *                            ||  <process.cwd()>\db\<name>   (dev / tests)
 *
 * MIGRATION (compatibility with existing installs): when the canonical file
 * does not exist but the legacy cwd-relative one does (an install from before
 * this fix), the legacy file is COPIED to the canonical location on first
 * load — the original is left in place (never deleted), so rolling back the
 * app version can never lose the key. Fresh installs simply generate at the
 * canonical path.
 */
import path from 'path'
import { existsSync, copyFileSync, mkdirSync, chmodSync } from 'fs'

/** The install root: HOZORPLUS_ROOT (both launchers) → cwd (dev/tests). */
export function installRoot(): string {
  const env = String(process.env.HOZORPLUS_ROOT ?? '').trim()
  if (env) return path.resolve(env)
  return process.cwd()
}

/** The db\ folder of the install (beside custom.db — survives upgrades/uninstall-keeps-db). */
export function installDbDir(): string {
  return path.join(installRoot(), 'db')
}

/** Resolve a per-install secret file with the env override first. */
function resolveSecretFile(envKey: string, name: string): string {
  const env = String(process.env[envKey] ?? '').trim()
  if (env) return path.resolve(env)
  return path.join(installDbDir(), name)
}

export function secretBoxKeyFile(): string {
  return resolveSecretFile('HOZOR_SECRET_KEY_FILE', '.hozor-secret.key')
}

export function realtimeSecretFile(): string {
  return resolveSecretFile('RT_SECRET_FILE', '.rt-secret')
}

/**
 * One-time legacy adoption: if the canonical file is missing and the legacy
 * cwd-relative file exists (production pre-v1.12.0 layout), copy it over.
 * Never deletes the legacy file. Returns the path that now holds the secret.
 */
export function adoptLegacySecretFile(canonical: string): string {
  try {
    if (existsSync(canonical)) return canonical
    const legacy = path.join(process.cwd(), 'db', path.basename(canonical))
    if (legacy !== canonical && existsSync(legacy)) {
      mkdirSync(path.dirname(canonical), { recursive: true })
      copyFileSync(legacy, canonical)
      try { chmodSync(canonical, 0o600) } catch { /* Windows ACL inheritance */ }
      // keep the legacy file (rollback safety) — it is simply never read again
      return canonical
    }
  } catch {
    /* best effort: a failed adoption falls through to normal generate-on-use */
  }
  return canonical
}
