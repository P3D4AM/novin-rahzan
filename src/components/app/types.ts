'use client'

export type Role = 'SUPER_ADMIN' | 'ADMIN' | 'APPROVER' | 'EMPLOYEE'

export interface SessionUser {
  id: string
  username: string
  role: Role
  fullName: string
  personId: string | null
}

export interface Person {
  id: string
  personnelCode: string
  firstName: string
  lastName: string
  nationalId?: string | null
  fatherName?: string | null
  gender?: string | null
  birthDate?: string | null
  phone?: string | null
  email?: string | null
  address?: string | null
  photoUrl?: string | null
  departmentId?: string | null
  jobTitleId?: string | null
  employmentTypeId?: string | null
  hireDate?: string | null
  endDate?: string | null
  status: string
  pin?: string
  qrToken?: string
  deviceUserId?: number | null
  annualLeaveDays?: number
  defaultShiftId?: string | null
  notes?: string | null
  department?: { name: string } | null
  jobTitle?: { name: string } | null
  employmentType?: { name: string } | null
  defaultShift?: { id: string; name: string; color: string } | null
}

export interface ShiftSegmentT {
  id?: string
  order: number
  startMin: number
  endMin: number
  breakMin: number
}

export interface ShiftT {
  id: string
  name: string
  color: string
  type: string
  lateGraceMin: number
  earlyGraceMin: number
  // v1.9.3 (§5): tolerance rules — threshold gates activation, the FULL real
  // delay is multiplied by the coefficient (never the excess).
  lateRuleEnabled?: boolean
  lateMultiplier?: number
  earlyRuleEnabled?: boolean
  earlyMultiplier?: number
  // v1.9.3 (§6): per-shift overtime activation threshold — null = global setting
  overtimeThresholdMin?: number | null
  overtimeEligible: boolean
  isActive: boolean
  segments: ShiftSegmentT[]
}

export interface DailyRecordT {
  id: string
  personId: string
  date: string
  status: string
  shiftId?: string | null
  firstIn?: string | null
  lastOut?: string | null
  workedMinutes: number
  lateMinutes: number
  earlyLeaveMinutes: number
  overtimeMinutes: number
  payableOvertimeMinutes?: number
  missionMinutes?: number
  leaveTypeId?: string | null
  leaveMinutes: number
  nightMinutes?: number
  // v1.9.3 (§4): manager-review workflow
  reviewStatus?: 'NONE' | 'NEEDED' | 'RESOLVED'
  reviewNote?: string | null
  reviewOutcome?: string | null
  reviewedBy?: string | null
  reviewedAt?: string | null
  note?: string | null
  person?: { id: string; firstName: string; lastName: string; personnelCode: string; department?: { name: string } | null; jobTitle?: { name: string } | null }
  shift?: { id: string; name: string; color: string } | null
  leaveType?: { name: string; isSick?: boolean; isMission?: boolean } | null
}

export interface LeaveRequestT {
  id: string
  personId: string
  leaveTypeId: string
  kind: string
  startDateTime: string
  endDateTime: string
  durationMinutes: number
  reason?: string | null
  status: string
  decisionNote?: string | null
  decidedAt?: string | null
  createdAt: string
  // v1.9.3 (10): sick-leave certificate bookkeeping (isSick types only)
  certificateNumber?: string | null
  certificateIssuedAt?: string | null
  certificateStatus?: string
  sickCompensationStatus?: string
  certificates?: Array<{ id: string; fileName: string; sizeBytes: number; createdAt: string }>
  person?: { id: string; firstName: string; lastName: string; personnelCode: string }
  leaveType?: { id: string; name: string; color: string; paid: boolean; isSick?: boolean; isMission?: boolean }
}

export interface OvertimeT {
  id: string
  personId: string
  date: string
  minutes: number
  reason?: string | null
  status: string
  person?: { id: string; firstName: string; lastName: string; personnelCode: string }
}

export interface DeviceT {
  id: string
  name: string
  type: string
  /** v1.4.0: EXPLICIT driver/SDK family (SBXPC | FKATTEND) — never derived from the port */
  protocolFamily?: string
  ipAddress?: string | null
  port: number
  protocol: string
  location?: string | null
  serialNumber?: string | null
  /** v1.3.0: the password VALUE is never sent to the client — only this indicator */
  hasPassword?: boolean
  connTimeoutMs?: number
  machineNumber?: number
  sdkLicense?: number
  rtEnabled?: boolean
  rtPollSec?: number
  rtLastPollAt?: string | null
  lastSyncError?: string | null
  enabled: boolean
  status: string
  lastSyncAt?: string | null
  lastSyncCount: number
  lastLogAt?: string | null
  syncIntervalMin?: number
}

/** v1.4.0 (addendum P2): one row of the device sync history (DeviceSyncRun) */
export interface DeviceSyncRunT {
  id: string
  deviceId?: string | null
  deviceSerial: string
  sourceProtocol: string
  mode: string
  status: string
  startedAt: string
  finishedAt?: string | null
  recordsSeen: number
  recordsNew: number
  recordsDuplicate: number
  recordsUnmatched: number
  retries: number
  error?: string | null
  note?: string | null
}

export interface NotificationT {
  id: string
  title: string
  body: string
  type: string
  read: boolean
  createdAt: string
}

export interface Bootstrap {
  departments: { id: string; name: string; description?: string | null }[]
  jobTitles: { id: string; name: string }[]
  employmentTypes: { id: string; name: string }[]
  shifts: ShiftT[]
  rotations: { id: string; name: string; pattern: string; isActive: boolean }[]
  leaveTypes: { id: string; name: string; paid: boolean; color: string; requiresApproval: boolean; countsTowardsBalance: boolean; isMission: boolean; isSick?: boolean }[]
  devices: DeviceT[]
  users: { id: string; username: string; role: string; fullName: string; active: boolean; personnelId: string | null }[]
  rules: { id: string; type: string; enabled: boolean; thresholdMin: number; notifyRole: string }[]
  holidays: { id: string; date: string; title: string; type: string }[]
  settings: Record<string, string>
  today: { jy: number; jm: number; jd: number }
}

export const STATUS_FA: Record<string, string> = {
  PRESENT: 'حاضر',
  ABSENT: 'غایب',
  LEAVE: 'مرخصی',
  HOLIDAY: 'تعطیل رسمی',
  OFF: 'تعطیلی',
  INCOMPLETE: 'ناقص',
  PENDING: 'در انتظار',
  MISSION: 'مأموریت',
}

export const STATUS_COLOR: Record<string, string> = {
  PRESENT: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  ABSENT: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  LEAVE: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  HOLIDAY: 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200',
  OFF: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
  INCOMPLETE: 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200',
  PENDING: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  MISSION: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900 dark:text-cyan-200',
}

/** v1.9.3 (§3) — DISPLAY status of a daily row: the engine status enriched
 *  with the day's minutes/type/review flag. Each has a distinct color usable
 *  in light & dark themes (DAY_DISPLAY_COLOR below) + the legend component. */
export type DayDisplayStatus =
  | 'NORMAL' // روز عادی (حاضر بدون تأخیر/تعجیل)
  | 'LATE' // تأخیر
  | 'EARLY' // تعجیل
  | 'ABSENT' // غیبت
  | 'HOLIDAY' // تعطیل
  | 'OFF' // تعطیلی
  | 'LEAVE_ANNUAL' // مرخصی استحقاقی
  | 'LEAVE_SICK' // مرخصی استعلاجی
  | 'MISSION' // مأموریت
  | 'INCOMPLETE' // ناقص
  | 'PENDING' // در انتظار
  | 'REVIEW' // نیازمند بازبینی

export const DAY_DISPLAY_FA: Record<DayDisplayStatus, string> = {
  NORMAL: 'روز عادی',
  LATE: 'تأخیر',
  EARLY: 'تعجیل',
  ABSENT: 'غیبت',
  HOLIDAY: 'تعطیل',
  OFF: 'تعطیلی',
  LEAVE_ANNUAL: 'مرخصی استحقاقی',
  LEAVE_SICK: 'مرخصی استعلاجی',
  MISSION: 'مأموریت',
  INCOMPLETE: 'ناقص',
  PENDING: 'در انتظار',
  REVIEW: 'نیازمند بازبینی',
}

export const DAY_DISPLAY_COLOR: Record<DayDisplayStatus, string> = {
  NORMAL: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  LATE: 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200',
  EARLY: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200',
  ABSENT: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  HOLIDAY: 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200',
  OFF: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
  LEAVE_ANNUAL: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  LEAVE_SICK: 'bg-rose-100 text-rose-800 dark:bg-rose-900 dark:text-rose-200',
  MISSION: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900 dark:text-cyan-200',
  INCOMPLETE: 'bg-orange-200 text-orange-900 dark:bg-orange-900/70 dark:text-orange-100',
  PENDING: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  REVIEW: 'bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-900 dark:text-fuchsia-200',
}

/** Derive the display status of a daily row (order matters: review > leave type
 *  > late/early > engine status). Review-needed wins ONLY as an extra badge —
 *  the base color keeps describing the day itself; this function is used for
 *  the STATUS CELL while the review badge is rendered separately. */
export function dayDisplayStatus(
  r: { status: string; lateMinutes: number; earlyLeaveMinutes: number; leaveTypeName?: string | null; leaveTypeSick?: boolean | null },
): DayDisplayStatus {
  if (r.status === 'LEAVE') return r.leaveTypeSick ? 'LEAVE_SICK' : 'LEAVE_ANNUAL'
  if (r.status === 'MISSION') return 'MISSION'
  if (r.status === 'HOLIDAY') return 'HOLIDAY'
  if (r.status === 'OFF') return 'OFF'
  if (r.status === 'ABSENT') return 'ABSENT'
  if (r.status === 'INCOMPLETE') return 'INCOMPLETE'
  if (r.status === 'PENDING') return 'PENDING'
  if (r.lateMinutes > 0) return 'LATE'
  if (r.earlyLeaveMinutes > 0) return 'EARLY'
  return 'NORMAL'
}

/** Review-outcome categories (the manager's CHOICE — never auto-diagnosed). */
export const REVIEW_OUTCOME_FA: Record<string, string> = {
  WRONG_FINGER: 'اشتباه در انگشت‌زدن',
  REAL_EXIT_RETURN: 'خروج و بازگشت واقعی',
  RE_REGISTER: 'ثبت مجدد',
  INCOMPLETE_PUNCH: 'تردد ناقص',
  OTHER: 'سایر موارد',
}

export const REVIEW_OUTCOMES = ['WRONG_FINGER', 'REAL_EXIT_RETURN', 'RE_REGISTER', 'INCOMPLETE_PUNCH', 'OTHER'] as const

export const ROLE_FA: Record<Role, string> = {
  SUPER_ADMIN: 'مدیر ارشد',
  ADMIN: 'مدیر منابع انسانی',
  APPROVER: 'تأییدکننده',
  EMPLOYEE: 'کارمند',
}

export async function api<T = unknown>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) } })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error || `خطا (${res.status})`)
  return data as T
}

export function full_name(p?: { firstName?: string; lastName?: string } | null): string {
  return p ? `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim() : '-'
}
