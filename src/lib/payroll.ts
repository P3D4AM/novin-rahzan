/**
 * v1.9.3 (§7) — PAYROLL ENGINE (حقوق و دستمزد).
 * =====================================================================
 * PURE module: no database access, no clock reads, no randomness. The payroll
 * engine is deliberately INDEPENDENT of the attendance engine — it only
 * CONSUMES the derived workday aggregates (DailyAttendance rows projected
 * into WorkdayAggregates by the caller). It never reads PunchRecord/RawPunch
 * and the attendance engine never imports this module (no cycles, no shared
 * mutable state).
 *
 * LEGAL-NUMBER POLICY (the task's hard rule):
 *   NO legal amount is guessed. Every legally-sourced number comes from an
 *   APPROVED PayrollYearRule (admin-reviewed, with a source reference). A
 *   missing/unknown rule produces an explicit WARNING and a zero/skipped
 *   line — never a fabricated value. Company policy defaults (overtime rate
 *   multipliers etc.) are Settings, clearly labelled as company policy, not
 *   as law.
 *
 * EXPLAINABILITY: every earnings/deductions line carries a `formula` string
 * naming its inputs, so the manager can see exactly how each amount arose.
 */

/* ------------------------------------------------------------------ */
/* Rule-key registry (extensible — §7.2)                              */
/* ------------------------------------------------------------------ */

export type RuleUnit =
  | 'rial_per_day'
  | 'rial_per_month'
  | 'rial_per_hour'
  | 'rial'
  | 'multiplier'
  | 'percent'
  | 'structure'
  | 'days'
  | 'hours'

export interface RuleKeyDef {
  key: string
  fa: string
  unit: RuleUnit
  category: 'wage' | 'allowance' | 'overtime' | 'insurance' | 'tax' | 'other'
  /** Short Persian explanation for the admin UI (what this key controls). */
  hint?: string
  /** v1.10.1 (final-audit §9-R1): POINTER to the OFFICIAL body that publishes
   *  this figure (وزارت تعاون/سازمان تأمین اجتماعی/سازمان امور مالیاتی) —
   *  the admin enters and approves the value against the right bulletin; the
   *  seed's secondary-site sources are explicitly marked DRAFT until then. */
  officialRef?: string
}

/** The registry of year-rule keys the engine understands. Extensible: the
 *  admin may store additional keys (they are preserved; the engine ignores
 *  unknown keys it does not consume yet). */
export const PAYROLL_RULE_KEYS: RuleKeyDef[] = [
  { key: 'min_daily_wage', fa: 'حداقل مزد روزانه', unit: 'rial_per_day', category: 'wage', officialRef: 'بخشنامهٔ مزد حداقل — وزارت تعاون، کار و رفاه اجتماعی (mcls.gov.ir)' },
  { key: 'min_monthly_wage', fa: 'حداقل مزد ماهانه', unit: 'rial_per_month', category: 'wage', officialRef: 'بخشنامهٔ مزد حداقل — وزارت تعاون، کار و رفاه اجتماعی (mcls.gov.ir)' },
  { key: 'hourly_wage', fa: 'مزد ساعتی', unit: 'rial_per_hour', category: 'wage', officialRef: 'مزد ساعتی = مزد روزانه ÷ ساعت کار (موضوع ۳۶ قانون کار) — وزارت تعاون، کار و رفاه اجتماعی' },
  { key: 'wage_days_per_month', fa: 'مبنای روزهای ماه برای مزد', unit: 'days', category: 'wage', hint: 'پیش‌فرض ۳۰' },
  { key: 'work_hours_per_day', fa: 'ساعت کار روزانه', unit: 'hours', category: 'wage', hint: 'پیش‌فرض ۷.۳۳ — مزد ساعتی = مزد روزانه ÷ این عدد' },
  { key: 'base_seniority', fa: 'پایه سنوات', unit: 'rial_per_month', category: 'allowance', officialRef: 'جدول پایه سنوات — شورای عالی کار / وزارت تعاون، کار و رفاه اجتماعی' },
  { key: 'housing_allowance', fa: 'حق مسکن', unit: 'rial_per_month', category: 'allowance', officialRef: 'بخشنامهٔ شورای عالی کار — وزارت تعاون، کار و رفاه اجتماعی (mcls.gov.ir)' },
  { key: 'food_allowance', fa: 'بن کارگری', unit: 'rial_per_month', category: 'allowance', officialRef: 'بخشنامهٔ شورای عالی کار — وزارت تعاون، کار و رفاه اجتماعی (mcls.gov.ir)' },
  { key: 'child_allowance', fa: 'حق اولاد (هر فرزند)', unit: 'rial_per_month', category: 'allowance' },
  { key: 'marriage_allowance', fa: 'حق تاهل', unit: 'rial_per_month', category: 'allowance' },
  { key: 'ot_premium_multiplier', fa: 'ضریب قانونی اضافه‌کاری', unit: 'multiplier', category: 'overtime', officialRef: 'موضوع ۵۹ قانون کار (۴۰٪ اضافه بر مزد هر ساعت) — وزارت تعاون، کار و رفاه اجتماعی' },
  { key: 'night_premium_multiplier', fa: 'ضریب قانونی شب‌کاری', unit: 'multiplier', category: 'overtime', officialRef: 'موضوع ۵۸ قانون کار (۳۵٪ اضافه بر مزد) — وزارت تعاون، کار و رفاه اجتماعی' },
  { key: 'holiday_premium_multiplier', fa: 'ضریب قانونی تعطیل‌کاری', unit: 'multiplier', category: 'overtime', officialRef: 'موضوع ۶۲ قانون کار — وزارت تعاون، کار و رفاه اجتماعی' },
  { key: 'eidi_cap', fa: 'سقف عیدی', unit: 'rial', category: 'other', officialRef: 'سقف معافیت عیدی — سازمان امور مالیاتی / بخشنامه‌های سالانه (intamedia.ir)' },
  { key: 'insurance_employee_rate', fa: 'نرخ بیمه سهم کارگر', unit: 'percent', category: 'insurance', hint: 'درصد — مثلاً 7 یعنی ۷٪', officialRef: 'سازمان تأمین اجتماعی (tamin.ir) — قانون تأمین اجتماعی، ماده ۱۴۷' },
  { key: 'insurance_employer_rate', fa: 'نرخ بیمه سهم کارفرما', unit: 'percent', category: 'insurance', officialRef: 'سازمان تأمین اجتماعی (tamin.ir) — قانون تأمین اجتماعی، ماده ۱۴۷' },
  { key: 'insurance_ceiling', fa: 'سقف مشمول بیمه (ماهانه)', unit: 'rial_per_month', category: 'insurance', officialRef: 'سقف دستمزد مشمول بیمه — سازمان تأمین اجتماعی (tamin.ir)' },
  { key: 'tax_monthly_exemption', fa: 'معافیت مالیاتی ماهانه', unit: 'rial_per_month', category: 'tax', officialRef: 'لایحهٔ قانونی نرخ صفر/معافیت سالانه — سازمان امور مالیاتی (intamedia.ir)' },
  {
    key: 'tax_brackets',
    fa: 'جدول نرخ‌های مالیات حقوق',
    unit: 'structure',
    category: 'tax',
    hint: 'ساختار JSON: [{"upTo": 100000000, "rate": 10}, ...] — upTo=null یعنی تا بی‌نهایت',
    officialRef: 'جدول نرخ‌های مالیات سالانهٔ حقوق — سازمان امور مالیاتی (intamedia.ir)',
  },
]

/* ------------------------------------------------------------------ */
/* Input shapes                                                        */
/* ------------------------------------------------------------------ */

export interface YearRuleValue {
  /** null = نامشخص (unknown) — the engine warns and refuses to fabricate. */
  value: number | null
  unit: string
  /** structured value (tax brackets etc.). */
  valueJson?: unknown
}

/** APPROVED rules of one Jalali year, keyed by rule key. */
export type YearRules = Record<string, YearRuleValue>

export interface OtherAllowance {
  key: string
  label: string
  amount: number
  /** subject to insurance (default true) */
  insuranceSubject?: boolean
  /** subject to income tax (default true) */
  taxSubject?: boolean
}

export interface OtherDeduction {
  key: string
  label: string
  amount: number
}

/** The employee's salary profile (a SalaryProfile row AS OF the period). */
export interface SalaryProfileLite {
  personnelId: string
  contractType: string // FULL_TIME | PART_TIME | TEMP | CONTRACTOR
  baseSalaryMonthly: number
  dailyWage: number | null
  housingAllowance: number
  foodAllowance: number
  childAllowance: number
  childCount: number
  baseSeniority: number
  otherAllowances: OtherAllowance[]
  otherDeductions: OtherDeduction[]
  insuranceStatus: string // INSURED | NOT_INSURED | EXEMPT
  taxStatus: string // TAXABLE | EXEMPT
  otPayMethod: string | null // FIXED_HOURLY | WAGE_MULTIPLIER | LEGAL | null(company default)
  otFixedHourly: number | null
  otWageMultiplier: number | null
}

/** Workday aggregates of one Jalali month for one employee (from
 *  DailyAttendance + leave-type classification; produced by the caller). */
export interface WorkdayAggregates {
  daysInMonth: number
  presentDays: number
  absentDays: number
  leaveDaysAnnual: number
  leaveDaysSick: number
  leaveDaysUnpaid: number
  missionDays: number
  workedMinutes: number
  lateMinutes: number
  earlyMinutes: number
  /** actual overtime minutes on normal workdays (engine's min_excess value). */
  overtimeMinutes: number
  /** overtime minutes on holiday/off days (all valid work there is OT). */
  holidayOvertimeMinutes: number
  /** minutes worked inside 22:00–06:00. */
  nightMinutes: number
}

/** Company-policy payroll settings (Setting table; NOT legal claims). */
export interface PayrollCompanySettings {
  /** default overtime pay method: FIXED_HOURLY | WAGE_MULTIPLIER | LEGAL */
  otPayMethod: string
  /** rial per OT hour when method=FIXED_HOURLY (company default). */
  otFixedHourly: number
  /** multiplier on hourly wage for normal-day OT (company default, e.g. 1.4). */
  otRateNormal: number
  /** multiplier for Friday/holiday OT (company default, e.g. 2.0). */
  otRateHoliday: number
  /** multiplier for night work 22:00–06:00 (company default, e.g. 1.35 —
   *  the premium part is multiplier − 1). */
  otRateNight: number
}

export const DEFAULT_PAYROLL_SETTINGS: PayrollCompanySettings = {
  otPayMethod: 'WAGE_MULTIPLIER',
  otFixedHourly: 0,
  otRateNormal: 1.4,
  otRateHoliday: 2.0,
  otRateNight: 1.35,
}

/* ------------------------------------------------------------------ */
/* Output shapes                                                       */
/* ------------------------------------------------------------------ */

export interface PayLineItem {
  key: string
  label: string
  /** human-readable formula naming the inputs (explainability, §7.5). */
  formula: string
  amount: number
  insuranceSubject: boolean
  taxSubject: boolean
  /** where a number came from ('profile' | 'settings' | `rule:<key>`). */
  source?: string
}

export interface PayrollLineResult {
  earnings: PayLineItem[]
  deductions: PayLineItem[]
  grossEarnings: number
  totalDeductions: number
  netPay: number
  /** Persian warnings (missing rules, zero rates, ...). */
  warnings: string[]
  /** derived intermediates (for the payslip explanation block). */
  derived: {
    dailyWage: number
    hourlyWage: number
    payableDays: number
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const rial = (n: number) => Math.max(0, Math.round(Number.isFinite(n) ? n : 0))

interface TaxBracket {
  upTo: number | null
  rate: number // percent
}

function parseBrackets(v: unknown): TaxBracket[] | null {
  if (!Array.isArray(v) || v.length === 0) return null
  const out: TaxBracket[] = []
  for (const b of v) {
    if (b && typeof b === 'object' && typeof (b as TaxBracket).rate === 'number') {
      out.push({ upTo: typeof (b as TaxBracket).upTo === 'number' ? (b as TaxBracket).upTo : null, rate: (b as TaxBracket).rate })
    }
  }
  return out.length ? out : null
}

/** Progressive tax over a taxable base using annualized?? — NO: the brackets
 *  are MONTHLY here (the stored structure is whatever the admin entered for
 *  `tax_brackets`; the formula shown to the manager documents this). */
function progressiveTax(taxableBase: number, brackets: TaxBracket[]): number {
  let remaining = Math.max(0, taxableBase)
  let lower = 0
  let tax = 0
  for (const b of brackets) {
    if (remaining <= 0) break
    const span = b.upTo === null ? remaining : Math.min(remaining, b.upTo - lower)
    if (span > 0) {
      tax += (span * b.rate) / 100
      remaining -= span
    }
    if (b.upTo !== null) lower = b.upTo
  }
  return tax
}

/* ------------------------------------------------------------------ */
/* The engine                                                          */
/* ------------------------------------------------------------------ */

export function computePayrollLine(input: {
  profile: SalaryProfileLite
  aggregates: WorkdayAggregates
  rules: YearRules
  settings?: Partial<PayrollCompanySettings>
}): PayrollLineResult {
  const { profile: p, aggregates: a } = input
  const settings: PayrollCompanySettings = { ...DEFAULT_PAYROLL_SETTINGS, ...(input.settings ?? {}) }
  const warnings: string[] = []
  const earnings: PayLineItem[] = []
  const deductions: PayLineItem[] = []

  /* ---- wage basis ---- */
  const wageDays = (() => {
    const r = input.rules['wage_days_per_month']
    return r && typeof r.value === 'number' && r.value > 0 ? r.value : 30
  })()
  const hoursPerDay = (() => {
    const r = input.rules['work_hours_per_day']
    return r && typeof r.value === 'number' && r.value > 0 ? r.value : 7.33
  })()

  const dailyWage = p.dailyWage != null && p.dailyWage > 0 ? Math.round(p.dailyWage) : rial(p.baseSalaryMonthly / wageDays)
  const hourlyWage = rial(dailyWage / hoursPerDay)

  /* ---- base pay ---- */
  let basePay = 0
  let payableDays = 0
  if (p.contractType === 'PART_TIME') {
    basePay = rial((hourlyWage * a.workedMinutes) / 60)
    earnings.push({
      key: 'base_wage',
      label: 'مزد (ساعتی — پاره‌وقت)',
      formula: `${hourlyWage.toLocaleString('en-US')} ریال/ساعت × ${(a.workedMinutes / 60).toFixed(2)} ساعت کارکرد`,
      amount: basePay,
      insuranceSubject: true,
      taxSubject: true,
      source: 'profile',
    })
  } else {
    // paid leave (annual + paid sick) and mission days count as payable;
    // absence and UNPAID leave days deduct a day's wage each.
    payableDays = Math.max(
      0,
      rial((a.daysInMonth - a.absentDays - a.leaveDaysUnpaid) * 100) / 100,
    )
    basePay = rial(dailyWage * payableDays)
    earnings.push({
      key: 'base_wage',
      label: 'مزد پایه',
      formula: `${dailyWage.toLocaleString('en-US')} ریال/روز × ${payableDays} روز مشمول (${a.daysInMonth} روز ماه − ${a.absentDays} غیبت − ${a.leaveDaysUnpaid} مرخصی بدون حقوق)`,
      amount: basePay,
      insuranceSubject: true,
      taxSubject: true,
      source: 'profile',
    })
  }

  /* ---- fixed allowances (each line separately coloured/subject-flagged) ---- */
  const pushAllowance = (
    key: string,
    label: string,
    amount: number,
    formula: string,
    insuranceSubject: boolean,
    taxSubject: boolean,
  ) => {
    if (amount <= 0) return
    earnings.push({ key, label, formula, amount: rial(amount), insuranceSubject, taxSubject, source: 'profile' })
  }
  pushAllowance('housing', 'حق مسکن', p.housingAllowance, `ثابت پروفایل: ${p.housingAllowance.toLocaleString('en-US')} ریال`, false, false)
  pushAllowance('food', 'بن کارگری', p.foodAllowance, `ثابت پروفایل: ${p.foodAllowance.toLocaleString('en-US')} ریال`, false, false)
  pushAllowance(
    'child_allowance',
    'حق اولاد',
    p.childAllowance * Math.max(0, Math.round(p.childCount)),
    `${p.childAllowance.toLocaleString('en-US')} ریال × ${Math.max(0, Math.round(p.childCount))} فرزند مشمول`,
    false,
    false,
  )
  pushAllowance('base_seniority', 'پایه سنوات', p.baseSeniority, `ثابت پروفایل: ${p.baseSeniority.toLocaleString('en-US')} ریال`, false, false)
  for (const o of p.otherAllowances) {
    pushAllowance(
      `other:${o.key}`,
      o.label,
      o.amount,
      `مزایای ثابت توافقی: ${o.amount.toLocaleString('en-US')} ریال`,
      o.insuranceSubject !== false,
      o.taxSubject !== false,
    )
  }

  /* ---- overtime (§6: three methods; LEGAL reads APPROVED year rules) ---- */
  const otMethod = p.otPayMethod ?? settings.otPayMethod
  const otHours = a.overtimeMinutes / 60
  const holidayOtHours = a.holidayOvertimeMinutes / 60
  const nightHours = a.nightMinutes / 60

  const otRateFor = (kind: 'normal' | 'holiday'): { ratePerHour: number | null; note: string } => {
    if (otMethod === 'FIXED_HOURLY') {
      const fixed = p.otFixedHourly ?? settings.otFixedHourly
      if (!(fixed > 0)) return { ratePerHour: null, note: 'مبلغ ساعتی اضافه‌کاری تنظیم نشده' }
      return { ratePerHour: fixed, note: `مبلغ ثابت ${fixed.toLocaleString('en-US')} ریال/ساعت` }
    }
    if (otMethod === 'LEGAL') {
      const ruleKey = kind === 'holiday' ? 'holiday_premium_multiplier' : 'ot_premium_multiplier'
      const r = input.rules[ruleKey]
      if (!r || typeof r.value !== 'number' || r.value <= 0) {
        return { ratePerHour: null, note: `ضریب قانونی (${ruleKey}) برای این سال تأیید نشده` }
      }
      return { ratePerHour: rial(hourlyWage * r.value), note: `نرخ قانونی: مزد ساعتی × ${r.value}` }
    }
    // WAGE_MULTIPLIER (company policy default)
    const m = kind === 'holiday' ? settings.otRateHoliday : p.otWageMultiplier ?? settings.otRateNormal
    if (!(m > 0)) return { ratePerHour: null, note: 'ضریب اضافه‌کاری تنظیم نشده' }
    return { ratePerHour: rial(hourlyWage * m), note: `مزد ساعتی × ${m}` }
  }

  if (otHours > 0) {
    const { ratePerHour, note } = otRateFor('normal')
    if (ratePerHour == null) {
      warnings.push(`اضافه‌کاری روز عادی محاسبه نشد: ${note}`)
    } else {
      earnings.push({
        key: 'ot_normal',
        label: 'اضافه‌کاری (روز عادی)',
        formula: `${otHours.toFixed(2)} ساعت × ${ratePerHour.toLocaleString('en-US')} ریال (${note})`,
        amount: rial(otHours * ratePerHour),
        insuranceSubject: true,
        taxSubject: true,
        source: otMethod === 'LEGAL' ? 'rule:ot_premium_multiplier' : 'settings',
      })
    }
  }
  if (holidayOtHours > 0) {
    const { ratePerHour, note } = otRateFor('holiday')
    if (ratePerHour == null) {
      warnings.push(`اضافه‌کاری تعطیل محاسبه نشد: ${note}`)
    } else {
      earnings.push({
        key: 'ot_holiday',
        label: 'تعطیل‌کاری',
        formula: `${holidayOtHours.toFixed(2)} ساعت × ${ratePerHour.toLocaleString('en-US')} ریال (${note})`,
        amount: rial(holidayOtHours * ratePerHour),
        insuranceSubject: true,
        taxSubject: true,
        source: otMethod === 'LEGAL' ? 'rule:holiday_premium_multiplier' : 'settings',
      })
    }
  }
  if (nightHours > 0) {
    // night PREMIUM: the extra share above the plain hourly wage already paid
    // inside base/OT lines (premium factor = multiplier − 1).
    let premiumFactor: number | null = null
    let note = ''
    if (otMethod === 'LEGAL') {
      const r = input.rules['night_premium_multiplier']
      if (r && typeof r.value === 'number' && r.value > 1) {
        premiumFactor = r.value - 1
        note = `ضریب قانونی شب‌کاری ${r.value}`
      } else {
        warnings.push('شب‌کاری محاسبه نشد: ضریب قانونی شب‌کاری (night_premium_multiplier) برای این سال تأیید نشده')
      }
    } else {
      const m = settings.otRateNight
      if (m > 1) {
        premiumFactor = m - 1
        note = `سیاست شرکت: ضریب ${m}`
      }
    }
    if (premiumFactor != null && premiumFactor > 0) {
      earnings.push({
        key: 'night_premium',
        label: 'شب‌کاری (۲۲ تا ۶)',
        formula: `${nightHours.toFixed(2)} ساعت × ${hourlyWage.toLocaleString('en-US')} ریال × ${premiumFactor.toFixed(2)} (${note})`,
        amount: rial(nightHours * hourlyWage * premiumFactor),
        insuranceSubject: true,
        taxSubject: true,
        source: otMethod === 'LEGAL' ? 'rule:night_premium_multiplier' : 'settings',
      })
    }
  }

  /* ---- insurance (employee share) ---- */
  if (p.insuranceStatus === 'INSURED') {
    const rate = input.rules['insurance_employee_rate']
    const ratePct = rate && typeof rate.value === 'number' && rate.value > 0 ? rate.value : null
    if (ratePct == null) {
      warnings.push('بیمه سهم کارگر صفر اعمال شد: نرخ بیمه (insurance_employee_rate) برای این سال ثبت/تأیید نشده')
    } else {
      let insBase = earnings.filter((e) => e.insuranceSubject).reduce((s, e) => s + e.amount, 0)
      const ceiling = input.rules['insurance_ceiling']
      if (ceiling && typeof ceiling.value === 'number' && ceiling.value > 0 && insBase > ceiling.value) {
        insBase = ceiling.value
      }
      const insAmount = rial((insBase * ratePct) / 100)
      if (insAmount > 0) {
        deductions.push({
          key: 'insurance',
          label: `بیمه تأمین اجتماعی (سهم کارگر ${ratePct}٪)`,
          formula: `${insBase.toLocaleString('en-US')} ریال مبنا × ${ratePct}٪`,
          amount: insAmount,
          insuranceSubject: false,
          taxSubject: false,
          source: 'rule:insurance_employee_rate',
        })
      }
    }
  }

  /* ---- income tax ---- */
  if (p.taxStatus === 'TAXABLE') {
    const exemptionRule = input.rules['tax_monthly_exemption']
    const exemption = exemptionRule && typeof exemptionRule.value === 'number' && exemptionRule.value > 0 ? exemptionRule.value : 0
    if (exemption === 0) {
      warnings.push('معافیت مالیاتی ماهانه صفر اعمال شد: مقدار (tax_monthly_exemption) برای این سال ثبت/تأیید نشده')
    }
    const taxableGross = earnings.filter((e) => e.taxSubject).reduce((s, e) => s + e.amount, 0)
    const taxableBase = Math.max(0, taxableGross - exemption)
    const brackets = parseBrackets(input.rules['tax_brackets']?.valueJson)
    if (!brackets && taxableBase > 0) {
      warnings.push('مالیات حقوق صفر اعمال شد: جدول نرخ‌های مالیاتی (tax_brackets) برای این سال ثبت/تأیید نشده')
    } else if (brackets && taxableBase > 0) {
      const tax = rial(progressiveTax(taxableBase, brackets))
      if (tax > 0) {
        deductions.push({
          key: 'income_tax',
          label: 'مالیات حقوق',
          formula: `مشمول مالیات ${(taxableGross - exemption > 0 ? taxableGross - exemption : 0).toLocaleString('en-US')} ریال (مجموع مشمول ${taxableGross.toLocaleString('en-US')} − معافیت ${exemption.toLocaleString('en-US')}) طبق جدول نرخ‌های سال`,
          amount: tax,
          insuranceSubject: false,
          taxSubject: false,
          source: 'rule:tax_brackets',
        })
      }
    }
  }

  /* ---- agreed deductions ---- */
  for (const d of p.otherDeductions) {
    if (d.amount > 0) {
      deductions.push({
        key: `other:${d.key}`,
        label: d.label,
        formula: `کسور توافقی: ${d.amount.toLocaleString('en-US')} ریال`,
        amount: rial(d.amount),
        insuranceSubject: false,
        taxSubject: false,
        source: 'profile',
      })
    }
  }

  const grossEarnings = earnings.reduce((s, e) => s + e.amount, 0)
  const totalDeductions = deductions.reduce((s, d) => s + d.amount, 0)
  return {
    earnings,
    deductions,
    grossEarnings,
    totalDeductions,
    netPay: grossEarnings - totalDeductions,
    warnings,
    derived: { dailyWage, hourlyWage, payableDays },
  }
}

/* ------------------------------------------------------------------ */
/* Effective-dated profile resolution (like DefaultShiftHistory)        */
/* ------------------------------------------------------------------ */

export interface ProfilePeriod {
  effectiveFrom: Date
  effectiveTo: Date | null
  [k: string]: unknown
}

/** Resolve the profile effective ON a day: the latest effectiveFrom ≤ day
 *  whose effectiveTo (if set) is still > day. Older periods are history. */
export function resolveProfileAt<T extends ProfilePeriod>(profiles: T[], day: Date): T | null {
  let best: T | null = null
  for (const pr of profiles) {
    if (pr.effectiveFrom.getTime() > day.getTime()) continue
    if (pr.effectiveTo != null && pr.effectiveTo.getTime() <= day.getTime()) continue
    if (!best || pr.effectiveFrom.getTime() > best.effectiveFrom.getTime()) best = pr
  }
  return best
}
