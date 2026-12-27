; =====================================================================
; HozorPlus v1.11.0 — the FULLY OFFLINE Windows installer (.exe)
; =====================================================================
; Everything the app needs is INSIDE this EXE (staged by
; scripts/offline/build-offline-installer.ps1 on the CI runner):
;   * runtime\node.exe  — the bundled Node.js (Windows x64) + npm/corepack
;   * .next\standalone  — the PREBUILT web server (built on the runner,
;                          never on the user's machine)
;   * node_modules\     — the full production dependency tree with the
;                          win32-x64 natives (sharp, SWC-free runtime, …)
;   * prisma\           — schema + the bundled query/schema engines
;   * tools\, mini-services\, scripts\ (runtime only)
;
; At INSTALL time NOTHING is downloaded: no npm, no `next build`, no
; `prisma generate`, no winget, no Node.js install. scripts\offline\
; install-offline.cjs (run by the BUNDLED runtime\node.exe) does the
; database init, migrations, admin, service install and the first-boot
; check — 100% offline.
;
; The AppId is IDENTICAL to the online installer (hozorplus.iss):
; an existing v1.10.x installation is upgraded IN PLACE (same dir, same
; registry entry) — db\, .env and db\backups are never removed.
;
; Build:
;   ISCC.exe installer\offline.iss /DAppVersion=1.11.0 /DStageDir=stage-offline
; =====================================================================

#ifndef AppVersion
#define AppVersion "1.11.0"
#endif
#ifndef StageDir
#define StageDir "stage-offline"
#endif

#define AppName "HozorPlus"
#define AppNameFa "حضور+"
#define AppExeName "START.bat"
#define AppPublisher "HozorPlus"
; SAME AppId as hozorplus.iss — an offline EXE over an online install (and
; vice versa) is an IN-PLACE UPGRADE, never a parallel copy
#define AppId "{{8B1F9A6C-62D4-4E7B-9A85-3C0D2F5E7H11}"

[Setup]
AppId={#AppId}
AppName={#AppNameFa} ({#AppName}) — نسخهٔ آفلاین
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion} (Offline)
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppNameFa}
; the app refuses non-ASCII install paths (console-codepage corruption) —
; steer the default to a safe location and note it in the wizard
DirExistsWarning=no
DisableProgramGroupPage=yes
OutputDir=..\download
OutputBaseFilename=HozorPlus-v{#AppVersion}-Windows-Offline-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
SetupIconFile=hozorplus.ico
UninstallDisplayIcon={app}\\installer\\hozorplus.ico
ShowLanguageDialog=no

[Languages]
Name: "fa"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
fa.SelectDirDesc=محل نصب را انتخاب کنید
fa.SelectDirLabel3=برنامه در پوشهٔ زیر نصب می‌شود. برای تغییر، روی «مرور» بزنید.
fa.Installing=در حال نصب…
fa.FinishedHeading=نصب کامل شد
fa.FinishedLabel=برای اجرای برنامه، میانبر «شروع حضور+» را از دسکتاپ یا منوی استارت استفاده کنید. سرویس ویندوز هم نصب و اجرا شده است.
fa.DesktopIcon=ایجاد میانبر در دسکتاپ
fa.OfflineNote=این نصب‌کننده کاملاً آفلاین است — هیچ دانلودی در زمان نصب انجام نمی‌شود.

[Tasks]
Name: "desktopicon"; Description: "{cm:DesktopIcon}"; GroupDescription: "میانبرها:"

[Files]
; the WHOLE offline payload: runtime\, .next\standalone, node_modules\,
; prisma\, scripts\, tools\, mini-services\, package.json, START.bat …
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
; the database directory is created explicitly so the uninstaller knows it
; is app-owned data; db\*.db, .env and db\backups are preserved on uninstall
Name: "{app}\db"; Flags: uninsneveruninstall

[Icons]
Name: "{group}\شروع حضور+"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\installer\hozorplus.ico"
Name: "{group}\حذف حضور+"; Filename: "{uninstallexe}"
Name: "{autodesktop}\شروع حضور+"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\installer\hozorplus.ico"; Tasks: desktopicon

[Run]
; the offline installer chain (run by the BUNDLED runtime — the machine's
; PATH is never consulted): stop existing → backup-if-upgrade → schema →
; migrations → .env → admin → version stamp → service install+start →
; HTTP first-boot check. Fully offline, unattended-safe.
Filename: "{app}\runtime\node.exe"; Parameters: """{app}\scripts\offline\install-offline.cjs"" --unattended --root ""{app}"""; WorkingDir: "{app}"; Flags: runhidden; StatusMsg: "راه‌اندازی آفلاین: دیتابیس، مهاجرت‌ها، سرویس ویندوز و اجرای اولیه…"

[UninstallRun]
; stop + remove the service FIRST (with the BUNDLED runtime — no PATH node),
; then the uninstaller removes only what IT installed (db/.env are kept)
Filename: "{app}\runtime\node.exe"; Parameters: """{app}\scripts\service\hozor-service-tool.js"" uninstall ""{app}"""; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "Unsvc"
Filename: "{cmd}"; Parameters: "/c taskkill /f /t /fi ""WINDOWTITLE eq HozorPlus Server*"""; Flags: runhidden; RunOnceId: "Killapp"

[UninstallDelete]
; app files are removed by default; the DATA is explicitly preserved:
;   db\*.db (SQLite), .env (secrets), db\backups, logs\
Type: filesandordirs; Name: "{app}\node_modules"
Type: filesandordirs; Name: "{app}\.next"
Type: filesandordirs; Name: "{app}\runtime"

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  // BEFORE installing over an existing copy (upgrade): stop the running
  // app/service so no file is locked and the DB is closed cleanly. sc.exe
  // only — works before any payload file exists on disk.
  if CurStep = ssInstall then
  begin
    Exec(GetEnv('SYSTEMROOT') + '\System32\sc.exe', 'stop HozorPlus', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Exec('taskkill', '/f /t /fi "WINDOWTITLE eq HozorPlus Server*"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Exec('taskkill', '/f /t /fi "WINDOWTITLE eq HozorPlus - Installer*"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Exec('taskkill', '/f /t /fi "WINDOWTITLE eq HozorPlus - Offline Installer*"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  end;
end;
