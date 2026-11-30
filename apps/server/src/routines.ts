import type { Routine } from "../../../packages/domain/src/agent.ts";

/**
 * Routine scheduling math (issue #34). A routine fires at a wall-clock time
 * in its timezone: "local" means the server's timezone, anything else is an
 * IANA name. Wall-clock semantics mean a "08:00 daily" routine follows DST
 * shifts instead of drifting — the next UTC instant is recomputed from the
 * local clock after every run.
 */

/** Offset (local wall clock minus UTC) at one instant, via Intl. */
function offsetMs(timeZone: string | undefined, at: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  const wallAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return wallAsUtc - at.getTime();
}

function localDateString(timeZone: string | undefined, at: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** The UTC instant of HH:MM on one local date, corrected for the zone offset at that instant. */
function wallClockToUtc(date: string, time: string, timeZone: string | undefined): number {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  // Two passes cover offsets that differ between the guess and the answer
  // (a DST transition inside the same day).
  const first = guess - offsetMs(timeZone, new Date(guess));
  return guess - offsetMs(timeZone, new Date(first));
}

export function assertValidTimeZone(timeZone: string | undefined): void {
  if (!timeZone || timeZone === "local") return;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`Unknown timezone "${timeZone}". Use an IANA name like "Asia/Shanghai".`);
  }
}

/**
 * The first firing instant strictly after `from`. Weekly routines without a
 * weekday match are skipped; the 8-day window guarantees a weekly hit.
 */
export function nextRoutineRun(schedule: Routine["schedule"], from = new Date()): string {
  const timeZone = schedule.timeZone === "local" ? undefined : schedule.timeZone;
  assertValidTimeZone(schedule.timeZone);
  const startDate = localDateString(timeZone, from);
  const [year, month, day] = startDate.split("-").map(Number);
  for (let offset = 0; offset < 8; offset += 1) {
    // Enumerate calendar dates with pure UTC date arithmetic: a calendar
    // date's weekday is zone-independent, and no timezone formatting is
    // involved, so extreme offsets (UTC+14) cannot shift the enumeration.
    const cursor = new Date(Date.UTC(year, month - 1, day + offset));
    if (schedule.kind === "weekly" && cursor.getUTCDay() !== schedule.weekday) continue;
    const date = [
      cursor.getUTCFullYear(),
      String(cursor.getUTCMonth() + 1).padStart(2, "0"),
      String(cursor.getUTCDate()).padStart(2, "0"),
    ].join("-");
    const instant = wallClockToUtc(date, schedule.time, timeZone);
    if (instant > from.getTime()) return new Date(instant).toISOString();
  }
  // Unreachable for valid input (a weekly window always contains its weekday).
  throw new Error("The routine schedule has no upcoming run");
}
