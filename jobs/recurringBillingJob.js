// jobs/recurringBillingJob.js — Finance Dashboard → Recurring billing reminders.
// Once a day (checked every 6 hours, fires after 9:30 AM IST): every active
// recurring charge whose due date is within its "remind N days before" window,
// or already past, goes into ONE push to the company's finance people (admins
// and finance users with panel access). It keeps reminding daily until the
// invoice is created or the period skipped. Nothing is invoiced here.
"use strict";
const cron = require("node-cron");
const Company = require("../models/Company");
const Admin = require("../models/Admin");
const FinanceRecurring = require("../models/FinanceRecurring");
const rec = require("../services/financeRecurringService");
const { sendRecurringBillingAlert } = require("../services/fcmService");

const REMINDER_MINUTES_IST = 9 * 60 + 30;

function istMinutes(now = new Date()) {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now);
  const g = (t) => Number(p.find((x) => x.type === t).value);
  return (g("hour") % 24) * 60 + g("minute");
}

async function runRecurringBillingReminders({ force = false } = {}) {
  if (!force && istMinutes() < REMINDER_MINUTES_IST) return { sent: 0 };
  const day = rec.todayKey();
  const companies = await Company.find({ isActive: { $ne: false }, "devOverrides.featureToggles.financeDashboard": true }).select("_id").lean();
  let sent = 0;
  for (const { _id: companyId } of companies) {
    const rows = await FinanceRecurring.find({ company: companyId, status: "active", nextDueDate: { $ne: null }, reminderDay: { $ne: day } }).lean();
    const due = rows.map(rec.describe).filter((r) => r.daysToDue <= (r.reminderDays ?? 3));
    if (!due.length) continue;
    const recipients = (await Admin.find({ company: companyId, isActive: { $ne: false } }).select("name role fcmToken financeAccess _id").lean())
      .filter((a) => a.role === "super_admin" || a.role === "admin" || (a.role === "finance_user" && a.financeAccess === true));
    const fmt = (d) => new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "Asia/Kolkata" });
    const items = due
      .sort((a, b) => a.daysToDue - b.daysToDue)
      .map((r) => ({ id: String(r._id), customer: r.businessName || r.customerName, name: r.name, when: fmt(r.nextDueDate), amount: r.totalWithGst, overdue: r.daysToDue < 0 }));
    for (const r of recipients) {
      try { await sendRecurringBillingAlert(r, items); } catch (e) { /* keep going */ }
    }
    // once a day per charge, even after a restart or on a second server
    await FinanceRecurring.updateMany({ _id: { $in: due.map((r) => r._id) } }, { $set: { reminderDay: day, lastReminderAt: new Date() } });
    sent += due.length;
  }
  return { sent };
}

function startRecurringBillingJob() {
  cron.schedule("0 */6 * * *", () => { runRecurringBillingReminders().catch((e) => console.error("[recurringBillingJob]", e && e.message)); });
  console.log("🧾 Recurring billing reminder job scheduled (every 6h, fires after 9:30 AM IST)");
}
module.exports = { startRecurringBillingJob, runRecurringBillingReminders };
