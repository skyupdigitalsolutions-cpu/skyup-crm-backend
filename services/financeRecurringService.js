// services/financeRecurringService.js — Finance Dashboard → Recurring billing.
//   • syncFromQuotations(): every monthly/quarterly/half-yearly/yearly line on a
//     converted lead's quotation becomes one recurring row (status "setup").
//     Called from the converted-lead sync, so new and older clients are covered.
//   • describe(): list fields (due state, days to due, period label, totals).
//   • invoiceFor(): makes the invoice for the current period and moves the
//     due date on. Only ever runs when finance clicks "Create invoice".
"use strict";
const mongoose = require("mongoose");
const FinanceRecurring = require("../models/FinanceRecurring");
const FinanceInvoice = require("../models/FinanceInvoice");

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const todayKey = () => FinanceRecurring.dayKey(new Date());
const daysBetween = (fromKey, toKey) => Math.round((Date.parse(`${toKey}T00:00:00Z`) - Date.parse(`${fromKey}T00:00:00Z`)) / 86400000);

const withGst = (row, amount = row.amount) => r2(Number(amount) * (1 + (Number(row.gstPercent) || 0) / 100));
const perMonth = (row) => r2(Number(row.amount) / (FinanceRecurring.CYCLE_MONTHS[row.cycle] || 1));

/** Fields the list / reminder need, worked out from a row. */
function describe(row) {
  const o = typeof row.toObject === "function" ? row.toObject() : row;
  const dueKey = o.nextDueDate ? FinanceRecurring.dayKey(o.nextDueDate) : null;
  const daysToDue = dueKey ? daysBetween(todayKey(), dueKey) : null;
  let dueState = null;
  if (o.status === "active" && dueKey) {
    if (daysToDue < 0) dueState = "overdue";
    else if (daysToDue === 0) dueState = "today";
    else if (daysToDue <= (o.reminderDays ?? 3)) dueState = "soon";
    else dueState = "upcoming";
  }
  const sp = o.nextPeriodStart ? FinanceRecurring.servicePeriod(o.nextPeriodStart, o.cycle, o.serviceDay) : null;
  return {
    ...o,
    dueKey, daysToDue, dueState,
    servicePeriod: sp,
    // What the next invoice covers: the service period, else the billing month
    periodLabel: sp ? sp.label : o.nextDueDate ? FinanceRecurring.periodLabel(o.nextDueDate, o.cycle) : "",
    totalWithGst: withGst(o),
    perMonth: perMonth(o),
    history: [...(o.history || [])].sort((a, b) => new Date(b.at) - new Date(a.at)),
  };
}

// ── Quotation lines → recurring rows ─────────────────────────────────────────
const QUOTE_CYCLE = { monthly: "monthly", quarterly: "quarterly", half_yearly: "half_yearly", yearly: "yearly" };

async function syncFromQuotations(companyId) {
  const cid = new mongoose.Types.ObjectId(String(companyId));
  const Quotation = require("../models/Quotation");
  const invoices = await FinanceInvoice.find({ company: cid, autoCreated: true, quotation: { $ne: null }, status: "active" })
    .select("lead quotation clientId customerName businessName clientGSTIN clientAddress clientSource conversionDate assignedTo assignedToName")
    .lean();
  if (!invoices.length) return { created: 0, removed: 0 };

  const quotes = await Quotation.find({ company: cid, _id: { $in: invoices.map((i) => i.quotation) }, recurringSubtotal: { $gt: 0 } })
    .select("number lineItems gstPercent showTotals recurringSubtotal").lean();
  const byId = new Map(quotes.map((q) => [String(q._id), q]));

  const existing = await FinanceRecurring.find({ company: cid, source: "quotation", lead: { $in: invoices.map((i) => i.lead).filter(Boolean) } })
    .select("lead quotation quotationLine status history").lean();
  const have = new Set(existing.map((e) => `${e.quotation}:${e.quotationLine}`));

  let created = 0, removed = 0;
  for (const inv of invoices) {
    // The invoice moved to another quotation (e.g. a newer one was accepted):
    // rows from the old one that finance never touched go away.
    const stale = existing.filter((e) => String(e.lead) === String(inv.lead) && String(e.quotation) !== String(inv.quotation)
      && e.status === "setup" && !(e.history || []).length);
    if (stale.length) {
      const r = await FinanceRecurring.deleteMany({ _id: { $in: stale.map((e) => e._id) }, status: "setup" });
      removed += r.deletedCount || 0;
    }

    const q = byId.get(String(inv.quotation));
    if (!q || q.showTotals === false) continue;                         // rate cards quote prices, not charges
    for (const li of q.lineItems || []) {
      const cycle = QUOTE_CYCLE[li.billing];
      if (!cycle || !(Number(li.lineTotal) > 0) || !li._id) continue;
      if (have.has(`${q._id}:${li._id}`)) continue;
      const start = inv.conversionDate || new Date();
      const startDay = FinanceRecurring.atIst(FinanceRecurring.dayKey(start));
      const dayNum = Number(FinanceRecurring.dayKey(start).slice(8, 10));
      try {
        await FinanceRecurring.create({
          company: cid, source: "quotation", status: "setup",
          clientId: inv.clientId || inv.lead, lead: inv.lead,
          customerName: inv.customerName || "Client", businessName: inv.businessName || "",
          clientGSTIN: inv.clientGSTIN || "", clientAddress: inv.clientAddress || "", clientSource: inv.clientSource || "",
          quotation: q._id, quotationNumber: q.number || "", quotationLine: String(li._id),
          name: String(li.description || "Recurring service").slice(0, 120),
          amount: r2(li.lineTotal), gstPercent: Number(q.gstPercent) || 0, cycle,
          // suggestions (conversion day); finance confirms them when turning it on
          startDate: startDay, nextDueDate: startDay, billingDay: dayNum,
          serviceStart: startDay, nextPeriodStart: startDay, serviceDay: dayNum,
          assignedTo: inv.assignedTo || null, assignedToName: inv.assignedToName || "",
          note: `From quotation ${q.number}. Check the amount and first due date, then turn it on.`,
          createdBy: { id: null, name: "Auto (quotation)" },
        });
        have.add(`${q._id}:${li._id}`);
        created++;
      } catch (e) {
        if (e.code !== 11000) console.error("[recurring] create from quotation failed:", e.message);
      }
    }
  }
  if (created || removed) console.log(`[recurring] company ${cid}: ${created} added from quotations, ${removed} removed (quotation changed)`);
  return { created, removed };
}

// ── Make the invoice for the current period ──────────────────────────────────
// Returns { invoice, row } or { error, code }.
async function invoiceFor(row, { invoiceNumber, invoiceDate, amount, actor }) {
  if (row.status !== "active") return { code: 400, error: row.status === "setup" ? "Turn this charge on first (check the amount and due date)." : `This charge is ${row.status}.` };
  if (!row.nextDueDate) return { code: 400, error: "Set the next due date first." };
  const period = FinanceRecurring.dayKey(row.nextDueDate);
  const base = amount === undefined || amount === null || amount === "" ? Number(row.amount) : Number(amount);
  if (!(base > 0)) return { code: 400, error: "Enter an amount greater than 0." };

  // Already billed (e.g. a double click, or a retry after a timeout): just move on.
  const done = await FinanceInvoice.findOne({ company: row.company, recurring: row._id, recurringPeriod: period }).lean();
  if (done) {
    if (!(row.history || []).some((h) => h.period === period)) {
      row.history.push({ period, action: "invoiced", invoice: done._id, invoiceNumber: done.invoiceNumber, amount: done.totalAmount, byName: actor.name });
      advance(row);
      await row.save();
    }
    return { code: 409, error: `This period is already invoiced (${done.invoiceNumber}).` };
  }

  const sp = row.nextPeriodStart ? FinanceRecurring.servicePeriod(row.nextPeriodStart, row.cycle, row.serviceDay) : null;
  const label = sp ? sp.label : FinanceRecurring.periodLabel(row.nextDueDate, row.cycle);
  const dueDays = Number(row.paymentDueDays) || 0;
  const payBy = new Date(invoiceDate.getTime() + dueDays * 86400000);
  const fmt = (d) => new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  const services = [{ name: `${row.name} — ${label}`.slice(0, 120), amount: r2(base) }];
  const gst = Number(row.gstPercent) || 0;
  if (gst > 0) services.push({ name: `GST (${gst}%)`, amount: r2(base * gst / 100) });

  if (!row.clientId) row.clientId = new mongoose.Types.ObjectId();      // first invoice starts the client
  const inv = new FinanceInvoice({
    company: row.company, source: "manual", autoCreated: false,
    lead: row.lead || null, clientId: row.clientId,
    invoiceNumber, invoiceDate,
    customerName: row.customerName, businessName: row.businessName,
    clientGSTIN: row.clientGSTIN, clientAddress: row.clientAddress, clientSource: row.clientSource,
    services, description: `${sp ? "Service period" : "Recurring charge for"} ${label}.${dueDays ? ` Payment due by ${fmt(payBy)}.` : ""}`,
    assignedTo: row.assignedTo || null, assignedToName: row.assignedToName || "",
    createdBy: { id: actor.id || null, name: actor.name || "", role: actor.role || "" },
    conversionDate: invoiceDate,
    nextFollowUpDate: payBy,                           // payment follow-up starts when payment is due
    recurring: row._id, recurringPeriod: period,
    remarks: [{ text: `Made from the recurring charge "${row.name}" for ${label}.`, kind: "system", by: actor.id || null, byName: actor.name || "", byRole: actor.role || "" }],
  });
  inv.recalc();
  await inv.save();

  row.history.push({ period, action: "invoiced", invoice: inv._id, invoiceNumber, servicePeriod: sp ? sp.label : "", amount: inv.totalAmount, byName: actor.name });
  advance(row);
  await row.save();
  return { invoice: inv, row };
}

/** Move to the next period; once the service has ended the charge ends. */
function advance(row) {
  row.nextDueDate = FinanceRecurring.nextAfter(row.nextDueDate, row.cycle, row.billingDay);
  if (row.nextPeriodStart) row.nextPeriodStart = FinanceRecurring.nextAfter(row.nextPeriodStart, row.cycle, row.serviceDay);
  row.reminderDay = null;
  // End date = last day of service: nothing left to bill once the next period starts after it
  const cmp = row.nextPeriodStart || row.nextDueDate;
  if (row.endDate && FinanceRecurring.dayKey(cmp) > FinanceRecurring.dayKey(row.endDate)) row.status = "ended";
}

module.exports = { describe, syncFromQuotations, invoiceFor, advance, withGst, perMonth, todayKey, daysBetween };
