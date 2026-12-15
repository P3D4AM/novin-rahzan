import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { fail } from '@/lib/api'
import { requirePerm, can, resolveScope } from '@/lib/rbac'
import { buildReportWorkbook, xlsxResponse } from '@/lib/report-export'
import { faDigits } from '@/lib/jalali'

/**
 * v1.10.1 (final-audit §3-item2) — personnel list Excel export.
 *
 * The v1.10.0 export was a client-side SheetJS file with NO RTL, NO styling
 * and raw Latin-digit dates — outside the unified export standard. It now runs
 * through the same server-side builder as every other report (RTL view,
 * Vazirmatn, Persian headers/labels, Jalali digits, frozen header, legend
 * sheet) and is ORG-SCOPE bounded server-side: a scoped viewer exports only
 * their subset, sensitive fields (national id / phone / address) only with
 * personnel.view_sensitive, exactly like the list view.
 *
 * GET ?export=xlsx — permission: personnel.export (checked by the UI too).
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requirePerm('personnel.export')
    const scope = await resolveScope(ctx)
    const canSensitive = can(ctx, 'personnel.view_sensitive')
    const departmentId = req.nextUrl.searchParams.get('departmentId') || ''

    // scope-bounded person set (a scoped viewer exports ONLY their subset;
    // an empty scope is visibly empty — never a leak)
    const visibleIds = scope.all ? null : [...(scope.ids.size ? scope.ids : new Set(['___NONE___']) )]
    const persons = await db.personnel.findMany({
      where: {
        ...(visibleIds ? { id: { in: visibleIds } } : {}),
        ...(departmentId ? { departmentId } : {}),
      },
      include: {
        department: { select: { name: true } },
        jobTitle: { select: { name: true } },
        employmentType: { select: { name: true } },
        defaultShift: { select: { name: true } },
      },
      orderBy: { personnelCode: 'asc' },
      take: 10000,
    })

    const rows = persons.map((p) => ({
      code: p.personnelCode,
      firstName: p.firstName,
      lastName: p.lastName,
      nationalId: canSensitive ? (p.nationalId ?? '—') : '—',
      phone: canSensitive ? (p.phone ?? '—') : '—',
      department: p.department?.name ?? '—',
      jobTitle: p.jobTitle?.name ?? '—',
      employmentType: p.employmentType?.name ?? '—',
      shift: p.defaultShift?.name ?? '—',
      // stored as a Jalali string (schema comment) — Persian digits for display
      hireDate: p.hireDate ? faDigits(p.hireDate) : '—',
      status: p.status === 'ACTIVE' ? 'فعال' : p.status === 'INACTIVE' ? 'غیرفعال' : 'قطع همکاری',
    }))

    const orgName = (await db.setting.findUnique({ where: { id: 'org_name' } }))?.value ?? 'حضور+'
    const buf = await buildReportWorkbook({
      orgName,
      reportTitle: 'فهرست پرسنل',
      rangeLabel: `${faDigits(persons.length)} نفر${scope.all ? '' : ' (در محدودهٔ دسترسی شما)'}`,
      actingUser: ctx.user.fullName,
      sheetName: 'پرسنل',
      columns: [
        { key: 'code', fa: 'کد پرسنلی', width: 12 },
        { key: 'firstName', fa: 'نام', width: 16 },
        { key: 'lastName', fa: 'نام خانوادگی', width: 20 },
        { key: 'nationalId', fa: 'کد ملی', width: 14 },
        { key: 'phone', fa: 'موبایل', width: 14 },
        { key: 'department', fa: 'دپارتمان', width: 16 },
        { key: 'jobTitle', fa: 'عنوان شغلی', width: 16 },
        { key: 'employmentType', fa: 'نوع استخدام', width: 14 },
        { key: 'shift', fa: 'شیفت پیش‌فرض', width: 14 },
        { key: 'hireDate', fa: 'تاریخ استخدام (شمسی)', width: 18 },
        { key: 'status', fa: 'وضعیت', width: 12 },
      ],
      rows,
      statusOf: () => null,
      summaryRows: [
        { label: 'تعداد پرسنل', value: faDigits(String(persons.length)) },
        { label: 'فعال', value: faDigits(String(persons.filter((p) => p.status === 'ACTIVE').length)) },
      ],
      notes: [
        ...(canSensitive ? [] : ['ستون‌های «کد ملی» و «موبایل» به‌دلیل نبود مجوز مشاهدهٔ اطلاعات حساس، خالی نمایش داده می‌شوند.']),
        ...(scope.all ? [] : ['خروجی بر اساس دامنهٔ دسترسی شما محدود شده است.']),
      ],
    })
    return xlsxResponse(buf, 'hozorplus-personnel.xlsx') as NextResponse
  } catch (err) {
    return fail(err)
  }
}
