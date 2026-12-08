/**
 * v1.9.2 — Evidence-based device direction semantics (single source of truth).
 * =====================================================================
 * The mapping of each device protocol's raw in/out value to IN/OUT, with the
 * evidence recorded per protocol. NOTHING here is guessed from punch times or
 * shift boundaries — every row below is the vendor's own semantics, extracted
 * from the vendor's shipped software (NovinHozor) and its runtime logs.
 *
 * EVIDENCE INVENTORY (all extracted in the v1.9.2 investigation):
 *
 * 1. FKATTEND (NP756+ via FK623Attend.dll, port 4238) — `inOutMode`:
 *    The vendor's own SDK wrapper (TimeAttendanceDevices.dll, namespace
 *    TimeAttendanceDevices.FLRHysoon — the family the NP756P belongs to;
 *    DeviceModelEnumType.NP756P = 9308 → DeviceManufacture.Hysoon) defines:
 *
 *        enumGLogIOMode { LOG_MODE_IO=0, LOG_MODE_IN1=1, LOG_MODE_IN2=2,
 *                         LOG_MODE_IN3=3, LOG_MODE_OUT1=4, LOG_MODE_OUT2=5,
 *                         LOG_MODE_OUT3=6 }
 *
 *    → 1..3 are entry readers (IN), 4..6 are exit readers (OUT), 0 means the
 *    frame carries no direction. Real-device evidence: the vendor's own
 *    runtime log (logRealTimeDevice1.txt, the user's NP756+ serial
 *    7561202505176, 2026-02-08..2026-07-11) recorded ioMode "IN" for **918 of
 *    918** punches — the NP756+ is a single-reader time clock that reports
 *    IN for every punch. The vendor's own DAL stores all NP756P records as
 *    TypeTaradod=Vorod (ورود) and derives pairs positionally — the per-punch
 *    device direction is DISPLAY data, not pairing data, for this device.
 *
 * 2. EBIO XML push (EbioTcpClientConnection, port 5005) — `AttendStat`:
 *    The vendor's own handler (TimeAttendanceUI.dll,
 *    TimeAttendanceUI.EbioRealTime.EbioRealTimeProcess.GetIdTerafic) maps the
 *    TEXT statuses: "Duty On"→1, "Duty Off"→257, "Overtime Off"→769,
 *    "Overtime On"→513, "In"→1025, "Out"→1281, everything else → 0.
 *    Their LogonTypeTaradod seed (DAL resources) decodes: 1 = ش شیفت
 *    (ShiftIn / shift START), 257 = پ شیفت (ShiftOut / shift END),
 *    769/513 = OT start/end, 1025 = بیرون رفتن (BreakOn — going OUT of the
 *    work area through the door), 1281 = رفتن به عقب (BreakOff — coming back
 *    IN). NUMERIC values are NOT recognized by the vendor handler at all
 *    (they fall to the default → 0 → unknown); the previous HozorPlus numeric
 *    guess (1,2,5→OUT) is RETIRED — unknown stays unknown.
 *
 * 3. SBXPC classic pull (8-byte frames) — NO direction byte exists in the
 *    frame ([sec:u32][userId:u16][modeB:u8][extra:u8]; modeB/extra carry the
 *    verify mode). The vendor OCX's `GetAllGLogData` "IoMode" out-param is
 *    actually dwVerifyMode (AxInterop.SBXPCLib signature). Verified
 *    separately per the v1.9.2 task: direction is UNKNOWN, honestly.
 *
 * 4. RTLOG JSON push (the 756PLUS real-time dialect, io_mode/inOut fields):
 *    the vendor maps text inOut "in"→IN / "out"→OUT (numeric passthrough);
 *    io_mode follows the FKATTEND enum above. (HozorPlus does not run an
 *    RTLOG receiver yet — the mapping is recorded here for the future
 *    implementation and for raw-punch auditing.)
 *
 * Pairing/engine contract: `PunchRecord.direction` keeps its ENGINE meaning
 * (IN/OUT/AUTO where AUTO = direction-unknown → positional pairing). The
 * device-reported value is stored SEPARATELY in `PunchRecord.deviceDirection`
 * (nullable) and used for display, so a single-reader clock reporting IN for
 * every punch can never poison the direction-aware pairing state machine.
 */

/** Engine/display direction vocabulary. null = the source reported no direction. */
export type DeviceDirection = 'IN' | 'OUT'

/**
 * FKATTEND `inOutMode` → direction, per the vendor's own enumGLogIOMode.
 * 1..3 → IN (entry readers 1-3), 4..6 → OUT (exit readers 1-3),
 * 0 / out-of-enum / non-finite → null (unknown — never fabricated).
 */
export function fkInOutModeToDirection(raw: number | null | undefined): DeviceDirection | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null
  const n = Math.trunc(raw)
  if (n >= 1 && n <= 3) return 'IN'
  if (n >= 4 && n <= 6) return 'OUT'
  return null // LOG_MODE_IO (0) or anything the enum does not define
}

/**
 * EBIO XML `AttendStat` → direction, per the vendor's own
 * EbioRealTimeProcess.GetIdTerafic + LogonTypeTaradod seed semantics.
 * Text statuses only; numeric/unrecognized values → null (the vendor's own
 * handler treats them as unknown — so do we, no guessing).
 *
 * "Duty On"/"Overtime On" open a work period → IN.
 * "Duty Off"/"Overtime Off" close a work period → OUT.
 * "In"/"Out" are the vendor's BREAK codes: "In" = بیرون رفتن (the person
 * passed IN through the door = left the work area) → OUT; "Out" = رفتن به
 * عقب (returned) → IN. The inversion is the vendor's own, documented here.
 */
export function ebioAttendStatToDirection(stat: string | null | undefined): DeviceDirection | null {
  if (!stat) return null
  const s = stat.trim()
  switch (s.toLowerCase()) {
    case 'duty on':
    case 'overtime on':
      return 'IN'
    case 'duty off':
    case 'overtime off':
      return 'OUT'
    case 'in':
      return 'OUT' // vendor: "In"→1025→BreakOn (بیرون رفتن — leaving the work area)
    case 'out':
      return 'IN' // vendor: "Out"→1281→BreakOff (رفتن به عقب — coming back)
    default:
      return null // numeric or unrecognized — the vendor's handler does not map it either
  }
}

/**
 * RTLOG JSON push `inOut`/`io_mode` → direction (future receiver; raw audit).
 * Text "in"/"out" per the vendor's own GetAllFromDynamicHysoon; numeric
 * values follow the FKATTEND enum (io_mode 1..3=IN, 4..6=OUT).
 */
export function rtlogDirection(
  inOut: string | null | undefined,
  ioMode: number | null | undefined,
): DeviceDirection | null {
  if (inOut !== null && inOut !== undefined && inOut.trim() !== '') {
    const s = inOut.trim().toLowerCase()
    if (s === 'in') return 'IN'
    if (s === 'out') return 'OUT'
  }
  return fkInOutModeToDirection(ioMode)
}

/** Persian display label for a device direction (UI helper). */
export function deviceDirectionFa(d: DeviceDirection | null | undefined): string {
  if (d === 'IN') return 'ورود'
  if (d === 'OUT') return 'خروج'
  return 'نامشخص'
}
