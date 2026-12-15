// utils/workingHours.js — add time counted only inside the company's working
// hours (Company.attendanceConfig: shift start/end, weekly offs, holidays).
//
//   addWorkingMinutes(from, minutes, attendanceConfig, tz) → Date
//
// Example (shift 9:00–18:00, Sunday off), +2 hours:
//   Mon 11:15 → Mon 13:15
//   Mon 17:30 → 30 min today + 90 min next day → Tue 10:30
//   Mon 20:00 (after hours) → Tue 11:00
//   Sat 17:00 → Sat 18:00 is 1 h, Sunday off → Mon 10:00
"use strict";

function tzOffsetMinutes(tz, date) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
    }).formatToParts(date);
    const get = (t) => Number(parts.find((p) => p.type === t)?.value);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
    return Math.round((asUtc - date.getTime()) / 60000);
  } catch (_) {
    return 330;   // India
  }
}

// Wall-clock fields of `date` in `tz`, as a fake-UTC Date (read with getUTC*).
const toLocal = (date, tz) => new Date(date.getTime() + tzOffsetMinutes(tz, date) * 60000);
// Back from fake-UTC local wall clock to a real instant (DST-safe second pass).
function fromLocal(local, tz) {
  const guess = new Date(local.getTime() - tzOffsetMinutes(tz, local) * 60000);
  return new Date(local.getTime() - tzOffsetMinutes(tz, guess) * 60000);
}
const ymd = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;

function shift(cfg = {}) {
  const n = (v, dflt) => (Number.isFinite(Number(v)) ? Number(v) : dflt);
  let start = n(cfg.shiftStartHour, 9) * 60 + n(cfg.shiftStartMinute, 0);
  let end = n(cfg.shiftEndHour, 18) * 60 + n(cfg.shiftEndMinute, 0);
  if (!(end > start)) { start = 9 * 60; end = 18 * 60; }        // overnight / broken settings → 9 to 6
  const offs = new Set((Array.isArray(cfg.weeklyOffDays) ? cfg.weeklyOffDays : [0]).map(Number));
  const holidays = new Set((Array.isArray(cfg.holidays) ? cfg.holidays : []).map((h) => String(h?.date || h || "").slice(0, 10)));
  if (offs.size >= 7) offs.clear();                               // every day off → ignore
  return { start, end, offs, holidays };
}

function addWorkingMinutes(from, minutes, cfg, tz = "Asia/Kolkata") {
  const { start, end, offs, holidays } = shift(cfg);
  let left = Math.max(0, Math.round(Number(minutes) || 0));
  let t = toLocal(from instanceof Date ? from : new Date(from), tz);
  const isWorkDay = (d) => !offs.has(d.getUTCDay()) && !holidays.has(ymd(d));
  const dayAt = (d, mins) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, mins, 0, 0));
  for (let guard = 0; guard < 400; guard++) {
    const nowMin = t.getUTCHours() * 60 + t.getUTCMinutes();
    if (!isWorkDay(t) || nowMin >= end) {                          // next working day's start
      t = dayAt(new Date(t.getTime() + 86400000), start);
      continue;
    }
    if (nowMin < start) t = dayAt(t, start);
    const cur = t.getUTCHours() * 60 + t.getUTCMinutes();
    const room = end - cur;
    if (left <= room) { t = new Date(t.getTime() + left * 60000); return fromLocal(t, tz); }
    left -= room;
    t = dayAt(new Date(t.getTime() + 86400000), start);
  }
  return fromLocal(t, tz);
}

module.exports = { addWorkingMinutes };
