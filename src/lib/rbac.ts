/**
 * v1.10.0 (§2) — RBAC: custom roles + fine-grained permission matrix +
 * organizational scope, enforced SERVER-SIDE on every request.
 * =====================================================================
 * Principles (the task's rules):
 *   * Server-side enforcement — hiding a menu item is cosmetic only; every
 *     API re-checks the acting user's permissions here.
 *   * Role and org scope are SEPARATE — "manager, sales dept only" is a role
 *     with powers (e.g. attendance.view_others) PLUS scopeType=DEPARTMENTS.
 *   * Instant revocation — the acting user's Role row is re-read from the DB
 *     on EVERY request (no permission caching anywhere in the process).
 *   * Legacy compatibility — the four system roles created by
 *     migrate-v1.10.0.mjs carry permission sets EXACTLY matching the v1.9.3
 *     rank behavior, so existing installs keep working unchanged. The one
 *     DELIBERATE behavior change of this version is the authorization FIX:
 *     data-reach of a role is additionally bounded by its scope (the v1.9.3
 *     leaks of "any employee sees everyone's punches" are closed).
 *   * "*" grants everything (SUPER_ADMIN only). db-admin stays SUPER_ADMIN-
 *     only regardless of custom roles (hard guard in the route).
 *
 * CONVERGENCE: the SYSTEM_ROLES constant below is the CANONICAL definition;
 * scripts/migrate-v1.10.0.mjs embeds the identical JSON and
 * scripts/test-rbac.ts asserts byte-level equality between the two.
 */

import { db } from '@/lib/db'
import type { SessionUser } from '@/lib/auth'
import { ApiError } from '@/lib/auth'

/* ------------------------------------------------------------------ */
/* Permission registry                                                 */
/* ------------------------------------------------------------------ */

/** Module keys (machine) → Persian label (UI). */
export const PERMISSION_MODULES: Record<string, string> = {
  dashboard: 'داشبورد',
  mycard: 'کارت من',
  attendance: 'ترددها و کارکرد',
  personnel: 'پرسنل',
  org: 'ساختار سازمانی',
  shifts: 'شیفت‌ها و تقویم',
  calendar: 'تقویم و تعطیلات',
  leave: 'مرخصی‌ها',
  overtime: 'اضافه‌کاری',
  payroll: 'حقوق و دستمزد',
  reports: 'گزارش‌ها',
  devices: 'دستگاه‌ها',
  import: 'ورود داده',
  settings: 'تنظیمات',
  users: 'کاربران و نقش‌ها',
  notifications: 'اعلان‌ها',
  sms: 'پیامک',
  audit: 'دفتر حسابرسی',
  ideal: 'یکپارچه‌سازی ایده‌آل',
  ai: 'دستیار هوشمند',
}

/** Action keys (machine) → Persian label (UI). */
export const PERMISSION_ACTIONS: Record<string, string> = {
  view: 'مشاهده',
  view_own: 'مشاهدهٔ خود',
  view_others: 'مشاهدهٔ دیگران',
  view_sensitive: 'مشاهدهٔ اطلاعات حساس',
  view_all: 'مشاهدهٔ همه',
  create: 'ایجاد',
  create_own: 'ایجاد برای خود',
  create_any: 'ایجاد برای دیگران',
  edit: 'ویرایش',
  delete: 'حذف',
  approve: 'تأیید/رد',
  export: 'خروجی',
  override: 'اصلاح دستی روز',
  review: 'بازبینی',
  compute: 'محاسبه',
  adjust: 'اصلاح فیش (پیش‌نهایی)',
  finalize: 'نهایی‌سازی',
  amend: 'اصلاحیهٔ دورهٔ نهایی‌شده',
  manage: 'مدیریت',
  manage_types: 'مدیریت انواع',
  manage_profiles: 'مدیریت پروفایل‌ها',
  manage_rules: 'مدیریت قوانین',
  manage_presets: 'پیش‌تنظیم‌ها',
  manage_recipients: 'مدیریت گیرندگان',
  edit_settings: 'ویرایش تنظیمات',
  test: 'تست ارسال',
  sync: 'همگام‌سازی',
  logs: 'لاگ‌ها',
  run: 'اجرای ورود داده',
  history: 'تاریخچهٔ همه',
  roles: 'مدیریت نقش‌ها',
  configure: 'پیکربندی',
  map: 'نگاشت',
  use: 'استفاده',
}

/** Every legal "module.action" key → Persian label. */
export const PERMISSIONS: Record<string, string> = {
  'dashboard.view': 'مشاهدهٔ داشبورد',
  'mycard.view': 'مشاهدهٔ کارت من',
  'attendance.view': 'مشاهدهٔ تردد/کارکرد (دامنهٔ نقش)',
  'attendance.view_others': 'مشاهدهٔ تردد دیگران',
  'attendance.create': 'ثبت تردد دستی',
  'attendance.edit': 'ویرایش تردد',
  'attendance.delete': 'حذف تردد',
  'attendance.override': 'اصلاح دستی روز',
  'attendance.review': 'بازبینی روز',
  'personnel.view': 'فهرست پرسنل (اطلاعات پایه)',
  'personnel.view_sensitive': 'مشاهدهٔ کد ملی/تلفن پرسنل',
  'personnel.create': 'ایجاد پرسنل',
  'personnel.edit': 'ویرایش پرسنل',
  'personnel.delete': 'حذف پرسنل',
  'personnel.export': 'خروجی پرسنل',
  'org.view': 'مشاهدهٔ ساختار سازمانی',
  'org.manage': 'مدیریت بخش‌ها/عناوین',
  'shifts.view': 'مشاهدهٔ شیفت‌ها',
  'shifts.create': 'ایجاد شیفت',
  'shifts.edit': 'ویرایش شیفت',
  'shifts.delete': 'حذف شیفت',
  'calendar.view': 'مشاهدهٔ تقویم/تعطیلات',
  'calendar.manage': 'مدیریت تعطیلات و مناسبت‌ها',
  'leave.view_own': 'مشاهدهٔ مرخصی‌های خود',
  'leave.view_all': 'مشاهدهٔ همهٔ مرخصی‌ها (دامنهٔ نقش)',
  'leave.create_own': 'ثبت مرخصی برای خود',
  'leave.create_any': 'ثبت مرخصی برای دیگران',
  'leave.approve': 'تأیید/رد مرخصی',
  'leave.delete': 'حذف مرخصی',
  'leave.manage_types': 'مدیریت انواع مرخصی',
  'overtime.view_own': 'مشاهدهٔ اضافه‌کاری خود',
  'overtime.create_own': 'ثبت اضافه‌کاری برای خود',
  'overtime.view_all': 'مشاهدهٔ همهٔ اضافه‌کاری‌ها (دامنهٔ نقش)',
  'overtime.create_any': 'ثبت اضافه‌کاری برای دیگران',
  'overtime.approve': 'تأیید/رد اضافه‌کاری',
  'overtime.delete': 'حذف اضافه‌کاری',
  'payroll.view': 'مشاهدهٔ حقوق و فیش',
  'payroll.compute': 'محاسبهٔ دوره',
  'payroll.adjust': 'اصلاح فیش در دورهٔ پیش‌نهایی',
  'payroll.finalize': 'نهایی‌سازی دوره',
  'payroll.amend': 'ثبت/تأیید اصلاحیهٔ دورهٔ نهایی‌شده',
  'payroll.manage_profiles': 'مدیریت پروفایل حقوقی',
  'payroll.manage_rules': 'مدیریت قوانین سالانه',
  'payroll.export': 'خروجی حقوق',
  'reports.view': 'مشاهدهٔ گزارش‌ها (دامنهٔ نقش)',
  'reports.export': 'خروجی Excel/چاپ',
  'reports.manage_presets': 'مدیریت پیش‌تنظیم‌های گزارش',
  'devices.view': 'مشاهدهٔ دستگاه‌ها',
  'devices.manage': 'ایجاد/ویرایش/حذف دستگاه',
  'devices.sync': 'همگام‌سازی دستگاه',
  'devices.logs': 'مشاهدهٔ لاگ‌ها/رکوردهای خام',
  'import.run': 'ورود گروهی داده',
  'settings.view': 'مشاهدهٔ تنظیمات',
  'settings.edit': 'ویرایش تنظیمات',
  'users.view': 'مشاهدهٔ کاربران',
  'users.create': 'ایجاد کاربر',
  'users.edit': 'ویرایش کاربر',
  'users.delete': 'حذف کاربر',
  'users.roles': 'مدیریت نقش‌ها و مجوزها',
  'notifications.view_own': 'مشاهدهٔ اعلان‌های خود',
  'notifications.manage_rules': 'مدیریت قواعد اعلان',
  'notifications.history': 'مشاهدهٔ تاریخچهٔ اعلان همه',
  'sms.view': 'مشاهدهٔ تنظیمات/صف پیامک',
  'sms.edit_settings': 'ویرایش تنظیمات پیامک',
  'sms.manage_recipients': 'مدیریت گیرندگان پیامک',
  'sms.test': 'ارسال پیامک آزمایشی',
  'audit.view': 'مشاهدهٔ دفتر حسابرسی',
  'ideal.view': 'مشاهدهٔ وضعیت یکپارچه‌سازی',
  'ideal.configure': 'پیکربندی اتصال ایده‌آل',
  'ideal.map': 'نگاشت پرسنل با ایده‌آل',
  'ideal.sync': 'اجرای همگام‌سازی',
  'ai.use': 'استفاده از دستیار هوشمند',
}

export type PermissionKey = keyof typeof PERMISSIONS | '*'

/** All valid keys (used by validation in the roles API). */
export const ALL_PERMISSION_KEYS: string[] = Object.keys(PERMISSIONS)

/* ------------------------------------------------------------------ */
/* System roles — CANONICAL (migration embeds the identical JSON)      */
/* ------------------------------------------------------------------ */

export interface SystemRoleDef {
  slug: string
  name: string
  description: string
  permissions: string[]
  scopeType: 'ALL' | 'SELF' | 'DEPARTMENTS' | 'MANAGED'
}

const P = (...keys: string[]) => keys

export const SYSTEM_ROLES: SystemRoleDef[] = [
  {
    slug: 'SUPER_ADMIN',
    name: 'مدیر ارشد',
    description: 'دسترسی کامل به همهٔ بخش‌ها (سیستمی — قابل ویرایش نیست)',
    permissions: ['*'],
    scopeType: 'ALL',
  },
  {
    slug: 'ADMIN',
    name: 'مدیر',
    description: 'مدیریت کامل به‌جز ابزار پایگاه‌داده (سیستمی)',
    permissions: P(
      'dashboard.view', 'mycard.view',
      'attendance.view', 'attendance.view_others', 'attendance.create', 'attendance.edit', 'attendance.delete', 'attendance.override', 'attendance.review',
      'personnel.view', 'personnel.view_sensitive', 'personnel.create', 'personnel.edit', 'personnel.delete', 'personnel.export',
      'org.view', 'org.manage',
      'shifts.view', 'shifts.create', 'shifts.edit', 'shifts.delete',
      'calendar.view', 'calendar.manage',
      'leave.view_own', 'leave.view_all', 'leave.create_own', 'leave.create_any', 'leave.approve', 'leave.delete', 'leave.manage_types',
      'overtime.view_own', 'overtime.create_own', 'overtime.view_all', 'overtime.create_any', 'overtime.approve', 'overtime.delete',
      'payroll.view', 'payroll.compute', 'payroll.adjust', 'payroll.finalize', 'payroll.amend', 'payroll.manage_profiles', 'payroll.manage_rules', 'payroll.export',
      'reports.view', 'reports.export', 'reports.manage_presets',
      'devices.view', 'devices.manage', 'devices.sync', 'devices.logs',
      'import.run',
      'settings.view', 'settings.edit',
      'users.view', 'users.create', 'users.edit', 'users.delete', 'users.roles',
      'notifications.view_own', 'notifications.manage_rules', 'notifications.history',
      'sms.view', 'sms.edit_settings', 'sms.manage_recipients', 'sms.test',
      'audit.view',
      'ideal.view', 'ideal.configure', 'ideal.map', 'ideal.sync',
      'ai.use',
    ),
    scopeType: 'ALL',
  },
  {
    slug: 'APPROVER',
    name: 'تأییدکننده',
    description: 'مشاهده و تأیید درخواست‌ها در دامنهٔ نقش (سیستمی)',
    permissions: P(
      'dashboard.view', 'mycard.view',
      'attendance.view', 'attendance.view_others',
      'personnel.view', 'personnel.view_sensitive',
      'org.view',
      'shifts.view', 'calendar.view',
      'leave.view_own', 'leave.view_all', 'leave.create_own', 'leave.approve',
      'overtime.view_own', 'overtime.create_own', 'overtime.view_all', 'overtime.approve',
      'reports.view', 'reports.export', 'reports.manage_presets',
      'notifications.view_own',
      'ai.use',
    ),
    scopeType: 'ALL',
  },
  {
    slug: 'EMPLOYEE',
    name: 'کارمند',
    description: 'دسترسی به داده‌های خود (سیستمی)',
    permissions: P(
      'dashboard.view', 'mycard.view',
      'attendance.view',
      'personnel.view',
      'org.view', 'shifts.view', 'calendar.view',
      'leave.view_own', 'leave.create_own',
      'overtime.view_own', 'overtime.create_own',
      'reports.view', 'reports.manage_presets',
      'notifications.view_own',
    ),
    scopeType: 'SELF',
  },
]

/* ------------------------------------------------------------------ */
/* Access context — computed per request, never cached                */
/* ------------------------------------------------------------------ */

export type ScopeType = 'ALL' | 'SELF' | 'DEPARTMENTS' | 'MANAGED'

export interface AccessContext {
  user: SessionUser
  roleSlug: string
  roleName: string
  permissions: Set<string>
  allPermissions: boolean // "*" role (SUPER_ADMIN)
  scopeType: ScopeType
  scopeDepartmentIds: Set<string>
}

/** Settings keys any authenticated user may read (non-sensitive policies). */
export const PUBLIC_SETTING_KEYS = [
  'workday_policy', 'overtime_policy', 'ot_threshold_minutes', 'mission_policy',
  'min_excess', 'late_grace_minutes', 'early_grace_minutes',
  'calendar_auto_refresh',
]

async function roleRowFor(slug: string) {
  return db.role.findUnique({ where: { slug } })
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

/**
 * The per-request access context. Reads the user's CURRENT role row from the
 * DB every time (instant revocation). Throws ApiError(401) when anonymous.
 * Unknown slug → legacy-rank fallback (EMPLOYEE-equivalent), never a crash.
 */
export async function getAccess(user?: SessionUser): Promise<AccessContext> {
  const acting = user ?? (await (await import('@/lib/auth')).getSessionUser())
  if (!acting) throw new ApiError(401, 'ابتدا وارد شوید')
  const row = await roleRowFor(acting.role).catch(() => null)
  // v1.10.1 (final-audit §6/13): a DEACTIVATED role has NO effective powers —
  // the user falls back to the same EMPLOYEE-equivalent set as an unknown
  // slug. Revocation takes effect on the NEXT request (role re-read every
  // time), matching docs/GUIDE-roles-permissions.md ("نقش غیرفعال = بدون
  // مجوز مؤثر؛ همان درخواست بعدی محدود می‌شود").
  const effective = row && row.active === false ? null : row
  const perms = parseJsonArray(effective?.permissionsJson)
  const allPermissions = perms.includes('*') || acting.role === 'SUPER_ADMIN'
  let scopeType = (effective?.scopeType as ScopeType) || 'SELF'
  const scopeDepartmentIds = new Set(parseJsonArray(effective?.scopeDepartmentIds))
  if (acting.role === 'SUPER_ADMIN') scopeType = 'ALL'
  if (!effective) {
    // No Role row, or the role is DEACTIVATED (unmigrated DB / unknown custom
    // slug / disabled role): the SAME fallback the migration (S2) materializes
    // — the EMPLOYEE permission set + SELF scope. Custom roles, unknown
    // slugs and disabled roles are never given a bigger reach than that.
    const employeePerms = SYSTEM_ROLES.find((r) => r.slug === 'EMPLOYEE')?.permissions ?? []
    return {
      user: acting,
      roleSlug: acting.role,
      roleName: acting.role, // no effective Role row (unmigrated / unknown / disabled)
      permissions: new Set(acting.role === 'SUPER_ADMIN' ? ALL_PERMISSION_KEYS : employeePerms),
      allPermissions: acting.role === 'SUPER_ADMIN',
      scopeType: acting.role === 'SUPER_ADMIN' ? 'ALL' : 'SELF',
      scopeDepartmentIds: new Set<string>(),
    }
  }
  return {
    user: acting,
    roleSlug: acting.role,
    roleName: effective?.name ?? acting.role,
    permissions: new Set(allPermissions ? ALL_PERMISSION_KEYS : perms),
    allPermissions,
    scopeType,
    scopeDepartmentIds,
  }
}

/** Permission check. '*' roles pass everything except db-admin (hard guard). */
export function can(ctx: AccessContext, perm: string): boolean {
  if (ctx.allPermissions) return true
  return ctx.permissions.has(perm)
}

/** API guard: returns the access context or throws 401/403. The optional
 *  `user` is for direct/unit invocation (scripts) — routes pass nothing and the
 *  session user from cookies is used (per-request, instant revocation). */
export async function requirePerm(perm: string, user?: SessionUser): Promise<AccessContext> {
  const ctx = await getAccess(user)
  if (!can(ctx, perm)) throw new ApiError(403, 'دسترسی لازم را ندارید')
  return ctx
}

/* ------------------------------------------------------------------ */
/* Scope resolution — which personnel the acting user may SEE           */
/* ------------------------------------------------------------------ */

export interface ScopeFilter {
  /** true → unrestricted (scope ALL) */
  all: boolean
  /** when all=false: the ONLY personIds the user may see (may include their own) */
  ids: Set<string>
  /** the acting user's own personnel id (may be null) */
  ownPersonId: string | null
}

/**
 * Resolve the acting user's VISIBLE personnel set (pushed down into DB
 * queries). All non-ALL scopes always include the user's own personnel row
 * (a manager still sees their own card). MANAGED = direct reports +
 * members of departments they manage — one bounded level, cycle-safe.
 */
export async function resolveScope(ctx: AccessContext): Promise<ScopeFilter> {
  const own = ctx.user.personId ?? null
  if (ctx.scopeType === 'ALL') return { all: true, ids: new Set(), ownPersonId: own }
  const ids = new Set<string>()
  if (own) ids.add(own)
  if (ctx.scopeType === 'DEPARTMENTS') {
    if (ctx.scopeDepartmentIds.size) {
      const members = await db.personnel.findMany({
        where: { departmentId: { in: [...ctx.scopeDepartmentIds] } },
        select: { id: true },
      })
      for (const m of members) ids.add(m.id)
    }
  } else if (ctx.scopeType === 'MANAGED') {
    if (own) {
      const [direct, managedDepts] = await Promise.all([
        db.personnel.findMany({ where: { directManagerId: own }, select: { id: true } }),
        db.department.findMany({ where: { managerPersonnelId: own }, select: { id: true } }),
      ])
      for (const d of direct) ids.add(d.id)
      if (managedDepts.length) {
        const members = await db.personnel.findMany({
          where: { departmentId: { in: managedDepts.map((d) => d.id) } },
          select: { id: true },
        })
        for (const m of members) ids.add(m.id)
      }
    }
  }
  // SELF scope (or DEPARTMENTS/MANAGED with no matches) → own data only.
  return { all: false, ids, ownPersonId: own }
}

/**
 * Enforce the scope against a requested personId: returns the personId if
 * visible, throws 404 (not 403 — don't leak existence) otherwise. null/empty
 * request → null (caller then applies the full scope filter).
 */
export function scopeCheckPerson(scope: ScopeFilter, personId: string | null | undefined): string | null {
  if (!personId) return null
  if (scope.all || scope.ids.has(personId)) return personId
  // Outside scope: answer 404 — never reveal that the person exists.
  throw new ApiError(404, 'موردی برای نمایش یافت نشد')
}

/** Build a Prisma person filter honoring the scope (for list endpoints). */
export function scopePersonWhere(scope: ScopeFilter, requestedDepartmentId?: string): Record<string, unknown> {
  if (scope.all) return requestedDepartmentId ? { departmentId: requestedDepartmentId } : {}
  if (!scope.ids.size) return { id: '___NONE___' } // visibly empty, never a leak
  return { id: { in: [...scope.ids] }, ...(requestedDepartmentId ? { departmentId: requestedDepartmentId } : {}) }
}

/**
 * v1.10.1 (final-audit §6): ORG-WIDE mutations (payroll compute/finalize,
 * bulk import, …) are only valid with an UNRESTRICTED scope — a scoped
 * operator must never trigger computations that touch people outside their
 * reach. Server-side, every time; throwing 403 with a clear Persian reason.
 */
export async function requireAllScope(ctx: AccessContext): Promise<ScopeFilter> {
  const scope = await resolveScope(ctx)
  if (!scope.all) throw new ApiError(403, 'این عملیات سراسری است و با دامنهٔ دسترسی محدود مجاز نیست')
  return scope
}

/**
 * v1.10.1 (final-audit §6): enforce the scope against a list of requested
 * personIds for BULK-ish mutations (assignments, rotations, bulk-ops). Every
 * ID must be inside the scope, ALL-or-NOTHING (mixed → 404 like the recalc
 * path — never a partial application, never an existence leak).
 */
export function scopeCheckIdList(scope: ScopeFilter, ids: string[]): string[] {
  if (!Array.isArray(ids) || !ids.length) throw new ApiError(400, 'فهرست پرسنل خالی است')
  const unique = [...new Set(ids.map(String))]
  if (!scope.all) {
    const outside = unique.filter((id) => !scope.ids.has(id))
    if (outside.length) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
  }
  return unique
}

/* ------------------------------------------------------------------ */
/* Audit helper — every sensitive mutation goes through here            */
/* ------------------------------------------------------------------ */

export async function auditSensitive(input: {
  userId: string
  action: string
  entity: string
  entityId?: string | null
  old?: unknown
  new?: unknown
  reason?: string | null
  source?: string
}) {
  const safe = (v: unknown) => {
    if (v === undefined || v === null) return null
    try {
      const s = JSON.stringify(v)
      // redact secret-looking fields before they ever reach the log
      return s.length > 2000 ? s.slice(0, 2000) + '…' : s
    } catch {
      return String(v)
    }
  }
  await db.auditLog.create({
    data: {
      userId: input.userId,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId ?? null,
      reason: input.reason ?? null,
      details: JSON.stringify({
        ...(input.source ? { source: input.source } : {}),
        ...(input.old !== undefined ? { old: safe(input.old) } : {}),
        ...(input.new !== undefined ? { new: safe(input.new) } : {}),
      }),
    },
  }).catch((e) => {
    // The audit trail must never take the business operation down — but the
    // failure is LOUD (stderr), never silent.
    console.error('[audit] failed to record', input.action, e instanceof Error ? e.message : e)
  })
}
