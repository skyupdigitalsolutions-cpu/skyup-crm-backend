// models/FinanceRecurring.js — Finance Dashboard → Recurring billing.
// One row per recurring charge a client pays you (monthly SEO, hosting, AMC…).
//
//   • source "quotation" — made automatically from a monthly/quarterly/… line of
//                          a converted lead's quotation. Starts as status
//                          "setup": nothing is reminded until finance checks the
//                          amount and first due date and turns it on.
//   • source "manual"    — added by hand (status "active" straight away).
//
// Nothing is invoiced automatically. A reminder goes out before each due date,
// and finance clicks "Create invoice" (typing the number from their own series).
// That invoice is a normal FinanceInvoice linked back here (recurring +
// recurringPeriod), and the next due date moves on by one cycle.
"use strict";
const mongoose = require("mongoose");

const CYCLE_MONTHS = { monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };

const historySchema = new mongoose.Schema({
  period:        { type: String, required: true },          // due day "YYYY-MM-DD" this row covers
  action:        { type: String, enum: ["invoiced", "skipped"], required: true },
  invoice:       { type: mongoose.Schema.Types.ObjectId, ref: "FinanceInvoice", default: null },
  invoiceNumber: { type: String, default: "" },
  servicePeriod: { type: String, default: "" },             // "20 Nov 2026 – 19 Dec 2026"
  amount:        { type: Number, default: 0 },
  note:          { type: String, default: "" },
  byName:        { type: String, default: "" },
  at:            { type: Date, default: Date.now },
}, { _id: true });

const financeRecurringSchema = new mongoose.Schema({
  company: { type: mongoose.Schema.Types.ObjectId, ref: "Company", required: true },
  source:  { type: String, enum: ["quotation", "manual"], default: "manual" },

  // Client — same clientId as the client's invoices, so everything groups together
  clientId:      { type: mongoose.Schema.Types.ObjectId, default: null },
  lead:          { type: mongoose.Schema.Types.ObjectId, ref: "Lead", default: null },
  customerName:  { type: String, required: true, trim: true, maxlength: 120 },
  businessName:  { type: String, default: "", trim: true, maxlength: 160 },
  clientGSTIN:   { type: String, default: "", trim: true, maxlength: 20 },
  clientAddress: { type: String, default: "", trim: true, maxlength: 300 },
  clientSource:  { type: String, default: "", trim: true, maxlength: 60 },

  // Where it came from (quotation rows only)
  quotation:       { type: mongoose.Schema.Types.ObjectId, ref: "Quotation", default: null },
  quotationNumber: { type: String, default: "" },
  quotationLine:   { type: String, default: null },        // line item _id in that quotation

  // The charge
  name:       { type: String, required: true, trim: true, maxlength: 120 },
  amount:     { type: Number, required: true, min: 0 },     // per cycle, before GST
  gstPercent: { type: Number, default: 0, min: 0, max: 28 },
  cycle:      { type: String, enum: Object.keys(CYCLE_MONTHS), default: "monthly" },

  startDate:   { type: Date, default: null },
  endDate:     { type: Date, default: null },               // optional: service ends on this day (no periods start after it)
  nextDueDate: { type: Date, default: null },               // IST midnight of the next BILLING day
  billingDay:  { type: Number, default: null, min: 1, max: 31 },   // keeps "the 31st" across short months
  reminderDays:{ type: Number, default: 3, min: 0, max: 30 },
  // Service dates — separate from billing, because clients pay on their own
  // dates and the service may start before or after the first bill.
  serviceStart:    { type: Date, default: null },           // when the service started / starts
  nextPeriodStart: { type: Date, default: null },           // first day of the next period to invoice
  serviceDay:      { type: Number, default: null, min: 1, max: 31 },
  // Payment follow-up on each invoice starts this many days after the invoice date
  paymentDueDays:  { type: Number, default: 0, min: 0, max: 90 },

  status: { type: String, enum: ["setup", "active", "paused", "stopped", "ended"], default: "active" },
  note:   { type: String, default: "", trim: true, maxlength: 500 },

  // Who follows up the payment of the invoices made from this row
  assignedTo:     { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  assignedToName: { type: String, default: "" },

  history: { type: [historySchema], default: [] },

  reminderDay:    { type: String, default: null },          // IST day the last reminder went out
  lastReminderAt: { type: Date, default: null },

  createdBy: { id: { type: mongoose.Schema.Types.ObjectId, default: null }, name: { type: String, default: "" } },
}, { timestamps: true });

financeRecurringSchema.index({ company: 1, status: 1, nextDueDate: 1 });
financeRecurringSchema.index({ company: 1, clientId: 1 });
// One row per quotation line — made once, never duplicated by later syncs
financeRecurringSchema.index(
  { company: 1, quotation: 1, quotationLine: 1 },
  { unique: true, name: "company_quotation_line_unique", partialFilterExpression: { quotationLine: { $type: "string" } } }
);

// ── Date helpers (IST calendar days) ─────────────────────────────────────────
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d));
const atIst = (key) => new Date(`${key}T00:00:00+05:30`);

/** The due day one cycle after `date`, kept on billingDay (clamped to short months). */
function nextAfter(date, cycle, billingDay) {
  const months = CYCLE_MONTHS[cycle] || 1;
  const [y, m, d] = keyOf(date).split("-").map(Number);
  const total = (m - 1) + months;
  const ny = y + Math.floor(total / 12), nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const day = Math.min(billingDay || d, last);
  return atIst(`${ny}-${pad(nm)}-${pad(day)}`);
}

/** Service period that starts on `start`: { from, to, label } — "20 Nov 2026 – 19 Dec 2026". */
function servicePeriod(start, cycle, serviceDay) {
  if (!start) return null;
  const next = nextAfter(start, cycle, serviceDay);
  const to = new Date(next.getTime() - 86400000);
  const f = (d) => new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  return { from: keyOf(start), to: keyOf(to), label: `${f(start)} – ${f(to)}` };
}

/** "Dec 2026" for monthly, "Dec 2026 – Feb 2027" for longer cycles. */
function periodLabel(date, cycle) {
  const months = CYCLE_MONTHS[cycle] || 1;
  const [y, m] = keyOf(date).split("-").map(Number);
  const name = (yy, mm) => new Date(Date.UTC(yy, mm - 1, 15)).toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });
  if (months === 1) return name(y, m);
  const t = (m - 1) + months - 1;
  return `${name(y, m)} – ${name(y + Math.floor(t / 12), (t % 12) + 1)}`;
}

financeRecurringSchema.statics.CYCLE_MONTHS = CYCLE_MONTHS;
financeRecurringSchema.statics.nextAfter = nextAfter;
financeRecurringSchema.statics.periodLabel = periodLabel;
financeRecurringSchema.statics.servicePeriod = servicePeriod;
financeRecurringSchema.statics.dayKey = keyOf;
financeRecurringSchema.statics.atIst = atIst;

module.exports = mongoose.model("FinanceRecurring", financeRecurringSchema);
