# v1.9.3 Progress (کارگاه توسعه)

وضعیت: در حال اجرا — همهٔ کارها فقط روی شاخهٔ `develop` (ورکتری `.wt-develop`).
مبنای شروع: `origin/develop @ df1deabd` (v1.9.2 منتشرشده؛ تگ v1.9.2 دست‌نخورده).

## نقشهٔ مرزها (Milestones)

- M0 — آماده‌سازی محیط و toolchain ✅ (prisma/tsx/xlsx/playwright-ok؛ مرورگرها در ~/.cache/ms-playwright)
- M1 — Schema v1.9.3 + prisma generate + migrate-v1.9.3.mjs
- M2 — §1.1 مسیر دیتابیس (dburl مشترک بین Installer/Launcher) + E2E مسیر دارای فاصله/پرانتز/!
- M3 — §1.2 INSTALL.bat: backup → db push → migrate-v1.9.2 → v1.9.3 + تست ارتقا از DB شبیه v1.9.1
- M4 — §1.3 جهت مؤثر (DEVICE/SEQUENCE/UNKNOWN) از خروجی جفت‌سازی + API/UI + تست‌ها
- M5 — §1.4+§2 جدول مشترک + مرتب‌سازی هوشمند همهٔ جدول‌ها (۳ حالته) + سورت سمت سرور برای punches/raw
- M6 — §3+§4 رنگ‌بندی وضعیت روزانه + راهنما + جریان بازبینی مدیر
- M7 — §5+§6 تحمل تأخیر/تعجیل + ضریب + فعال‌سازی + آستانهٔ اضافه‌کاری هر شیفت
- M8 — §10 مرخصی استعلاجی (isSick + گواهی + تفکیک کامل)
- M9 — §7 حقوق و دستمزد (قوانین سالانه/پروفایل/موتور/فیش/تأیید)
- M10 — §8 گزارش‌ها (تردد/کارکرد/حقوق + خروجی + پیش‌تنظیم‌ها)
- M11 — §9 پیامک پارس‌گرین (مستند رسمی: POST https://sms.parsgreen.ir/Apiv2/Message/SendSms، هدر Authorization: basic apikey:KEY، بدنه {SmsBody, Mobiles[], SmsNumber} → R_Success/DataList[ReqID]) + Outbox + ضدتکرار + Backoff
- M12 — §11+§12 UI E2E سه رزولوشن + CI + همهٔ تست‌ها سبز
- M13 — §14+§15 نسخه 1.9.3، push، تگ، Pre-release + ZIP + SHA256 + گزارش نهایی

## منابع تحقیق‌شده (برای قوانین سالانه — با ذکر منبع، وضعیت DRAFT تا تأیید مدیر)

مقادیر بخشنامهٔ مزد ۱۴۰۵ (چند منبع مستقل هم‌خوان):
- روزانه 5,541,850 ریال؛ ماهانه (۳۰ روز) 166,255,500 ریال؛ ساعتی 756,050 ریال؛ OT ساعتی 1,058,470 ریال
- حق مسکن 30,000,000 ریال/ماه؛ بن کارگری 22,000,000 ریال/ماه؛ حق تاهل 5,000,000 ریال؛ حق اولاد هر فرزند 16,625,550 ریال؛ پایه سنوات (۱+ سال سابقه) 5,000,000 ریال/ماه
- ۱۴۰۴: روزانه 3,463,656؛ ماهانه 103,909,680؛ ساعتی 472,531؛ مسکن 9,000,000؛ بن 22,000,000؛ سنوات 2,820,000
- منابع: bimeh.com/mag/work-laws، kartaban.com/blog/salary/worker-slr، e-estekhdam.com/salary، mohaseban.org/salary-1405
- نرخ بیمه/مالیات ۱۴۰۵: منبع معتبر پیدا نشد → ثبت نمی‌شود (نامشخص)؛ مدیر وارد می‌کند.

## تصمیم‌های معماری

- جهت مؤثر: projection از PairingResult (inIndex→IN، outIndex→OUT، openPair→IN، بقیه→null). منبع: DEVICE اگر deviceDirection==مؤثر، وگرنه SEQUENCE، وگرنه UNKNOWN. ذخیره در PunchRecord.effectiveDirection/directionSource توسط recalcRange.
- فرمول تأخیر (مطابق صریح کارفرما): تأخیر واقعی = max(0, ورود−شروع)؛ اگر قانون فعال و تأخیر>تحمل → تأخیر×ضریب، وگرنه 0. اگر قانون غیرفعال → تأخیر خام. تعجیل مشابه مستقل.
- آستانهٔ OT: Shift.overtimeThresholdMin (null→تنظیم سراسری ot_threshold_minutes). سیاست min_excess موجود حفظ شد (آستانه فقط گیت است، کسر نمی‌شود).
- نرخ‌های OT: تنظیمات ot_rate_normal(1.4)/ot_rate_friday(1.6)/ot_rate_holiday(2.0) موجود + ot_rate_night جدید (1.35، ارجاع مادهٔ ۵۸ قانون کار در توضیح؛ قابل ویرایش) — «نرخ قانونی» از قوانین سالانهٔ تأییدشده.
- بازبینی: DailyAttendance.reviewStatus (NONE/NEEDED/RESOLVED) + reviewNote/reviewOutcome/reviewedBy/reviewedAt — recalc فقط NONE↔NEEDED را به‌روز می‌کند، تصمیم RESOLVED مدیر حفظ می‌شود.
- پیامک: SmsOutbox با unique(punchId, phone) → ضدتکرار ساختاری؛ scheduler موجود توسعه می‌یابد؛ ارسال هرگز مسیر ثبت تردد را بلاک نمی‌کند.
- فیش PDF: صفحهٔ چاپ بهینه‌شده (print → PDF) + Excel واقعی؛ در Release Notes صادقانه اعلام می‌شود.

## گزارش مراحل (به‌روزرسانی شود)

- M0 ✅ — toolchain تأیید شد.

## وضعیت نهایی (تحویل v1.9.3)

- همهٔ M ها کامل: M0..M13 ✅
- کامیت نهایی: 936ff635 (develop) · تگ v1.9.3 · Pre-release + ZIP (4,105,599 bytes) + sha256 (14393f2e92f95fd5f1df106b88abf70d8704941b45d6fdf94db0880282f424a6)
- CI سبز (هر ۴ گردش‌کار روی 936ff635): installer-matrix ✅ · installer-windows-e2e (S1..S12) ✅ · ui-browser-e2e ✅ · calendar-live-check ✅
- تست‌های محلی: attendance 196/54 · attendance-db 117/18 · direction 55/7 · payroll 40/7 · sms 26/6 · calendar 132 · live-notif 28 · installer-bat 117 · dburl-e2e 19 · UI v193 45/45 · tsc/eslint پاک
- main دست‌نخورده؛ Releaseهای قبلی دست‌نخورده
