// jobs/markIdleJob.js
// ─────────────────────────────────────────────────────────────────────────────
// Runs every 2 minutes.
// Finds every attendance record whose status is "active" but whose
// lastActivity timestamp is older than 5 minutes (the idle cutoff).
// Marks those records idle, closes the implicit break entry, and pushes
// an `attendance:updated` socket event to each user's private room so
// the mobile widget reflects the change instantly without a manual refresh.
//
// How to activate: in server.js, after connectDB().then(() => { ... })
// add one line inside the callback:
//   const { startIdleJob } = require('./jobs/markIdleJob');
//   startIdleJob();
// ─────────────────────────────────────────────────────────────────────────────

const cron       = require('node-cron');
const Attendance = require('../models/Attendance');

// ── Helpers (duplicated from attendanceController to keep job self-contained) ─
// FIX (clock/timezone bug): this was a straight `new Date().toISOString().slice(0,10)`
// — the UTC date. attendanceController.js's todayStr() was fixed a while back to
// compute the IST wall-clock date instead (UTC and IST disagree on "today" every
// night between 12:00 AM and 5:30 AM IST), but this duplicated copy was never
// updated to match. Net effect: for that ~5.5 hour window every night, this job
// queried Attendance for the WRONG date — every real record for "tonight" was
// filed under the correct IST date by clockIn/pingActivity, while this job was
// searching for the UTC date (still "yesterday"), so it silently found zero
// records and marked nobody idle for the entire early-morning window.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // +05:30 in ms
function todayStr() {
  return new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// Sum exact milliseconds and round once (same as attendanceController).
function calcBreakMinutes(breaks) {
  const ms = (breaks || []).reduce((sum, b) => {
    if (b && b.startTime && b.endTime)
      return sum + Math.max(0, new Date(b.endTime) - new Date(b.startTime));
    return sum;
  }, 0);
  return Math.round(ms / 60000);
}

// ── Core scan ─────────────────────────────────────────────────────────────────
async function runMarkIdle() {
  try {
    const date   = todayStr();
    // 5-minute no-ping window → mark idle
    const cutoff = new Date(Date.now() - 5 * 60 * 1000);

    // Find every active record (across ALL companies) where lastActivity has
    // gone stale. We intentionally do not scope by company here — the job
    // should cover every company's employees in one pass.
    const stale = await Attendance.find({
      date,
      status:       'active',
      loginTime:    { $exists: true, $ne: null },
      logoutTime:   null,
      lastActivity: { $lt: cutoff },
    });

    if (stale.length === 0) return;

    const io  = global._io;
    const now = new Date();

    // ── Build bulkWrite ops — one write per idle record instead of N awaited saves
    const ops = stale.map(rec => {
      const newBreak = { startTime: now, reason: 'Auto Idle', remarkStatus: 'pending' };
      const updatedBreaks = [...rec.breaks, newBreak];
      return {
        updateOne: {
          // Re-check the idle conditions in the write itself, so a heartbeat
          // that landed after the scan isn't overwritten with "idle".
          filter: { _id: rec._id, status: 'active', lastActivity: { $lt: cutoff } },
          update: {
            $set: {
              status:            'idle',
              activeBreakIndex:  updatedBreaks.length - 1,
              totalBreakMinutes: calcBreakMinutes(updatedBreaks),
            },
            $push: { breaks: newBreak },
          },
        },
      };
    });

    await Attendance.bulkWrite(ops, { ordered: false });

    // Emit the UPDATED records. FIX: this used to send the pre-update copy with
    // only status:'idle' patched in — no idle break and activeBreakIndex null —
    // so the phone/web showed "Idle" but kept counting worked time and never
    // opened the "why were you idle?" popup (it needs the active idle break).
    if (io) {
      const fresh = await Attendance.find({ _id: { $in: stale.map((r) => r._id) }, status: 'idle' }).lean();
      for (const rec of fresh) {
        io.to(`att:${rec.user}`).emit('attendance:updated', rec);
      }
    }

    console.log(`[IdleJob] Marked ${stale.length} user(s) idle at ${new Date().toISOString()}`);
  } catch (err) {
    console.error('[IdleJob] Error during idle scan:', err.message);
  }
}

// ── Scheduler ─────────────────────────────────────────────────────────────────
function startIdleJob() {
  // Runs every 2 minutes — fine-grained enough given the 5-min cutoff.
  // Every minute → an employee is marked Idle 5–6 min after their last activity (was 5–7).
  cron.schedule('* * * * *', runMarkIdle);
  console.log('[IdleJob] ✅ Idle detection job started (runs every 1 min, cutoff = 5 min)');
}

module.exports = { startIdleJob, runMarkIdle };
