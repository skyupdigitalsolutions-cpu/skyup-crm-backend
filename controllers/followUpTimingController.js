// controllers/followUpTimingController.js — admin setting: when the employee is
// reminded to call again after a call that wasn't answered (Not Answered, Busy,
// Switch Off… — every outcome in the "They didn't answer" group).
//
//   GET /api/admin/company/follow-up-timing
//   PUT /api/admin/company/follow-up-timing   { outcomes: [{ key, enabled, days, hours }] }
//
// Only these follow-up fields of those outcomes change; everything else in the
// company's Customize CRM settings stays as the developer set it. The time is
// counted inside working hours (Attendance settings), see utils/workingHours.js.
"use strict";

const Company = require("../models/Company");
const svc = require("../services/customizationService");

const companyIdOf = (req) => String(req.admin?.company?._id || req.admin?.company || "");
const notAnswered = (cust) => (cust.outcomes || []).filter((o) => o && o.group === "notAnswered" && o.behavior !== "invalid");
const view = (o) => ({
  key: o.key, label: o.label || o.key, active: o.active !== false,
  enabled: o.followUp === "auto",
  days: Number(o.autoFollowUpDays) || 0,
  hours: Number(o.autoFollowUpHours) || 0,
  rule: o.followUp,
});

async function payload(companyId) {
  const [cust, co] = await Promise.all([
    svc.getCustomizationFresh(companyId),
    Company.findById(companyId).select("attendanceConfig").lean(),
  ]);
  const a = co?.attendanceConfig || {};
  return {
    success: true,
    outcomes: notAnswered(cust).map(view),
    workingHours: {
      shiftStartHour: a.shiftStartHour ?? 9, shiftStartMinute: a.shiftStartMinute ?? 0,
      shiftEndHour: a.shiftEndHour ?? 18, shiftEndMinute: a.shiftEndMinute ?? 0,
      weeklyOffDays: Array.isArray(a.weeklyOffDays) ? a.weeklyOffDays : [0],
      holidays: Array.isArray(a.holidays) ? a.holidays.length : 0,
    },
  };
}

exports.getFollowUpTiming = async (req, res) => {
  try {
    const companyId = companyIdOf(req);
    if (!companyId) return res.status(400).json({ message: "Company not found." });
    res.json(await payload(companyId));
  } catch (e) {
    res.status(500).json({ message: "Could not load the call-back reminder settings." });
  }
};

exports.saveFollowUpTiming = async (req, res) => {
  try {
    const companyId = companyIdOf(req);
    if (!companyId) return res.status(400).json({ message: "Company not found." });
    const wanted = new Map((Array.isArray(req.body?.outcomes) ? req.body.outcomes : [])
      .filter((x) => x && x.key).map((x) => [String(x.key), x]));
    if (!wanted.size) return res.status(400).json({ message: "Nothing to save." });

    const cust = await svc.getCustomizationFresh(companyId);
    const editable = new Set(notAnswered(cust).map((o) => o.key));
    for (const [key, w] of wanted) {
      if (!editable.has(key)) return res.status(400).json({ message: `"${key}" can't be changed here.` });
      const days = Math.floor(Number(w.days) || 0), hours = Math.floor(Number(w.hours) || 0);
      if (w.enabled && !(days >= 0 && days <= 30 && hours >= 0 && hours <= 23 && days + hours > 0)) {
        return res.status(400).json({ message: "Set 1 to 23 hours, or up to 30 days, for each reminder that's on." });
      }
    }

    const outcomes = (cust.outcomes || []).map((o) => {
      const w = wanted.get(o.key);
      if (!w || !editable.has(o.key)) return o;
      if (w.enabled) {
        return { ...o, followUp: "auto", autoFollowUpDays: Math.floor(Number(w.days) || 0), autoFollowUpHours: Math.floor(Number(w.hours) || 0) };
      }
      // Off: no automatic follow-up (the employee can still pick a date)
      return { ...o, followUp: o.followUp === "auto" ? "optional" : o.followUp, autoFollowUpHours: 0 };
    });

    const actor = { id: req.admin?._id, role: req.admin?.role || "admin", name: req.admin?.name || "" };
    await svc.updateSection(companyId, "outcomes", outcomes, actor);
    res.json(await payload(companyId));
  } catch (e) {
    res.status(e.status || 500).json({ message: e.status === 400 ? e.message : "Could not save the call-back reminder settings." });
  }
};
