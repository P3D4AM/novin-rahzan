/**
 * v1.10.0 (§6/§9) — at-rest secret protection (AES-256-GCM).
 * =====================================================================
 * Canonical implementation used by the app (settings read/write, Ideal key).
 * scripts/migrate-v1.10.0.mjs embeds the SAME format and
 * scripts/test-secret-box.ts verifies the two implementations agree on real
 * vectors (the test drives the migration's `selftest` command).
 *
 *   Format:  enc:v1:<b64(iv)>.<b64(authTag)>.<b64(ciphertext)>
 *   Key:     32-byte file db/.hozor-secret.key (0600; HOZOR_SECRET_KEY_FILE
 *            overrides the path) — the key NEVER lives in the database, never
 *            in logs, never on the wire.
 *
 * Honesty rule: when the key file is missing, encrypted values are NOT
 * readable — the API reports "the stored secret cannot be read; re-enter it"
 * instead of guessing or silently clearing anything.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'fs'
import path from 'path'

const ENC_PREFIX = 'enc:v1:'

let cachedKey: Buffer | null = null

function secretKeyFilePath(): string {
  if (process.env.HOZOR_SECRET_KEY_FILE) return process.env.HOZOR_SECRET_KEY_FILE
  // db/ lives under the deployment root (cwd of the Next.js server).
  return path.join(process.cwd(), 'db', '.hozor-secret.key')
}

/** Load the master key; generate (0600) on first use. Null-safe on failure. */
function loadOrCreateKey(): Buffer {
  if (cachedKey) return cachedKey
  const file = secretKeyFilePath()
  if (existsSync(file)) {
    const raw = readFileSync(file)
    if (raw.length !== 32) throw new Error(`secret key file ${file} is corrupt (expected 32 bytes)`)
    cachedKey = raw
    return cachedKey
  }
  const key = randomBytes(32)
  const dir = path.dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(file, key)
  try { chmodSync(file, 0o600) } catch { /* Windows ACL inheritance */ }
  cachedKey = key
  return cachedKey
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX)
}

/** Encrypt a plaintext secret for at-rest storage. */
export function encryptSecret(plaintext: string): string {
  const key = loadOrCreateKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return ENC_PREFIX + [iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join('.')
}

/**
 * Decrypt an at-rest secret. Returns null when the value is missing or when
 * the key file is absent/corrupt (caller reports "re-enter the secret" —
 * never a guess, never a silent wipe).
 */
export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null
  if (!isEncryptedSecret(stored)) return stored // legacy plaintext passthrough (read-compat)
  try {
    const [ivB64, tagB64, ctB64] = stored.slice(ENC_PREFIX.length).split('.')
    const key = loadOrCreateKey()
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
    const pt = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()])
    return pt.toString('utf-8')
  } catch {
    return null
  }
}

/** True when a stored secret exists but cannot be decrypted (key file lost). */
export function secretUnreadable(stored: string | null | undefined): boolean {
  return isEncryptedSecret(stored) && decryptSecret(stored) === null
}
