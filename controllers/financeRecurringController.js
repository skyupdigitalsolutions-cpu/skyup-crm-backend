// controllers/financeRecurringController.js — Finance Dashboard → Recurring billing.
// Client charges that repeat (monthly SEO, hosting, AMC…): set up once, reminded
// before each due date, invoiced only when finance clicks "Create invoice".
// Same company scoping and auth as the other finance routes (protectFinanceOrDeveloper).
"use strict";
const mongoose = require("mongoose");
const FinanceRecurring = require("../models/FinanceRecurring");
const FinanceInvoice = require("../models/FinanceInvoice");
const User = require("../models/Users");
const fin = require("../services/financeService");
const rec = require("../services/financeRecurringService");

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
function companyIdOf(req) {
  if (req.developer) return isId(req.params?.companyId) ? String(req.params.companyId) : null;
  const c = req.admin?.company?._id || req.admin?.company || req.user?.companyId || req.user?.company?._id || req.user?.company || null;
  return c ? String(c) : null;
}
function actorOf(req) {
  if (req.developer) return { id: req.developer._id, name: req.developer.name || "Developer", role: "developer" };
  if (req.admin) return { id: req.admin._id, name: req.admin.name || "Admin", role: req.admin.role || "admin" };
  return { id: req.user?._id || req.user?.id || null, name: req.user?.name || "Employee", role: "employee" };
}
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e && e.code === 11000) return fail(res, 409, "That invoice number is already used. Choose a different one.");
  if (e && e.name === "ValidationError") return fail(res, 400, Object.values(e.errors)[0]?.message || "Check the details.");
  console.error("[recurring]", e && e.message);
  fail(res, 500, "Something went wrong. Try again.");
});

const CYCLES = Object.keys(FinanceRecurring.CYCLE_MONTHS);

async function loadRow(req, res) {
  const cid = companyIdOf(req);
  if (!cid) { fail(res, 400, "Company not resolved."); return null; }
  if (!isId(req.params.id)) { fail(res, 400, "Invalid id."); return null; }
  const row = await FinanceRecurring.findOne({ _id: req.params.id, company: cid });
  if (!row) { fail(res, 404, "Recurring charge not found."); return null; }
  return row;
}

async function resolveAssignee(cid, id) {
  if (!id) return { assignedTo: null, assignedToName: "" };
  if (!isId(id)) return { error: "Invalid employee." };
  const u = await User.findOne({ _id: id, company: cid }).select("name").lean();
  if (!u) return { error: "Employee not found in your company." };
  return { assignedTo: u._id, assignedToName: u.name || "" };
}

// Validates the charge fields shared by create and update. Only keys present are returned.
function cleanCharge(b, { creating }) {
  const out = {};
  if (creating || "name" in b) {
    const name = String(b.name || "").trim();
    if (!name) return { error: "Enter what the charge is for (e.g. SEO – monthly)." };
    if (name.length > 120) return { error: "The charge name is too long." };
    out.name = name;
  }
  if (creating || "amount" in b) {
    const a = r2(b.amount);
    if (!(a > 0)) return { error: "Enter an amount greater than 0." };
    out.amount = a;
  }
  if ("gstPercent" in b) {
    const g = Number(b.gstPercent) || 0;
    if (g < 0 || g > 28) return { error: "GST must be between 0 and 28%." };
    out.gstPercent = g;
  }
  if (creating || "cycle" in b) {
    const c = String(b.cycle || "monthly");
    if (!CYCLES.includes(c)) return { error: "Choose monthly, quarterly, half-yearly or yearly." };
    out.cycle = c;
  }
  if ("nextDueDate" in b) {
    if (!b.nextDueDate) { if (creating) return { error: "Choose the first due date." }; }
    else {
      const d = fin.parseDay(b.nextDueDate);
      if (!d) return { error: "Invalid due date." };
      out.nextDueDate = d;
      out.billingDay = Number(FinanceRecurring.dayKey(d).slice(8, 10));
    }
  } else if (creating) return { error: "Choose the first due date." };
  // Service dates (separate from billing). serviceStart = when the service
  // started; nextPeriodStart = first day of the next period to invoice.
  for (const k of ["serviceStart", "nextPeriodStart"]) {
    if (k in b && b[k]) {
      const d = fin.parseDay(b[k]);
      if (!d) return { error: k === "serviceStart" ? "Invalid service start date." : "Invalid service period date." };
      out[k] = d;
      out.serviceDay = Number(FinanceRecurring.dayKey(d).slice(8, 10));
    }
  }
  if (creating && !out.serviceStart && out.nextDueDate) { out.serviceStart = out.nextDueDate; out.serviceDay = out.billingDay; }
  if (creating) out.nextPeriodStart = out.serviceStart;
  if ("paymentDueDays" in b) {
    const n = Math.floor(Number(b.paymentDueDays) || 0);
    if (!(n >= 0 && n <= 90)) return { error: "Payment due days must be between 0 and 90." };
    out.paymentDueDays = n;
  }
  if ("endDate" in b) {
    if (!b.endDate) out.endDate = null;
    else { const d = fin.parseDay(b.endDate); if (!d) return { error: "Invalid end date." }; out.endDate = d; }
  }
  if ("reminderDays" in b) {
    const n = Math.floor(Number(b.reminderDays));
    if (!(n >= 0 && n <= 30)) return { error: "Remind between 0 and 30 days before." };
    out.reminderDays = n;
  }
  for (const [k, max] of [["note", 500], ["businessName", 160], ["clientGSTIN", 20], ["clientAddress", 300]]) {
    if (k in b) out[k] = String(b[k] || "").trim().slice(0, max);
  }
  if ("customerName" in b && !creating) {
    const n = String(b.customerName || "").trim();
    if (!n) return { error: "Client name can't be empty." };
    out.customerName = n.slice(0, 120);
  }
  const from = out.nextPeriodStart || out.serviceStart || (creating ? out.nextDueDate : null);
  if (out.endDate && from && FinanceRecurring.dayKey(out.endDate) < FinanceRecurring.dayKey(from)) return { error: "The end date is before the service starts." };
  return { set: out };
}

// ── List ─────────────────────────────────────────────────────────────────────
exports.list = wrap(async (req, res) => {
  const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
  // New conversions / quotation lines are picked up here too (rate-limited inside)
  await fin.syncConvertedLeads(cid).catch(() => {});
  const q = { company: cid };
  const st = String(req.query.status || "");
  if (["setup", "active", "paused", "stopped", "ended"].includes(st)) q.status = st;
  else if (st !== "all") q.status = { $in: ["setup", "active", "paused"] };
  const term = String(req.query.q || "").trim().slice(0, 80);
  if (term) { const rx = new RegExp(esc(term), "i"); q.$or = [{ customerName: rx }, { businessName: rx }, { name: rx }]; }
  const rows = (await FinanceRecurring.find(q).sort({ nextDueDate: 1, customerName: 1 }).limit(500).lean()).map(rec.describe);

  // Summary over every live row (not just the filtered page)
  const live = (await FinanceRecurring.find({ company: cid, status: { $in: ["setup", "active", "paused"] } }).lean()).map(rec.describe);
  const active = live.filter((r) => r.status === "active");
  const summary = {
    active: active.length,
    setup: live.filter((r) => r.status === "setup").length,
    paused: live.filter((r) => r.status === "paused").length,
    overdue: active.filter((r) => r.dueState === "overdue").length,
    dueSoon: active.filter((r) => r.dueState === "today" || r.dueState === "soon").length,
    perMonth: r2(active.reduce((t, r) => t + r.perMonth, 0)),
  };
  res.json({ success: true, items: rows, summary });
});

exports.get = wrap(async (req, res) => {
  const row = await loadRow(req, res); if (!row) return;
  res.json({ success: true, item: rec.describe(row) });
});

// ── Create (by hand) ─────────────────────────────────────────────────────────
// For an existing client pass clientId (from the invoices' client list); for a
// new one pass customerName (+ businessName, GSTIN, address).
exports.create = wrap(async (req, res) => {
  const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
  const b = req.body || {};
  const c = cleanCharge(b, { creating: true });
  if (c.error) return fail(res, 400, c.error);

  let client;
  if (b.clientId) {
    if (!isId(b.clientId)) return fail(res, 400, "Invalid client.");
    const base = await FinanceInvoice.findOne({ company: cid, clientId: b.clientId }).sort({ createdAt: -1 }).lean();
    if (!base) return fail(res, 404, "Client not found.");
    client = { clientId: base.clientId, lead: base.lead || null, customerName: base.customerName, businessName: base.businessName || "",
      clientGSTIN: base.clientGSTIN || "", clientAddress: base.clientAddress || "", clientSource: base.clientSource || "",
      assignedTo: base.assignedTo || null, assignedToName: base.assignedToName || "" };
  } else {
    const customerName = String(b.customerName || "").trim();
    if (!customerName) return fail(res, 400, "Choose a client or enter the client name.");
    client = { clientId: new mongoose.Types.ObjectId(), lead: null, customerName: customerName.slice(0, 120),
      businessName: String(b.businessName || "").trim().slice(0, 160), clientGSTIN: String(b.clientGSTIN || "").trim().slice(0, 20),
      clientAddress: String(b.clientAddress || "").trim().slice(0, 300), clientSource: String(b.clientSource || "").trim().slice(0, 60) };
  }
  if (b.assignedTo !== undefined && b.assignedTo !== "") {
    const a = await resolveAssignee(cid, b.assignedTo);
    if (a.error) return fail(res, 400, a.error);
    Object.assign(client, a);
  }
  const actor = actorOf(req);
  const row = await FinanceRecurring.create({
    company: cid, source: "manual", status: "active", ...client, ...c.set,
    startDate: c.set.nextDueDate, createdBy: { id: actor.id, name: actor.name },
  });
  res.status(201).json({ success: true, item: rec.describe(row) });
});

// ── Edit / turn on ───────────────────────────────────────────────────────────
exports.update = wrap(async (req, res) => {
  const row = await loadRow(req, res); if (!row) return;
  const b = req.body || {};
  const c = cleanCharge(b, { creating: false });
  if (c.error) return fail(res, 400, c.error);
  if (b.assignedTo !== undefined) {
    const a = await resolveAssignee(String(row.company), b.assignedTo || null);
    if (a.error) return fail(res, 400, a.error);
    Object.assign(c.set, a);
  }
  // Service start changed before anything was invoiced → the first period starts there
  const invoiced = (row.history || []).some((h) => h.action === "invoiced");
  if (c.set.serviceStart && !invoiced && !c.set.nextPeriodStart) c.set.nextPeriodStart = c.set.serviceStart;
  const dueChanged = c.set.nextDueDate && FinanceRecurring.dayKey(c.set.nextDueDate) !== (row.nextDueDate ? FinanceRecurring.dayKey(row.nextDueDate) : null);
  Object.assign(row, c.set);
  if (dueChanged) row.reminderDay = null;
  const from = row.nextPeriodStart || row.nextDueDate;
  const end = row.endDate && from && FinanceRecurring.dayKey(row.endDate) < FinanceRecurring.dayKey(from);
  if (end && row.status === "active") return fail(res, 400, "The end date is before the next service period.");
  // "Save & turn on" from the set-up screen
  if (b.activate && row.status === "setup") {
    if (!row.nextDueDate) return fail(res, 400, "Choose the first due date.");
    row.status = "active";
    if (!row.startDate) row.startDate = row.nextDueDate;
  }
  await row.save();
  res.json({ success: true, item: rec.describe(row) });
});

// ── Pause / resume / stop ────────────────────────────────────────────────────
exports.setStatus = wrap(async (req, res) => {
  const row = await loadRow(req, res); if (!row) return;
  const to = String((req.body || {}).status || "");
  if (!["active", "paused", "stopped"].includes(to)) return fail(res, 400, "Choose resume, pause or stop.");
  if (to === "active") {
    // Resuming: when the service restarts and when to bill next (both optional)
    const b = req.body || {};
    for (const [k, msg] of [["nextDueDate", "Invalid billing date."], ["nextPeriodStart", "Invalid service date."]]) {
      if (b[k]) {
        const d = fin.parseDay(b[k]); if (!d) return fail(res, 400, msg);
        row[k] = d;
        if (k === "nextDueDate") row.billingDay = Number(FinanceRecurring.dayKey(d).slice(8, 10));
        else row.serviceDay = Number(FinanceRecurring.dayKey(d).slice(8, 10));
      }
    }
    if (!row.nextDueDate) return fail(res, 400, "Set the next billing date first.");
    const from = row.nextPeriodStart || row.nextDueDate;
    if (row.endDate && FinanceRecurring.dayKey(row.endDate) < FinanceRecurring.dayKey(from)) return fail(res, 400, "The end date has passed. Change or clear it first.");
  }
  row.status = to;
  row.reminderDay = null;
  await row.save();
  res.json({ success: true, item: rec.describe(row) });
});

// A hand-added charge that was never invoiced is deleted; anything else is
// stopped instead, so its history stays and a quotation line isn't re-added.
exports.remove = wrap(async (req, res) => {
  const row = await loadRow(req, res); if (!row) return;
  if (row.source === "manual" && !(row.history || []).length) {
    await FinanceRecurring.deleteOne({ _id: row._id, company: row.company });
    return res.json({ success: true, deleted: true });
  }
  row.status = "stopped";
  await row.save();
  res.json({ success: true, deleted: false, item: rec.describe(row) });
});

// ── Create this period's invoice ─────────────────────────────────────────────
exports.createInvoice = wrap(async (req, res) => {
  const row = await loadRow(req, res); if (!row) return;
  const b = req.body || {};
  const cid = String(row.company);
  const invoiceNumber = String(b.invoiceNumber || "").trim();
  if (!invoiceNumber) return fail(res, 400, "Enter the invoice number.");
  if (invoiceNumber.length > 40) return fail(res, 400, "Invoice number is too long.");
  if (await FinanceInvoice.exists({ company: cid, invoiceNumber: new RegExp(`^${esc(invoiceNumber)}$`, "i") })) {
    return fail(res, 409, "That invoice number is already used. Choose a different one.");
  }
  const invoiceDate = b.invoiceDate ? fin.parseDay(b.invoiceDate) : fin.parseDay(row.nextDueDate || new Date());
  if (!invoiceDate) return fail(res, 400, "Invalid invoice date.");
  const r = await rec.invoiceFor(row, { invoiceNumber, invoiceDate, amount: b.amount, actor: actorOf(req) });
  if (r.error) return fail(res, r.code || 400, r.error);
  res.status(201).json({ success: true, invoice: fin.toDTO(r.invoice), item: rec.describe(r.row) });
});

// ── Skip this period (e.g. client paused the service for a month) ────────────
exports.skip = wrap(async (req, res) => {
  const row = await loadRow(req, res); if (!row) return;
  if (row.status !== "active" || !row.nextDueDate) return fail(res, 400, "Only an active charge can skip a period.");
  const actor = actorOf(req);
  const period = FinanceRecurring.dayKey(row.nextDueDate);
  row.history.push({ period, action: "skipped", note: String((req.body || {}).note || "").trim().slice(0, 200), byName: actor.name });
  rec.advance(row);
  await row.save();
  res.json({ success: true, item: rec.describe(row) });
});
