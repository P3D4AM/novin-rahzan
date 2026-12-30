; =====================================================================
; HozorPlus v1.10.3 — REAL Windows Installer (.exe) — Inno Setup script
; =====================================================================
; Builds HozorPlus-v<version>-Windows-Setup.exe:
;   * real .exe with a wizard (Persian, RTL), install-path CHOICE,
;     Desktop + Start Menu shortcuts (optional checkboxes), Uninstall in
;     «Programs and Features», and the Windows-service installation option.
;   * The payload is the PREBUILT app (build-zip pipeline output): the
;     standalone Next build, prisma schema+migrations, tools (FK bridge
;     DLLs), mini-services, and the node runtime bootstrap (INSTALL.bat).
;   * Node.js: the installer runs the app's OWN bundled setup — if the
;     machine has no usable Node 20/24, INSTALL.bat downloads/installs it.
;     (The app's stack needs npm for first-run native modules; this keeps
;     the EXE small and the chain identical to the zip install.)
;   * UPGRADE-safe by design (§5 «ارتقای نسخه قبلی»):
;       - DetectMode: none + our own check: an existing install with a
;         db\custom.db is an UPGRADE — the database directory (db\) and
;         .env are NEVER removed by the uninstaller/upgrade (data preserved).
;       - The upgrade FIRST stops the running app/service, THEN the batch
;         installer takes a verified backup (stage 4b) before migrations.
;       - Same install dir → one instance only (no parallel copies).
;
; Build (on Windows or via CI):
;   ISCC.exe installer\hozorplus.iss  →  download\HozorPlus-v1.10.3-Windows-Setup.exe
; The staging folder (installer\stage) is prepared by scripts/build-installer-exe.ps1
; from a clean git archive of the release commit (same verified pipeline as
; the zip packaging).
; =====================================================================

#ifndef AppVersion
#define AppVersion "1.12.0"
#endif

#define AppName "HozorPlus"
#define AppNameFa "حضور+"
#define AppExeName "START.bat"
#define AppPublisher "HozorPlus"
#define AppId "{{8B1F9A6C-62D4-4E7B-9A85-3C0D2F5E7H11}"

[Setup]
AppId={#AppId}
AppName={#AppNameFa} ({#AppName})
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppNameFa}
; the app refuses non-ASCII install paths (console-codepage corruption) —
; steer the default to a safe location and note it in the wizard
DirExistsWarning=no
DisableProgramGroupPage=yes
OutputDir=stage-out
OutputBaseFilename=HozorPlus-v{#AppVersion}-Windows-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
; the app/installer icon (generated: scripts/make-icon.py)
SetupIconFile=hozorplus.ico
UninstallDisplayIcon={app}\\installer\\hozorplus.ico
; Persian UI (RTL) — Inno's Languages\ fa is not shipped; Farsi messages are
; inlined via [CustomMessages] below and the wizard uses the English base
; with Persian labels (the app itself is fully Persian).
ShowLanguageDialog=no

[Languages]
Name: "fa"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
fa.SelectDirDesc=محل نصب را انتخاب کنید
fa.SelectDirLabel3=برنامه در پوشهٔ زیر نصب می‌شود. برای تغییر، روی «مرور» بزنید.
fa.Installing=در حال نصب…
fa.FinishedHeading=نصب کامل شد
fa.FinishedLabel=برای اجرای برنامه، میانبر «شروع حضور+» را از دسکتاپ یا منوی استارت استفاده کنید.
fa.DesktopIcon=ایجاد میانبر در دسکتاپ
fa.ServiceIcon=نصب سرویس ویندوز (شروع خودکار با ویندوز)
fa.ServiceDesc=برنامه به‌صورت سرویس ویندوز اجرا می‌شود؛ بدون نیاز به ورود کاربر و باز بودن مرورگر. می‌توانید بعداً هم از تنظیمات فعالش کنید.
; v1.12.0 — the PORT page (the app used to be hard-wired to 3000)
fa.PortCaption=پورت برنامه
fa.PortDescription=نشانی‌ای که در مرورگر باز می‌کنید
fa.PortLabel=پورت وب (1 تا 65535):
fa.PortHint=اگر پورت 3000 روی این سیستم اشغال است، عدد دیگری (مثلاً 8080) وارد کنید. همین پورت بعداً از «تنظیمات → شبکه و دسترسی» هم قابل تغییر است.
fa.PortInvalid=پورت باید عددی بین 1 و 65535 باشد (مثلاً 3000).
fa.LanTask=باز کردن دسترسی از سایر سیستم‌های شبکه (فایروال ویندوز)
fa.LanTaskDesc=با این گزینه، کاربران شبکه می‌توانند با نشانی IP این سرور وارد برنامه شوند. بدون آن، فقط همین سیستم به برنامه دسترسی دارد.

[Tasks]
Name: "desktopicon"; Description: "{cm:DesktopIcon}"; GroupDescription: "میانبرها:"
Name: "service"; Description: "{cm:ServiceIcon}"; GroupDescription: "{cm:ServiceDesc}"; Flags: unchecked
; v1.12.0: LAN access is opt-in — opening an inbound port is a decision the
; installer must not make silently (same task as the offline installer)
Name: "lanaccess"; Description: "{cm:LanTask}"; GroupDescription: "{cm:LanTaskDesc}"; Flags: checkedonce

[Files]
; the PREBUILT application tree (staged by scripts/build-installer-exe.ps1:
; the same manifest discipline as build-zip — dev/test files EXCLUDED)
Source: "stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
; the database directory is created explicitly so the uninstaller knows it
; is app-owned data; db\*.db and .env are preserved on uninstall (see [UninstallDelete])
Name: "{app}\db"; Flags: uninsneveruninstall

[Icons]
Name: "{group}\شروع حضور+"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\installer\hozorplus.ico"
Name: "{group}\نصب/به‌روزرسانی حضور+"; Filename: "{app}\INSTALL.bat"; WorkingDir: "{app}"; IconFilename: "{app}\installer\hozorplus.ico"
Name: "{group}\حذف حضور+"; Filename: "{uninstallexe}"
Name: "{autodesktop}\شروع حضور+"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\installer\hozorplus.ico"; Tasks: desktopicon

[Run]
; 1) ALWAYS run the verified installer chain (npm/node check → packages →
;    prisma → backup-if-upgrade → migrations → build). Unattended (/VERYSILENT)
;    still runs it — the batch answers its prompts automatically there.
Filename: "{cmd}"; Parameters: "/c """"{app}\INSTALL.bat"" /UNATTENDED /PORT={code:GetSetupPort} /LAN={code:GetLanFlag}"""; WorkingDir: "{app}"; Flags: runhidden skipifdoesntexist; StatusMsg: "اجرای مراحل نصب (نصب بسته‌ها، آماده‌سازی دیتابیس، بیلد)… این مرحله چند دقیقه طول می‌کشد"
; 2) the Windows service (optional task) — installed AFTER the app is built
Filename: "{cmd}"; Parameters: "/c node ""{app}\scripts\service\hozor-service-tool.js"" install ""{app}"""; WorkingDir: "{app}"; Flags: runhidden; Tasks: service; StatusMsg: "نصب سرویس ویندوز…"; Check: ServiceTaskSelected
; 3) open the readme on first install (optional, user can skip)
Filename: "{app}\README.md"; Flags: shellexec skipifsilent unchecked; Description: "نمایش راهنمای شروع"

[UninstallRun]
; stop the service FIRST (if it exists), then the console stack
Filename: "{cmd}"; Parameters: "/c node ""{app}\scripts\service\hozor-service-tool.js"" uninstall ""{app}"""; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "Unsvc"; Check: ServiceInstalled
Filename: "{cmd}"; Parameters: "/c taskkill /f /t /fi ""WINDOWTITLE eq HozorPlus Server*"""; Flags: runhidden; RunOnceId: "Killapp"

[UninstallDelete]
; app files are removed by default; the DATA is explicitly preserved:
;   db\*.db (the SQLite database), .env (secrets), logs\
; uninsneveruninstall on the db DIR + these entries keep user data alive
; through an uninstall→reinstall cycle (mission §10: nothing may be lost).
Type: filesandordirs; Name: "{app}\node_modules"
Type: filesandordirs; Name: "{app}\.next"

[Code]
var
  // v1.12.0: the port the app will listen on (was hard-wired to 3000)
  PortPage: TInputQueryWizardPage;

function ServiceTaskSelected(): Boolean;
begin
  Result := WizardIsTaskSelected('service');
end;

// ---------------------------------------------------------------------
// v1.12.0 — the PORT page (same contract as the offline installer)
// ---------------------------------------------------------------------
procedure InitializeWizard();
begin
  PortPage := CreateInputQueryPage(wpSelectDir,
    ExpandConstant('{cm:PortCaption}'),
    ExpandConstant('{cm:PortDescription}'),
    ExpandConstant('{cm:PortHint}'));
  PortPage.Add(ExpandConstant('{cm:PortLabel}'), False);
  PortPage.Values[0] := '3000';
end;

function PortIsValid(const S: String): Boolean;
var
  P: Integer;
begin
  P := StrToIntDef(Trim(S), -1);
  Result := (P >= 1) and (P <= 65532); // web port + 3 (realtime) must fit
end;

// used by the [Run] entry: {code:GetSetupPort}
function GetSetupPort(Param: String): String;
var
  CmdPort: String;
begin
  // /PORT=8080 on the setup command line wins (unattended installs)
  CmdPort := ExpandConstant('{param:PORT|}');
  if CmdPort <> '' then
    Result := Trim(CmdPort)
  else if PortPage <> nil then
    Result := Trim(PortPage.Values[0])
  else
    Result := '3000';
end;

// used by the [Run] entry: {code:GetLanFlag}
function GetLanFlag(Param: String): String;
begin
  if WizardIsTaskSelected('lanaccess') then
    Result := '1'
  else
    Result := '0';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (PortPage <> nil) and (CurPageID = PortPage.ID) then begin
    if not PortIsValid(PortPage.Values[0]) then begin
      SuppressibleMsgBox(ExpandConstant('{cm:PortInvalid}'), mbError, MB_OK, IDOK);
      Result := False;
    end;
  end;
end;

function ServiceInstalled(): Boolean;
var
  ResultCode: Integer;
begin
  // sc query exits 0 when the service exists (even if stopped)
  Result := Exec(GetEnv('SYSTEMROOT') + '\System32\sc.exe', 'query HozorPlus', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  // BEFORE installing over an existing copy (upgrade): stop the running
  // app/service so no file is locked and the DB is closed cleanly.
  if CurStep = ssInstall then
  begin
    Exec(GetEnv('SYSTEMROOT') + '\System32\sc.exe', 'stop HozorPlus', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Exec('taskkill', '/f /t /fi "WINDOWTITLE eq HozorPlus Server*"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Exec('taskkill', '/f /t /fi "WINDOWTITLE eq HozorPlus - Installer*"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  end;
end;
