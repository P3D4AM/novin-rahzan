import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requirePerm, can, resolveScope, auditSensitive, type AccessContext, type ScopeFilter } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { durationText, faDigits } from '@/lib/jalali'
import { tehranTodayMarker, addDaysMarker, formatJalaliMarker, parseDayParam } from '@/lib/time'

interface ToolResult {
  action: string
  summary: string
}

/** v1.10.1 (final-audit §6): the assistant's tools are DATA QUERIES/WITES like
 * any other API — the acting user's ORG SCOPE + the relevant permission is
 * enforced server-side per tool:
 *   * read tools (absent_list, present_now, today_stats, person_report,
 *     overtime_report, late_report) → ai.use + attendance.view, scope-bounded.
 *   * leave_register (writes an APPROVED leave for another person) → ai.use +
 *     leave.create_any + leave.approve, target person inside the scope,
 *     fully audited. A scoped manager asking about an out-of-scope person gets
 *     the same "پیدا نشد" as for a nonexistent one (no existence leak).
 */
interface ToolContext {
  ctx: AccessContext
  scope: ScopeFilter
  userName: string
}

/** Person-id visibility filter for the assistant's queries. */
function toolPersonWhere(scope: ScopeFilter): Record<string, unknown> {
  if (scope.all) return {}
  if (!scope.ids.size) return { id: '___NONE___' } // visibly empty, never a leak
  return { id: { in: [...scope.ids] } }
}

/** Execute structured action from assistant */
async function runAction(name: string, args: Record<string, unknown>, tc: ToolContext): Promise<ToolResult> {
  const { ctx, scope, userName } = tc
  if (ctx.roleSlug === undefined && !ctx.user) return { action: name, summary: 'ابتدا وارد شوید' } // unreachable guard
  // v1.10.1: EVERY tool is an attendance-data read at minimum — ai.use alone
  // (the old gate) leaked org-wide data to any custom role holding it.
  if (!can(ctx, 'attendance.view')) {
    return { action: name, summary: 'دسترسی مشاهدهٔ تردد لازم را ندارید' }
  }
  // v1.6.0 (phase 1 stage 3): central module — tz-robust "today"/markers
  const today = tehranTodayMarker()
  const yesterday = addDaysMarker(today, -1)
  // jFormat(day, {fa}) equivalents on markers (legacy signature kept for instants is untouched)
  const jFa = (marker: Date) => formatJalaliMarker(marker, { fa: true })
  // Phase 2 S5 (host-tz independence): tool dates go through the STRICT central
  // day parser (date-only or full ISO WITH an explicit timezone → marker). The
  // old new Date(String(...)) read timezone-less datetimes as HOST-LOCAL and
  // turned junk into a NaN marker (Prisma 500) — an invalid tool date now
  // returns a Persian error summary instead of a wrong day (docs/PHASE2-S5-AUDIT.md
  // item S5-A9).
  const dayArg = (fallback: Date): Date | null => {
    if (!args.date) return fallback
    return parseDayParam(String(args.date))
  }

  if (name === 'absent_list') {
    const day = dayArg(yesterday)
    if (!day) return { action: 'absent_list', summary: 'قالب تاریخ نامعتبر است — YYYY-MM-DD یا ISO کامل با منطقهٔ زمانی' }
    const records = await db.dailyAttendance.findMany({
      where: { date: day, status: 'ABSENT', person: toolPersonWhere(scope) },
      include: { person: { select: { firstName: true, lastName: true } } },
    })
    const names = records.map((r) => `${r.person.firstName} ${r.person.lastName}`).join('، ')
    return { action: 'absent_list', summary: `غایبان ${jFa(day)}: ${names || 'هیچ‌کس'}` }
  }

  if (name === 'present_now') {
    const records = await db.dailyAttendance.findMany({
      where: { date: today, status: { in: ['PRESENT', 'INCOMPLETE'] }, person: toolPersonWhere(scope) },
      include: { person: { select: { firstName: true, lastName: true } } },
    })
    const names = records.map((r) => `${r.person.firstName} ${r.person.lastName}`).join('، ')
    return { action: 'present_now', summary: `حاضرین امروز: ${names || 'هیچ‌کس'}` }
  }

  if (name === 'today_stats') {
    const personWhere = toolPersonWhere(scope)
    const [present, absent, late, leave, ot] = await Promise.all([
      db.dailyAttendance.count({ where: { date: today, status: 'PRESENT', person: personWhere } }),
      db.dailyAttendance.count({ where: { date: today, status: 'ABSENT', person: personWhere } }),
      db.dailyAttendance.count({ where: { date: today, lateMinutes: { gt: 0 }, person: personWhere } }),
      db.dailyAttendance.count({ where: { date: today, status: 'LEAVE', person: personWhere } }),
      db.dailyAttendance.aggregate({ where: { date: today, person: personWhere }, _sum: { overtimeMinutes: true } }),
    ])
    return {
      action: 'today_stats',
      summary: `امروز: ${faDigits(present)} حاضر، ${faDigits(absent)} غایب، ${faDigits(late)} تأخیر، ${faDigits(leave)} مرخصی، اضافه‌کاری جمع ${durationText(ot._sum.overtimeMinutes ?? 0)}`,
    }
  }

  if (name === 'person_report') {
    const q = String(args.name || '')
    const persons = await db.personnel.findMany({
      where: { AND: [toolPersonWhere(scope), { OR: [{ firstName: { contains: q } }, { lastName: { contains: q } }, { personnelCode: { contains: q } }] }] },
      take: 1,
    })
    if (!persons.length) return { action: 'person_report', summary: `شخصی به نام «${q}» پیدا نشد` }
    const p = persons[0]
    const day = dayArg(yesterday)
    if (!day) return { action: 'person_report', summary: 'قالب تاریخ نامعتبر است — YYYY-MM-DD یا ISO کامل با منطقهٔ زمانی' }
    const rec = await db.dailyAttendance.findUnique({ where: { personId_date: { personId: p.id, date: day } } })
    if (!rec) return { action: 'person_report', summary: `برای ${p.firstName} ${p.lastName} در ${jFa(day)} رکوردی نیست` }
    const statusFa: Record<string, string> = { PRESENT: 'حاضر', ABSENT: 'غایب', LEAVE: 'مرخصی', MISSION: 'مأموریت', HOLIDAY: 'تعطیل', OFF: 'تعطیلی', INCOMPLETE: 'ناقص', PENDING: 'در انتظار' }
    return {
      action: 'person_report',
      summary: `${p.firstName} ${p.lastName} در ${jFa(day)}: ${statusFa[rec.status] ?? rec.status}${rec.lateMinutes ? `، تأخیر ${durationText(rec.lateMinutes)}` : ''}${rec.workedMinutes ? `، کارکرد ${durationText(rec.workedMinutes)}` : ''}${rec.overtimeMinutes ? `، اضافه‌کاری ${durationText(rec.overtimeMinutes)}` : ''}`,
    }
  }

  if (name === 'leave_register') {
    // v1.10.1 (final-audit §6): this tool WRITES an APPROVED leave for another
    // person — it now needs the SAME permissions the leave API needs and the
    // target person must be inside the acting user's scope. Fully audited.
    if (!can(ctx, 'leave.create_any') || !can(ctx, 'leave.approve')) {
      return { action: 'leave_register', summary: 'دسترسی ثبت/تأیید مرخصی برای دیگران را ندارید' }
    }
    const q = String(args.name || '')
    const persons = await db.personnel.findMany({
      where: { AND: [toolPersonWhere(scope), { OR: [{ firstName: { contains: q } }, { lastName: { contains: q } }, { personnelCode: { contains: q } }] }] },
      take: 1,
    })
    if (!persons.length) return { action: 'leave_register', summary: `شخصی به نام «${q}» پیدا نشد` }
    const p = persons[0]
    const lt = await db.leaveType.findFirst({ where: { name: { contains: 'استحقاقی' } } })
    if (!lt) return { action: 'leave_register', summary: 'نوع مرخصی استحقاقی تعریف نشده است' }
    const days = Number(args.days || 1)
    const startDay = dayArg(addDaysMarker(today, 1))
    if (!startDay) return { action: 'leave_register', summary: 'قالب تاریخ نامعتبر است — YYYY-MM-DD یا ISO کامل با منطقهٔ زمانی' }
    const end = new Date(startDay.getTime() + days * 86400000 - 3600000)
    const req = await db.leaveRequest.create({
      data: {
        personId: p.id, leaveTypeId: lt.id, kind: 'DAILY',
        startDateTime: new Date(startDay.getTime() + 8 * 3600000),
        endDateTime: new Date(end.getTime() + 14 * 3600000),
        durationMinutes: days * 8 * 60, reason: `ثبت توسط دستیار (${userName})`, status: 'APPROVED',
        approverId: 'assistant', decidedAt: new Date(),
      },
    })
    await auditSensitive({
      userId: ctx.user.id, action: 'LEAVE_CREATE', entity: 'LeaveRequest', entityId: req.id,
      new: { personId: p.id, days, leaveType: lt.name, status: 'APPROVED' },
      reason: `ثبت مرخصی از طریق دستیار هوشمند توسط ${userName}`,
      source: 'AI',
    })
    return { action: 'leave_register', summary: `مرخصی ${faDigits(days)} روزه برای ${p.firstName} ${p.lastName} از ${jFa(startDay)} ثبت شد.` }
  }

  if (name === 'overtime_report') {
    const day = dayArg(yesterday)
    if (!day) return { action: 'overtime_report', summary: 'قالب تاریخ نامعتبر است — YYYY-MM-DD یا ISO کامل با منطقهٔ زمانی' }
    const records = await db.dailyAttendance.findMany({
      where: { date: day, overtimeMinutes: { gt: 0 }, person: toolPersonWhere(scope) },
      include: { person: { select: { firstName: true, lastName: true } } },
      orderBy: { overtimeMinutes: 'desc' },
      take: 10,
    })
    const lines = records.map((r) => `${r.person.firstName} ${r.person.lastName}: ${durationText(r.overtimeMinutes)}`).join('؛ ')
    return { action: 'overtime_report', summary: `اضافه‌کاری ${jFa(day)}: ${lines || 'ثبت نشده'}` }
  }

  if (name === 'late_report') {
    const day = dayArg(yesterday)
    if (!day) return { action: 'late_report', summary: 'قالب تاریخ نامعتبر است — YYYY-MM-DD یا ISO کامل با منطقهٔ زمانی' }
    const records = await db.dailyAttendance.findMany({
      where: { date: day, lateMinutes: { gt: 0 }, person: toolPersonWhere(scope) },
      include: { person: { select: { firstName: true, lastName: true } } },
      orderBy: { lateMinutes: 'desc' },
      take: 10,
    })
    const lines = records.map((r) => `${r.person.firstName} ${r.person.lastName}: ${durationText(r.lateMinutes)}`).join('؛ ')
    return { action: 'late_report', summary: `تأخیرهای ${jFa(day)}: ${lines || 'هیچ تأخیری ثبت نشده'}` }
  }

  return { action: name, summary: 'عملیات شناخته نشد' }
}

/** Rule-based Persian command parsing fallback */
async function ruleBasedReply(message: string, tc: ToolContext): Promise<{ reply: string; result?: ToolResult }> {
  const msg = message.replace(/\u200c/g, ' ').trim()
  const numMatch = msg.match(/(\d+)\s*(روز|ساعت)/)
  const num = numMatch ? Number(numMatch[1]) : 1

  if (/غایب|غیبت/.test(msg)) {
    const r = await runAction('absent_list', {}, tc)
    return { reply: r.summary, result: r }
  }
  if (/حاضر/.test(msg) && /الان|امروز|کنون/.test(msg)) {
    const r = await runAction('present_now', {}, tc)
    return { reply: r.summary, result: r }
  }
  if (/آمار|خلاصه|وضعیت امروز/.test(msg)) {
    const r = await runAction('today_stats', {}, tc)
    return { reply: r.summary, result: r }
  }
  if (/اضافه.?کاری/.test(msg)) {
    const r = await runAction('overtime_report', {}, tc)
    return { reply: r.summary, result: r }
  }
  if (/تاخیر|تأخیر/.test(msg)) {
    const r = await runAction('late_report', {}, tc)
    return { reply: r.summary, result: r }
  }
  if (/مرخصی/.test(msg)) {
    const nameMatch = msg.match(/برای\s+(.+?)(\s+از|\s*$)/)
    const name = nameMatch ? nameMatch[1] : ''
    if (name) {
      const r = await runAction('leave_register', { name, days: num }, tc)
      return { reply: r.summary, result: r }
    }
    return { reply: 'برای ثبت مرخصی بنویسید: «مرخصی ۲ روز برای [نام پرسنل]»' }
  }
  const personMatch = msg.match(/^(?:گزارش|وضعیت)\s+(.+?)(?:\s+(?:دیروز|امروز))?$/)
  if (personMatch) {
    const r = await runAction('person_report', { name: personMatch[1] }, tc)
    return { reply: r.summary, result: r }
  }
  return {
    reply:
      'می‌توانید این دستورها را امتحان کنید:\n• «آمار امروز»\n• «لیست غایبان»\n• «حاضرین الان»\n• «گزارش تأخیرها»\n• «اضافه‌کاری دیروز»\n• «مرخصی ۲ روز برای علی رضایی»\n• «گزارش [نام پرسنل]»',
  }
}

const SYSTEM_PROMPT = `شما «دستیار حضور+» هستید؛ دستیار هوشمند سامانه حضور و غیاب. کاربر مدیر سیستم است و به فارسی دستور می‌دهد.
شما باید ONLY یک JSON معتبر برگردانید، بدون متن اضافه، با ساختار:
{"action": "<نام اکشن>", "args": {...}, "narrative": "<پاسخ کوتاه فارسی به کاربر>"}
اکشن‌های مجاز:
- today_stats: آمار امروز (بدون آرگومان)
- absent_list: لیست غایبان دیروز یا تاریخ مشخص {"date": "YYYY-MM-DD"}
- present_now: حاضرین امروز
- late_report: گزارش تأخیرها {"date"?}
- overtime_report: گزارش اضافه‌کاری {"date"?}
- person_report: وضعیت فرد مشخص {"name": "...", "date"?}
- leave_register: ثبت مرخصی {"name": "...", "days": عدد}
اگر دستور کاربر با هیچ اکشنی مطابقت نداشت، action را "none" بگذارید و در narrative راهنمایی کوتاه بدهید.`

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('ai.use')
    const scope = await resolveScope(ctx)
    const tc: ToolContext = { ctx, scope, userName: ctx.user.fullName }
    const { message } = await req.json()
    if (!message?.trim()) return NextResponse.json({ error: 'پیام خالی است' }, { status: 400 })

    let reply = ''
    let result: ToolResult | undefined
    let engine = 'rules'

    try {
      const ZAI = (await import('z-ai-web-dev-sdk')).default
      const zai = await ZAI.create()
      const completion = await zai.chat.completions.create({
        messages: [
          { role: 'assistant', content: SYSTEM_PROMPT },
          { role: 'user', content: String(message).slice(0, 500) },
        ],
        thinking: { type: 'disabled' },
      })
      const content = completion.choices?.[0]?.message?.content ?? ''
      const jsonMatch = content.match(/\{[\s\S]*\}/)
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0])
        if (parsed.action && parsed.action !== 'none') {
          result = await runAction(parsed.action, parsed.args ?? {}, tc)
        }
        const narrative = String(parsed.narrative || '').trim()
        if (result?.summary && (!narrative || narrative.length < 8 || narrative.includes('در حال') || narrative.includes('...'))) {
          reply = result.summary
        } else if (result?.summary && narrative && !narrative.includes(result.summary.slice(0, 12))) {
          reply = `${narrative}\n${result.summary}`
        } else {
          reply = narrative || result?.summary || 'انجام شد'
        }
        engine = 'ai'
      } else {
        const rb = await ruleBasedReply(String(message), tc)
        reply = rb.reply
        result = rb.result
      }
    } catch {
      const rb = await ruleBasedReply(String(message), tc)
      reply = rb.reply
      result = rb.result
      engine = 'rules'
    }

    return NextResponse.json({ reply, result, engine })
  } catch (err) {
    return fail(err)
  }
}


