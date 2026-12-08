/**
 * v1.9.3 (§7.1/§7.2) — annual payroll rule seeding (DRAFT proposals only).
 * =====================================================================
 * The values below were EXTRACTED from publicly reported figures of the
 * official 1405/1404 wage bulletins (بخشنامهٔ مزد سالانه) as covered by
 * multiple independent sources. They are seeded with status=DRAFT and a
 * `source` reference — an ADMIN must review and APPROVE them inside the
 * payroll rules UI before any payroll computation uses them. The engine
 * never treats a DRAFT row as a legal number.
 *
 * Deliberately NOT seeded (no verified source found during the v1.9.3
 * research): 1405 insurance rates, insurance ceiling, tax exemption and tax
 * brackets. Those keys stay absent (= نامشخص) until the admin enters them
 * from official documents — the engine then warns instead of guessing.
 *
 * Sources (all read 2026-12-09):
 *   - https://bimeh.com/mag/work-laws (جدول کامل حقوق اداره کار 1405)
 *   - https://kartaban.com/blog/salary/worker-slr (جدول مقایسهٔ 1403-1405)
 *   - https://www.e-estekhdam.com/salary (حقوق و دستمزد کارگران ۱۴۰۵)
 *   - https://mohaseban.org/salary-1405
 */

import { PrismaClient, type Prisma } from '@prisma/client'
import { jalaliToMarker } from '@/lib/time'

export interface SeedRule {
  key: string
  value: number
  unit: string
  source: string
}

const SRC_1405 = 'https://bimeh.com/mag/work-laws + https://kartaban.com/blog/salary/worker-slr + https://www.e-estekhdam.com/salary'
const SRC_1404 = 'https://kartaban.com/blog/salary/worker-slr'

/** 1405 (current Jalali year at v1.9.3) — reported bulletin figures. */
export const RULES_1405: SeedRule[] = [
  { key: 'min_daily_wage', value: 5_541_850, unit: 'rial_per_day', source: SRC_1405 },
  { key: 'min_monthly_wage', value: 166_255_500, unit: 'rial_per_month', source: SRC_1405 },
  { key: 'hourly_wage', value: 756_050, unit: 'rial_per_hour', source: SRC_1405 },
  { key: 'housing_allowance', value: 30_000_000, unit: 'rial_per_month', source: SRC_1405 },
  { key: 'food_allowance', value: 22_000_000, unit: 'rial_per_month', source: SRC_1405 },
  { key: 'marriage_allowance', value: 5_000_000, unit: 'rial_per_month', source: SRC_1405 },
  { key: 'child_allowance', value: 16_625_550, unit: 'rial_per_month', source: SRC_1405 },
  { key: 'base_seniority', value: 5_000_000, unit: 'rial_per_month', source: SRC_1405 },
  // 1,058,470 (reported OT hourly) = 756,050 × 1.4 — the multiplier is the
  // stable legal form of the same number.
  { key: 'ot_premium_multiplier', value: 1.4, unit: 'multiplier', source: SRC_1405 },
  { key: 'wage_days_per_month', value: 30, unit: 'days', source: SRC_1405 },
  { key: 'work_hours_per_day', value: 7.33, unit: 'hours', source: SRC_1405 },
]

/** 1404 (previous year) — for historical payroll runs over last year's data. */
export const RULES_1404: SeedRule[] = [
  { key: 'min_daily_wage', value: 3_463_656, unit: 'rial_per_day', source: SRC_1404 },
  { key: 'min_monthly_wage', value: 103_909_680, unit: 'rial_per_month', source: SRC_1404 },
  { key: 'hourly_wage', value: 472_531, unit: 'rial_per_hour', source: SRC_1404 },
  { key: 'housing_allowance', value: 9_000_000, unit: 'rial_per_month', source: SRC_1404 },
  { key: 'food_allowance', value: 22_000_000, unit: 'rial_per_month', source: SRC_1404 },
  { key: 'base_seniority', value: 2_820_000, unit: 'rial_per_month', source: SRC_1404 },
  { key: 'ot_premium_multiplier', value: 1.4, unit: 'multiplier', source: SRC_1404 },
  { key: 'wage_days_per_month', value: 30, unit: 'days', source: SRC_1404 },
  { key: 'work_hours_per_day', value: 7.33, unit: 'hours', source: SRC_1404 },
]

const NOTE_FA =
  'مقدار پیشنهادی استخراج‌شده از منابع خبری مزد (بخشنامهٔ سالانه) — پیش از استفاده در محاسبات، توسط مدیر بررسی و تأیید شود.'

/**
 * Seed one Jalali year's DRAFT rules — ONLY MISSING (jYear, key) rows are
 * created; existing rows (approved, edited or rejected by the admin) are
 * never overwritten. Returns what happened (for the API response/audit).
 */
export async function seedPayrollYearRules(
  jYear: number,
  tx: Prisma.TransactionClient | PrismaClient,
): Promise<{ created: string[]; existing: string[] }> {
  const rules = jYear === 1404 ? RULES_1404 : jYear === 1405 ? RULES_1405 : []
  if (!rules.length) return { created: [], existing: [] }
  const effectiveFrom = jalaliToMarker(jYear, 1, 1)
  const created: string[] = []
  const existing: string[] = []
  for (const r of rules) {
    const has = await tx.payrollYearRule.findUnique({
      where: { jYear_key: { jYear, key: r.key } },
    })
    if (has) {
      existing.push(r.key)
      continue
    }
    await tx.payrollYearRule.create({
      data: {
        jYear,
        key: r.key,
        value: r.value,
        unit: r.unit,
        source: r.source,
        fetchedAt: new Date(),
        effectiveFrom,
        status: 'DRAFT',
        note: NOTE_FA,
      },
    })
    created.push(r.key)
  }
  return { created, existing }
}
