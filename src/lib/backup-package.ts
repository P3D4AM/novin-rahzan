/**
 * v1.12.0 — the FULL backup package (`.hpbak` — HozorPlus Backup).
 * =====================================================================
 * The plain `.db` snapshot (dbBackup, unchanged since v1.8 — compatibility
 * with every existing backup is preserved) carries ONLY the database. Two
 * things needed for a REAL disaster-recovery story live OUTSIDE the file:
 *
 *   * db/.hozor-secret.key — the «Secret Box» AES-256-GCM key. Without it
 *     every encrypted Setting value (SMS API key, Ideal credentials…) on a
 *     restored database is unreadable on new hardware.
 *   * the knowledge that the snapshot is complete and authentic (manifest:
 *     who/when/which version, per-file sizes + SHA256).
 *
 * Package layout (all integers little-endian):
 *
 *   [8]  magic  "HOZORBAK"
 *   [1]  format version (1)
 *   [1]  flags    bit0 = payload is password-encrypted
 *   [4]  header length
 *   [N]  header JSON  — always readable (metadata only, no secrets):
 *        { format, formatVersion, appVersion, createdAt, type, encrypted,
 *          payloadBytes, payloadSha256,
 *          kdf?: { algo:"scrypt", N, r, p, saltB64 } }
 *   payload:
 *     encrypted:   [12] iv  [16] GCM tag  [..] ciphertext = DEFLATE(inner)
 *     unencrypted: inner as-is
 *   inner:  [4] manifest length  [manifest JSON]  then per file [4] len [bytes]
 *   manifest JSON: { format, formatVersion, appVersion, createdAt, type,
 *                    files: [{ name, bytes, sha256 }], schema?: fingerprint,
 *                    includesSecretKey }
 *
 * SECURITY (mission §3/§8):
 *   * The Secret Box key NEVER travels unprotected: a package that contains
 *     it is REFUSED without a password (server-side rule, not a UI hint).
 *   * The password never lands in logs, manifests, audit rows or errors.
 *   * AES-256-GCM with an scrypt-derived key (N=2^14, r=8, p=1) — OS crypto,
 *     no homemade scheme. DEFLATE for size, with a hard maxOutputLength so
 *     a forged "archive bomb" header cannot make the reader allocate wildly.
 *   * Hard limits everywhere: header ≤ 64 KiB, ≤ 64 files, per-file and
 *     total payload caps (see MAX_* constants). Nothing is ever extracted
 *     by entry NAME to a caller-supplied path — destinations are fixed
 *     inside db\backups — so a "zip slip" is structurally impossible.
 */
import { createHash, createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'crypto'
import { deflateSync, inflateSync } from 'zlib'
import { existsSync, readFileSync, writeFileSync, copyFileSync, unlinkSync, statSync, mkdirSync, renameSync, chmodSync, openSync, readSync, closeSync } from 'fs'
import path from 'path'
import { DbAdminError } from './db-admin'
import { secretBoxKeyFile } from './paths'

export const PACKAGE_MAGIC = Buffer.from('HOZORBAK', 'latin1')
export const PACKAGE_FORMAT_VERSION = 1
export const PACKAGE_EXT = '.hpbak'

/** Hard limits — a package is untrusted input until verified. */
const MAX_HEADER_BYTES = 64 * 1024
const MAX_FILES = 64
const MAX_TOTAL_PAYLOAD_BYTES = 8 * 1024 * 1024 * 1024 // 8 GiB absolute ceiling
const MAX_INNER_UNCOMPRESSED = 8 * 1024 * 1024 * 1024 // inflate guard (bomb)
const MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024

const KDF = { N: 16384, r: 8, p: 1, keyLen: 32 } as const

export interface PackageHeader {
  format: 'hozorplus-backup'
  formatVersion: number
  appVersion: string
  createdAt: string
  type: 'full'
  encrypted: boolean
  payloadBytes: number
  payloadSha256: string
  kdf?: { algo: 'scrypt'; N: number; r: number; p: number; saltB64: string }
  ivB64?: string
  tagB64?: string
}

export interface PackageManifest {
  format: 'hozorplus-backup'
  formatVersion: number
  appVersion: string
  createdAt: string
  type: 'full'
  includesSecretKey: boolean
  files: Array<{ name: string; bytes: number; sha256: string }>
  schemaTables?: Record<string, string[]>
}

export interface PackageFile {
  name: string
  bytes: number
  sha256: string
  data: Buffer
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function appVersion(): string {
  // package.json is not readable from the standalone bundle — the version is
  // passed by the launchers (HOZORPLUS_VERSION) and falls back sensibly.
  return String(process.env.HOZORPLUS_VERSION ?? '').trim() || 'unknown'
}

/* --------------------------------------------------------------- */
/* Reading                                                          */
/* --------------------------------------------------------------- */

export interface ParsedPackage {
  header: PackageHeader
  manifest: PackageManifest | null
  files: Map<string, PackageFile>
  /** true when the payload needs a password that was not supplied */
  needsPassword: boolean
  /** true when a password was supplied but rejected (GCM tag mismatch) */
  wrongPassword: boolean
}

/**
 * Parse + verify a package. With the correct password (or when unencrypted)
 * the payload integrity (SHA256) and EVERY file's SHA256 are verified.
 * Never writes anything — inspection is read-only.
 */
export function readBackupPackage(file: string, password?: string): ParsedPackage {
  if (!existsSync(file)) throw new DbAdminError(404, 'فایل پشتیبان پیدا نشد')
  const st = statSync(file)
  if (!st.isFile()) throw new DbAdminError(400, 'فایل پشتیبان معتبر نیست')
  if (st.size < PACKAGE_MAGIC.length + 10) throw new DbAdminError(400, 'فایل پشتیبان کامل نیست (کوچک‌تر از سرآیند فرمت)')
  if (st.size > MAX_TOTAL_PAYLOAD_BYTES) throw new DbAdminError(400, 'فایل پشتیبان از حد مجاز بزرگ‌تر است')

  const fd = openSync(file, 'r')
  try {
    let cursor = 0
    const magic = readChunk(fd, PACKAGE_MAGIC.length, cursor)
    cursor += PACKAGE_MAGIC.length
    if (!magic.equals(PACKAGE_MAGIC)) {
      throw new DbAdminError(400, 'این فایل یک بستهٔ پشتیبان HozorPlus (.hpbak) معتبر نیست')
    }
    const versionByte = readChunk(fd, 1, cursor)[0]
    cursor += 1
    if (versionByte > PACKAGE_FORMAT_VERSION) {
      throw new DbAdminError(400, `این بستهٔ پشتیبان با فرمت نسخهٔ ${versionByte} ساخته شده که این نسخهٔ برنامه نمی‌تواند بخواند (فرمت پشتیبان به‌روزرسانی‌شده از نسخهٔ جدیدتر برنامه است)`)
    }
    const flags = readChunk(fd, 1, cursor)[0]
    cursor += 1
    const headerLen = readChunk(fd, 4, cursor).readUInt32LE(0)
    cursor += 4
    if (headerLen <= 2 || headerLen > MAX_HEADER_BYTES) throw new DbAdminError(400, 'سرآیند بستهٔ پشتیبان نامعتبر است')

    let header: PackageHeader
    try {
      header = JSON.parse(readChunk(fd, headerLen, cursor).toString('utf8')) as PackageHeader
    cursor += headerLen
    } catch {
      throw new DbAdminError(400, 'سرآیند بستهٔ پشتیبان قابل خواندن نیست (فایل خراب است)')
    }
    if (header?.format !== 'hozorplus-backup' || typeof header.payloadBytes !== 'number') {
      throw new DbAdminError(400, 'سرآیند بستهٔ پشتیبان معتبر نیست')
    }
    if (header.payloadBytes < 4 || header.payloadBytes > MAX_TOTAL_PAYLOAD_BYTES) {
      throw new DbAdminError(400, 'اندازهٔ اعلام‌شدهٔ محتوا معتبر نیست')
    }
    const encrypted = (flags & 0x1) === 1 || header.encrypted === true

    const payloadStart = cursor
    if (payloadStart + header.payloadBytes > st.size) throw new DbAdminError(400, 'فایل پشتیبان ناقص است (پیش از پایان فایل تمام شد)')
    const payload = readChunk(fd, header.payloadBytes, payloadStart)
    // trailing-data probe: exactly 0 bytes must remain after the payload
    {
      const probe = Buffer.alloc(1)
      const n = readSync(fd, probe, 0, 1, payloadStart + header.payloadBytes)
      if (n > 0) throw new DbAdminError(400, 'فایل پشتیبان ناقص یا دستکاری‌شده است (دادهٔ اضافه بعد از محتوا)')
    }
    const actualPayloadSha = sha256(payload)
    if (actualPayloadSha !== header.payloadSha256) {
      throw new DbAdminError(400, 'SHA256 محتوای بستهٔ پشتیبان مطابقت ندارد — فایل خراب یا تغییر یافته است')
    }

    // header-level result for encrypted packages without a password
    const result: ParsedPackage = { header, manifest: null, files: new Map(), needsPassword: false, wrongPassword: false }

    let inner: Buffer
    if (encrypted) {
      if (!password) {
        result.needsPassword = true
        return result
      }
      if (!header.kdf?.saltB64 || !header.ivB64 || !header.tagB64) {
        throw new DbAdminError(400, 'بستهٔ پشتیبان رمزنگاری‌شده است ولی پارامترهای رمزنگاری‌اش ناقص است')
      }
      const key = scryptSync(String(password), Buffer.from(header.kdf.saltB64, 'base64'), KDF.keyLen, { N: header.kdf.N, r: header.kdf.r, p: header.kdf.p })
      const iv = Buffer.from(header.ivB64, 'base64')
      const tag = Buffer.from(header.tagB64, 'base64')
      const ciphertext = payload.subarray(iv.length + tag.length)
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv)
        decipher.setAuthTag(tag)
        inner = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      } catch {
        result.wrongPassword = true
        return result
      }
      try {
        inner = inflateSync(inner, { maxOutputLength: MAX_INNER_UNCOMPRESSED })
      } catch (err) {
        if ((err as Error).message.includes('maxOutputLength')) throw new DbAdminError(400, 'بستهٔ پشتیبان بیش از حد مجاز بزرگ است (آرشیو بمب)')
        throw new DbAdminError(400, 'محتوای رمزگشایی‌شدهٔ بستهٔ پشتیبان خراب است')
      }
    } else {
      inner = payload
    }

    // inner: [4 manifestLen][manifest][files...]
    if (inner.length < 4) throw new DbAdminError(400, 'محتوای بستهٔ پشتیبان ناقص است')
    const manifestLen = inner.readUInt32LE(0)
    if (manifestLen <= 2 || manifestLen > MAX_HEADER_BYTES) throw new DbAdminError(400, 'فهرست محتوای بستهٔ پشتیبان نامعتبر است')
    let manifest: PackageManifest
    try {
      manifest = JSON.parse(inner.subarray(4, 4 + manifestLen).toString('utf8')) as PackageManifest
    } catch {
      throw new DbAdminError(400, 'فهرست محتوای بستهٔ پشتیبان قابل خواندن نیست (فایل خراب است)')
    }
    if (!Array.isArray(manifest?.files) || manifest.files.length === 0 || manifest.files.length > MAX_FILES) {
      throw new DbAdminError(400, 'فهرست فایل‌های بستهٔ پشتیبان نامعتبر است')
    }
    let off = 4 + manifestLen
    const declaredTotal = manifest.files.reduce((s, f) => s + Number(f.bytes || 0), 0)
    if (declaredTotal > MAX_TOTAL_PAYLOAD_BYTES) throw new DbAdminError(400, 'مجموع اندازهٔ فایل‌های بسته از حد مجاز فراتر است')
    for (const entry of manifest.files) {
      const name = String(entry?.name ?? '')
      const bytes = Number(entry?.bytes ?? 0)
      // STRICT name policy: only the two canonical members may ever exist.
      if (name !== 'database.db' && name !== 'secret-box.key') {
        throw new DbAdminError(400, `فایل ناشناخته «${name}» در بستهٔ پشتیبان — استخراج متوقف شد`)
      }
      if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_FILE_BYTES) throw new DbAdminError(400, 'اندازهٔ فایل داخل بستهٔ پشتیبان نامعتبر است')
      if (off + 4 > inner.length) throw new DbAdminError(400, 'محتوای بستهٔ پشتیبان ناقص است (فایل خراب یا دستکاری‌شده)')
      const len = inner.readUInt32LE(off)
      if (len !== bytes) throw new DbAdminError(400, `اندازهٔ واقعی «${name}» با فهرست محتوا نمی‌خواند — فایل خراب یا دستکاری‌شده است`)
      off += 4
      if (off + len > inner.length) throw new DbAdminError(400, 'محتوای بستهٔ پشتیبان ناقص است (فایل خراب یا دستکاری‌شده)')
      const data = inner.subarray(off, off + len)
      off += len
      const actualSha = sha256(data)
      if (actualSha !== String(entry?.sha256 ?? '')) {
        throw new DbAdminError(400, `SHA256 فایل «${name}» داخل بسته مطابقت ندارد — فایل خراب یا دستکاری‌شده است`)
      }
      result.files.set(name, { name, bytes, sha256: actualSha, data: Buffer.from(data) })
    }
    if (off !== inner.length) throw new DbAdminError(400, 'بستهٔ پشتیبان ناقص یا دستکاری‌شده است (دادهٔ اضافه در محتوا)')
    if (!result.files.has('database.db')) throw new DbAdminError(400, 'بستهٔ پشتیبان فایل دیتابیس را ندارد (ناقص است)')
    result.manifest = manifest
    return result
  } finally {
    try { closeSync(fd) } catch { /* already closed */ }
  }
}

/* --------------------------------------------------------------- */
/* Writing                                                          */
/* --------------------------------------------------------------- */

export interface CreatePackageInput {
  /** the database snapshot (already VACUUM INTO'd to a temp file) */
  databaseFile: string
  /** password — REQUIRED when the Secret Box key will be packaged */
  password?: string
  /** schema fingerprint of the snapshot (for the record + display) */
  schemaTables?: Record<string, string[]>
}

export interface CreatePackageResult {
  path: string
  bytes: number
  manifest: PackageManifest
  header: PackageHeader
  includesSecretKey: boolean
  encrypted: boolean
}

/**
 * Build the package ATOMICALLY (tmp + rename in the destination folder).
 * The database snapshot and (if present) the Secret Box key are embedded
 * with per-file SHA256; the whole payload is DEFLATE'd and, when a password
 * is given (mandatory if the key exists), sealed with AES-256-GCM.
 */
export function writeBackupPackage(destDir: string, input: CreatePackageInput, fileName: string): CreatePackageResult {
  if (!existsSync(input.databaseFile)) throw new DbAdminError(400, 'فایل دیتابیس برای بستهٔ پشتیبان یافت نشد')

  const keyFile = secretBoxKeyFile()
  const hasKey = existsSync(keyFile)
  const includesSecretKey = hasKey
  const password = input.password
  if (includesSecretKey && (!password || password.length < 8)) {
    throw new DbAdminError(400, 'به‌دلیل وجود کلید رمزنگاری در این بسته، رمز عبور (حداقل ۸ نویسه) الزامی است — کلید هرگز بدون حفاظت در فایل پشتیبان قرار نمی‌گیرد')
  }

  const dbData = readFileSync(input.databaseFile)
  const files: PackageFile[] = [{ name: 'database.db', bytes: dbData.length, sha256: sha256(dbData), data: dbData }]
  if (includesSecretKey) {
    const keyData = readFileSync(keyFile)
    if (keyData.length !== 32) throw new DbAdminError(500, 'فایل کلید رمزنگاری معتبر نیست (۳۲ بایت انتظار می‌رود) — کلید دست‌نخورده باقی مانده است')
    files.push({ name: 'secret-box.key', bytes: keyData.length, sha256: sha256(keyData), data: keyData })
  }

  const manifest: PackageManifest = {
    format: 'hozorplus-backup',
    formatVersion: PACKAGE_FORMAT_VERSION,
    appVersion: appVersion(),
    createdAt: new Date().toISOString(),
    type: 'full',
    includesSecretKey,
    files: files.map((f) => ({ name: f.name, bytes: f.bytes, sha256: f.sha256 })),
    schemaTables: input.schemaTables,
  }
  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8')
  const manifestLen = Buffer.alloc(4)
  manifestLen.writeUInt32LE(manifestBuf.length, 0)
  const inner = Buffer.concat([
    manifestLen,
    manifestBuf,
    ...files.map((f) => {
      const lenPrefix = Buffer.alloc(4)
      lenPrefix.writeUInt32LE(f.data.length, 0)
      return Buffer.concat([lenPrefix, f.data])
    }),
  ])

  const createdAt = manifest.createdAt
  let payload: Buffer
  let header: PackageHeader
  if (password) {
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const key = scryptSync(password, salt, KDF.keyLen, { N: KDF.N, r: KDF.r, p: KDF.p })
    const deflated = deflateSync(inner, { level: 6 })
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const ciphertext = Buffer.concat([cipher.update(deflated), cipher.final()])
    const tag = cipher.getAuthTag()
    payload = Buffer.concat([iv, tag, ciphertext])
    header = {
      format: 'hozorplus-backup', formatVersion: PACKAGE_FORMAT_VERSION, appVersion: manifest.appVersion,
      createdAt, type: 'full', encrypted: true, payloadBytes: payload.length, payloadSha256: sha256(payload),
      kdf: { algo: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, saltB64: salt.toString('base64') },
      ivB64: iv.toString('base64'), tagB64: tag.toString('base64'),
    }
  } else {
    payload = inner
    header = {
      format: 'hozorplus-backup', formatVersion: PACKAGE_FORMAT_VERSION, appVersion: manifest.appVersion,
      createdAt, type: 'full', encrypted: false, payloadBytes: payload.length, payloadSha256: sha256(payload),
    }
  }

  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8')
  const out = Buffer.concat([
    PACKAGE_MAGIC,
    Buffer.from([PACKAGE_FORMAT_VERSION, password ? 1 : 0]),
    (() => { const b = Buffer.alloc(4); b.writeUInt32LE(headerBuf.length, 0); return b })(),
    headerBuf,
    payload,
  ])

  mkdirSync(destDir, { recursive: true })
  const target = path.join(destDir, fileName)
  const tmp = path.join(destDir, `.${path.basename(fileName)}.tmp-${process.pid}`)
  writeFileSync(tmp, out)
  try { chmodSync(tmp, 0o600) } catch { /* Windows ACL inheritance */ }
  renameSync(tmp, target)
  return { path: target, bytes: out.length, manifest, header, includesSecretKey, encrypted: !!password }
}

/* --------------------------------------------------------------- */
/* Extraction (restore path — fixed destinations only)              */
/* --------------------------------------------------------------- */

/**
 * Validate + materialize a package's members:
 *   * database.db  → <destDir>/<destDbName>  (atomic tmp+rename)
 *   * secret-box.key → <keyStashPath>        (NOT the live key — the boot
 *     swap moves it into place, with rollback, see db-restore.ts)
 * Nothing else is ever written, to any path derived from file content.
 */
export function extractBackupPackage(
  file: string,
  password: string | undefined,
  opts: { destDir: string; destDbName: string; keyStashPath: string },
): { dbFile: string; keyStaged: string | null; manifest: PackageManifest } {
  const parsed = readBackupPackage(file, password)
  if (parsed.needsPassword) throw new DbAdminError(400, 'این بستهٔ پشتیبان با رمز عبور محافظت شده است — رمز عبور را وارد کنید')
  if (parsed.wrongPassword) throw new DbAdminError(400, 'رمز عبور اشتباه است — بستهٔ پشتیبان باز نشد')
  if (!parsed.manifest) throw new DbAdminError(400, 'فهرست محتوای بستهٔ پشتیبان قابل خواندن نیست')

  mkdirSync(opts.destDir, { recursive: true })
  const dbFile = path.join(opts.destDir, opts.destDbName)
  atomicWrite(dbFile, parsed.files.get('database.db')!.data)

  let keyStaged: string | null = null
  const keyFile = parsed.files.get('secret-box.key')
  if (keyFile) {
    if (keyFile.data.length !== 32) throw new DbAdminError(400, 'کلید رمزنگاری داخل بستهٔ پشتیبان معتبر نیست')
    atomicWrite(opts.keyStashPath, keyFile.data)
    keyStaged = opts.keyStashPath
  }
  return { dbFile, keyStaged, manifest: parsed.manifest }
}

/** Atomic write inside a directory: tmp file + rename (same volume). */
export function atomicWrite(file: string, data: Buffer): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`)
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}

/* --------------------------------------------------------------- */
/* fd helpers                                                       */
/* --------------------------------------------------------------- */

/** Read exactly `length` bytes from `startOffset` (streaming in 64 MiB chunks); EOF → corrupt. */
function readChunk(fd: number, length: number, startOffset: number): Buffer {
  if (length === 0) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let read = 0
  while (read < length) {
    const piece = Math.min(length - read, 64 * 1024 * 1024)
    const b = Buffer.alloc(piece)
    let got = 0
    while (got < piece) {
      const n = readSync(fd, b, got, piece - got, startOffset + read)
      if (n <= 0) throw new DbAdminError(400, 'فایل پشتیبان ناقص است (پیش از پایان فایل تمام شد)')
      got += n
    }
    chunks.push(b)
    read += piece
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
}

/** Timing-safe comparison for tests (password attempts never leak timing). */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/** Copy a file (used by the upload flow to move a validated upload into place). */
export function copyIntoPlace(src: string, dest: string): void {
  mkdirSync(path.dirname(dest), { recursive: true })
  copyFileSync(src, dest)
  try { unlinkSync(src) } catch { /* best effort */ }
}
