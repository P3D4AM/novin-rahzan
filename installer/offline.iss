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
;   * tools\, mini-services\, scripts\ (runtime only, incl. scripts\lib)
;
; At INSTALL time NOTHING is downloaded: no npm, no `next build`, no
; `prisma generate`, no winget, no Node.js install. scripts\offline\
; install-offline.cjs (run by the BUNDLED runtime\node.exe) does the
; database init, migrations, admin, service install and the first-boot
; check — 100% offline. Its full output is teed to {app}\logs\
; install-offline.log.
;
; FAILURE IS FATAL (§7 of the offline mission): the installer chain runs in
; [Code] (ssPostInstall) — NOT in the post-wizard Run section, where a
; non-zero child exit code is silently IGNORED by Inno Setup. A failed
; backup/migration/admin step makes Setup exit NON-ZERO via the
; GetCustomSetupExitCode event function (an Abort in ssPostInstall does NOT
; fail the exit code — CI run #10 proved it exits 0; see [Code] below).
;
; The AppId is IDENTICAL to the online installer (hozorplus.iss):
; an existing v1.10.x installation is upgraded IN PLACE (same dir, same
; registry entry) — db\, .env and db\backups are never removed.
;
; Build:
;   ISCC.exe installer\offline.iss /DAppVersion=1.11.0 /DStageDir=stage-offline
; =====================================================================

#ifndef AppVersion
#define AppVersion "1.12.0"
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
; v1.12.0 — the PORT page (the app used to be hard-wired to 3000)
fa.PortCaption=پورت برنامه
fa.PortDescription=نشانی‌ای که در مرورگر باز می‌کنید
fa.PortLabel=پورت وب (1 تا 65535):
fa.PortHint=اگر پورت 3000 روی این سیستم اشغال است، عدد دیگری (مثلاً 8080) وارد کنید. همین پورت بعداً از «تنظیمات → شبکه و دسترسی» هم قابل تغییر است.
fa.PortInvalid=پورت باید عددی بین 1 و 65535 باشد (مثلاً 3000).
fa.PortTaken=این پورت همین حالا توسط برنامهٔ دیگری استفاده می‌شود. پورت آزاد دیگری وارد کنید.
fa.LanTask=باز کردن دسترسی از سایر سیستم‌های شبکه (فایروال ویندوز)
fa.LanTaskDesc=با این گزینه، کاربران شبکه می‌توانند با نشانی IP این سرور وارد برنامه شوند. بدون آن، فقط همین سیستم به برنامه دسترسی دارد.

[Tasks]
Name: "desktopicon"; Description: "{cm:DesktopIcon}"; GroupDescription: "میانبرها:"
; v1.12.0: LAN access is opt-in at install time — opening an inbound port is a
; decision the installer must not make silently. Default: ON for new installs
; (the app is a server other people log into); an upgrade keeps the choice.
Name: "lanaccess"; Description: "{cm:LanTask}"; GroupDescription: "{cm:LanTaskDesc}"; Flags: checkedonce

[Files]
; the WHOLE offline payload: runtime\, .next\standalone, node_modules\,
; prisma\, scripts\ (incl. scripts\lib), tools\, mini-services\, package.json, START.bat …
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
; the database directory is created explicitly so the uninstaller knows it
; is app-owned data; db\*.db, .env and db\backups are preserved on uninstall
Name: "{app}\db"; Flags: uninsneveruninstall
; the install log directory (install-offline.cjs tees everything here)
Name: "{app}\logs"

[Icons]
Name: "{group}\شروع حضور+"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\installer\hozorplus.ico"
Name: "{group}\حذف حضور+"; Filename: "{uninstallexe}"
Name: "{autodesktop}\شروع حضور+"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\installer\hozorplus.ico"; Tasks: desktopicon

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
const
  // the REAL SCM key of the HozorPlus service — Get-Service matches the
  // DISPLAY name ('HozorPlus') but sc.exe does NOT; the v1.11.0 first build
  // stopped nothing because it called `sc stop HozorPlus` (display name)
  SvcKey = 'hozorplus.exe';

var
  // §7 FAILURE IS FATAL — but see GetCustomSetupExitCode below: Abort in
  // ssPostInstall does NOT produce a non-zero setup exit code (observed on
  // CI run #10: the chain was killed mid-run, Abort ran, setup exited 0).
  // The documented way to fail the exit code is GetCustomSetupExitCode,
  // called when Setup runs to completion and the exit code would be 0.
  ChainFailed: Boolean;
  ChainExitCode: Integer;
  // v1.12.0: the port the app will listen on (was hard-wired to 3000)
  PortPage: TInputQueryWizardPage;
  SetupPort: String;

// ---------------------------------------------------------------------
// v1.12.0 — the PORT page
// ---------------------------------------------------------------------
// The app is a server: if 3000 is taken the installer used to produce an
// install that could never start. The wizard now asks for the port, validates
// it here (and again in install-offline.cjs — never trust the UI layer), and
// /PORT=8080 on the command line overrides the page for unattended installs.
procedure InitializeWizard();
begin
  PortPage := CreateInputQueryPage(wpSelectDir,
    ExpandConstant('{cm:PortCaption}'),
    ExpandConstant('{cm:PortDescription}'),
    ExpandConstant('{cm:PortHint}'));
  PortPage.Add(ExpandConstant('{cm:PortLabel}'), False);
  PortPage.Values[0] := '3000';
end;

function CurrentSetupPort: String;
var
  CmdPort: String;
begin
  // /PORT=8080 on the setup command line wins (unattended installs)
  CmdPort := ExpandConstant('{param:PORT|}');
  if CmdPort <> '' then
    Result := CmdPort
  else if PortPage <> nil then
    Result := Trim(PortPage.Values[0])
  else
    Result := '3000';
end;

// True when the value is a usable TCP port (and its realtime twin is too).
function PortIsValid(const S: String): Boolean;
var
  P: Integer;
begin
  P := StrToIntDef(Trim(S), -1);
  Result := (P >= 1) and (P <= 65532); // web port + 3 (realtime) must fit
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (PortPage <> nil) and (CurPageID = PortPage.ID) then begin
    SetupPort := Trim(PortPage.Values[0]);
    if not PortIsValid(SetupPort) then begin
      SuppressibleMsgBox(ExpandConstant('{cm:PortInvalid}'), mbError, MB_OK, IDOK);
      Result := False;
    end;
  end;
end;

procedure StopTheRunningApp;
var
  ResultCode: Integer;
begin
  // BEFORE installing over an existing copy (upgrade): stop the running
  // app/service so no file is locked and the DB is closed cleanly. sc.exe
  // only — works before any payload file exists on disk. Both the SCM KEY
  // (real) and the display name (older registrations) are attempted.
  Exec(GetEnv('SYSTEMROOT') + '\System32\sc.exe', 'stop ' + SvcKey, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec(GetEnv('SYSTEMROOT') + '\System32\sc.exe', 'stop HozorPlus', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill', '/f /t /fi "WINDOWTITLE eq HozorPlus Server*"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill', '/f /t /fi "WINDOWTITLE eq HozorPlus - Installer*"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill', '/f /t /fi "WINDOWTITLE eq HozorPlus - Offline Installer*"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(2000);
end;

function TailOfInstallLog(MaxLines: Integer): String;
var
  Lines: TArrayOfString;
  Count, I, First: Integer;
begin
  Result := '';
  if LoadStringsFromFile(ExpandConstant('{app}\logs\install-offline.log'), Lines) then begin
    Count := GetArrayLength(Lines);
    if Count > MaxLines then First := Count - MaxLines else First := 0;
    for I := First to Count - 1 do
      Result := Result + Lines[I] + #13#10;
  end;
end;

procedure RunOfflineInstallerChain;
var
  ResultCode: Integer;
  Params: String;
  Tail: String;
  Port: String;
begin
  WizardForm.StatusLabel.Caption := 'راه‌اندازی آفلاین: دیتابیس، مهاجرت‌ها، سرویس ویندوز و اجرای اولیه…';
  // v1.12.0: the port is validated here TOO — the wizard page is a UI, not a
  // trust boundary. An invalid port must fail the setup with a NON-ZERO code
  // (GetCustomSetupExitCode), never install a server that cannot start.
  Port := CurrentSetupPort;
  if not PortIsValid(Port) then begin
    ChainFailed := True;
    ChainExitCode := 65; // distinct marker: invalid port
    if not WizardSilent() then
      MsgBox(ExpandConstant('{cm:PortInvalid}'), mbError, MB_OK);
    Exit;
  end;
  // the BUNDLED runtime — the machine's PATH is never consulted
  Params := '"' + ExpandConstant('{app}\scripts\offline\install-offline.cjs') + '"' +
    ' --unattended --root "' + ExpandConstant('{app}') + '"' +
    ' --port ' + Trim(Port);
  // LAN access is a wizard task (default on) — the chain creates the rules.
  // NOTE: Pascal Script has no ?: operator — an if/else is required here.
  if WizardIsTaskSelected('lanaccess') then
    Params := Params + ' --lan 1'
  else
    Params := Params + ' --lan 0';
  if not Exec(ExpandConstant('{app}\runtime\node.exe'), Params, ExpandConstant('{app}'),
       SW_HIDE, ewWaitUntilTerminated, ResultCode) then begin
    // the process could not even be CREATED
    ChainFailed := True;
    ChainExitCode := 66; // distinct marker: node.exe never started
    if not WizardSilent() then
      MsgBox('offline installer: runtime\node.exe failed to start (' +
        SysErrorMessage(ResultCode) + ')', mbError, MB_OK);
    // do NOT Abort here — see GetCustomSetupExitCode: an ssPostInstall
    // Abort leaves the setup exit code 0 (silent fake success, CI run #10)
    Exit;
  end;
  if ResultCode <> 0 then begin
    ChainFailed := True;
    ChainExitCode := ResultCode;
    Tail := TailOfInstallLog(18);
    // NEVER MsgBox in silent/unattended mode: /SUPPRESSMSGBOXES suppresses
    // only SETUP'S OWN message boxes — a [Code] MsgBox in /VERYSILENT waits
    // for a click that never comes and hangs the setup forever (run #9 hung
    // two CI jobs for ~2h on exactly this). Silent failures exit below with
    // a non-zero code; the full detail is in {app}\logs\install-offline.log
    // (CI prints it via the !cancelled() log-print step).
    if not WizardSilent() then begin
      if Tail <> '' then
        MsgBox('The offline setup step failed (exit code ' + IntToStr(ResultCode) + ').' + #13#10 +
          'The last log lines (full log: {app}\logs\install-offline.log):' + #13#10#13#10 + Tail,
          mbError, MB_OK)
      else
        MsgBox('The offline setup step failed (exit code ' + IntToStr(ResultCode) + ').' + #13#10 +
          'No log was written — see {app}\logs\install-offline.log', mbError, MB_OK);
    end;
    // §7: a failed backup/migration/admin step FAILS the setup — via
    // GetCustomSetupExitCode below the setup exits NON-ZERO in every mode
    // (silent/VERYSILENT included). Abort is NOT used because an Abort
    // raised in ssPostInstall leaves the exit code 0 (observed, run #10).
    Exit;
  end;
end;

function GetCustomSetupExitCode: Integer;
begin
  // Called by Setup when it ran to completion and the exit code would be 0.
  // Returning a non-zero number makes Setup exit with that code instead —
  // this is the ONLY reliable way to fail a post-install chain in a script
  // (Inno docs: Event Functions). A killed child (exit code -1 from
  // TerminateProcess) is normalized to a stable positive code.
  if not ChainFailed then
    Result := 0
  else if (ChainExitCode >= 1) and (ChainExitCode <= 255) then
    Result := ChainExitCode
  else
    Result := 1;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
    StopTheRunningApp;
  if CurStep = ssPostInstall then
    RunOfflineInstallerChain;
end;
