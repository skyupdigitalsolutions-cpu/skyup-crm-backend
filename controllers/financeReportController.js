// controllers/financeReportController.js — Finance dashboard → Payment vouchers → Reports.
// Built from the Google Sheet ledger (every credit / debit row) plus vouchers
// added by hand in the dashboard (expenses):
//   • expenses   = debits (+ hand-made vouchers)
//   • revenue    = credits whose account head counts as revenue
//   • investment = credits whose head counts as investment (capital, loans, partner money…)
// What each head counts as is set per company (headTypes); sensible defaults
// otherwise. Also: opening / closing balance, totals by head, by day, and
// month-by-month (one financial year) and year-by-year comparisons.
"use strict";
const mongoose = require("mongoose");
const FinanceLedgerEntry = require("../models/FinanceLedgerEntry");
const FinanceSheetSync = require("../models/FinanceSheetSync");
const FinanceVoucher = require("../models/FinanceVoucher");

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
function companyIdOf(req) {
  if (req.developer) return isId(req.params?.companyId) ? String(req.params.companyId) : null;
  const c = req.admin?.company?._id || req.admin?.company || req.user?.companyId || req.user?.company?._id || req.user?.company || null;
  return c ? String(c) : null;
}
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const r2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
const TYPES = ["revenue", "investment", "expense", "exclude"];
const INVEST_RX = /capital|invest|loan|partner|director|share ?holder|equity|fund(ing)?\b|deposit|borrow/i;

const dayKey = (d) => new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 10);
const atIst = (key) => new Date(`${key}T00:00:00+05:30`);
const fyOfKey = (key) => { const [y, m] = key.split("-").map(Number); const s = m >= 4 ? y : y - 1; return `${s}-${String((s + 1) % 100).padStart(2, "0")}`; };
const fyRange = (fy) => { const s = Number(fy.slice(0, 4)); return { from: `${s}-04-01`, to: `${s + 1}-03-31` }; };
const monthsOfFy = (fy) => { const s = Number(fy.slice(0, 4)); return Array.from({ length: 12 }, (_, i) => { const m = (3 + i) % 12 + 1, y = m >= 4 ? s : s + 1; return `${y}-${String(m).padStart(2, "0")}`; }); };
const norm = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();

/** Classifier for this company: (head, side) → revenue / investment / expense / exclude */
function classifier(cfg) {
  const over = new Map((cfg?.headTypes || []).map((h) => [`${h.side}|${norm(h.head)}`, h.type]));
  const fn = (head, side) => {
    const o = over.get(`${side}|${norm(head)}`);
    if (o) return o;
    if (side === "debit") return "expense";
    return INVEST_RX.test(head || "") ? "investment" : "revenue";
  };
  fn.isOverridden = (head, side) => over.has(`${side}|${norm(head)}`);
  return fn;
}

/** All money movements for a company, as { date(key), head, side, amount, type, ... } */
async function movements(cid, cfg) {
  const typeOf = classifier(cfg);
  const [ledger, manual] = await Promise.all([
    FinanceLedgerEntry.find({ company: cid }).sort({ date: 1, sheetRow: 1 }).lean(),
    FinanceVoucher.find({ company: cid, status: "active", source: { $ne: "sheet" } })
      .select("voucherDate debitAccountHead total lines voucherNo paymentMode paidTo").lean(),
  ]);
  const out = [];
  for (const e of ledger) {
    if (e.opening) continue;
    const day = dayKey(e.date);
    const head = e.head || (e.credit > 0 ? "Uncategorised receipts" : "Uncategorised expenses");
    if (e.debit > 0) out.push({ day, head, side: "debit", amount: e.debit, type: typeOf(head, "debit"), description: e.description, mode: e.mode, bank: e.bank, ref: e.txnId, row: e.sheetRow, from: "sheet" });
    if (e.credit > 0) out.push({ day, head, side: "credit", amount: e.credit, type: typeOf(head, "credit"), description: e.description, mode: e.mode, bank: e.bank, ref: e.txnId, row: e.sheetRow, from: "sheet" });
  }
  for (const v of manual) {
    const head = v.debitAccountHead || "Uncategorised expenses";
    out.push({ day: dayKey(v.voucherDate), head, side: "debit", amount: r2(v.total), type: typeOf(head, "debit"),
      description: (v.lines || []).map((l) => l.details).filter(Boolean).join(", "), mode: v.paymentMode, ref: v.voucherNo, from: "dashboard" });
  }
  out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : (a.row || 0) - (b.row || 0)));
  return { out, ledger, typeOf };
}

const blank = () => ({ revenue: 0, investment: 0, expense: 0 });
function add(t, m) { if (t[m.type] !== undefined) t[m.type] = r2(t[m.type] + m.amount); }

// GET /vouchers/reports?from=YYYY-MM-DD&to=YYYY-MM-DD[&fy=2026-27]
exports.report = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
    const today = dayKey(new Date());
    const from = ok(req.query.from) ? req.query.from : `${today.slice(0, 7)}-01`;
    const to = ok(req.query.to) ? req.query.to : today;
    if (from > to) return fail(res, 400, "The start date is after the end date.");

    const cfg = await FinanceSheetSync.findOne({ company: cid }).lean();
    const { out, ledger } = await movements(cid, cfg);

    // ── The period ──
    const inPeriod = out.filter((m) => m.day >= from && m.day <= to);
    const totals = blank(); inPeriod.forEach((m) => add(totals, m));
    totals.excluded = r2(inPeriod.filter((m) => m.type === "exclude").reduce((t, m) => t + m.amount, 0));
    totals.net = r2(totals.revenue - totals.expense);
    totals.inflow = r2(totals.revenue + totals.investment);

    const byHead = { revenue: [], investment: [], expense: [] };
    const hm = new Map();
    for (const m of inPeriod) {
      if (!byHead[m.type]) continue;
      const k = `${m.type}|${m.head}`;
      const h = hm.get(k) || { type: m.type, head: m.head, amount: 0, count: 0 };
      h.amount = r2(h.amount + m.amount); h.count++; hm.set(k, h);
    }
    for (const h of hm.values()) byHead[h.type].push({ head: h.head, amount: h.amount, count: h.count });
    Object.values(byHead).forEach((list) => list.sort((a, b) => b.amount - a.amount));

    const days = new Map();
    for (const m of inPeriod) { if (!days.has(m.day)) days.set(m.day, blank()); add(days.get(m.day), m); }
    const byDay = [...days.entries()].sort().map(([day, t]) => ({ day, ...t }));

    // Bank balance from the sheet's closing-balance column
    const dated = ledger.filter((e) => e.balance != null).map((e) => ({ day: dayKey(e.date), row: e.sheetRow || 0, balance: e.balance, opening: e.opening }));
    const before = dated.filter((e) => e.day < from).pop();
    const firstIn = dated.find((e) => e.day >= from && e.day <= to);
    const lastIn = dated.filter((e) => e.day <= to).pop();
    const openingBalance = before ? before.balance : firstIn?.opening ? firstIn.balance : null;
    const closingBalance = lastIn && lastIn.day >= from ? lastIn.balance : before ? before.balance : null;

    // ── Comparisons ──
    const fy = /^\d{4}-\d{2}$/.test(String(req.query.fy || "")) ? req.query.fy : fyOfKey(to);
    const months = monthsOfFy(fy).map((key) => ({ key, ...blank() }));
    const mIdx = new Map(months.map((m, i) => [m.key, i]));
    const years = new Map();
    for (const m of out) {
      const i = mIdx.get(m.day.slice(0, 7)); if (i !== undefined) add(months[i], m);
      const y = fyOfKey(m.day); if (!years.has(y)) years.set(y, blank()); add(years.get(y), m);
    }
    months.forEach((m) => { m.net = r2(m.revenue - m.expense); });
    const yearly = [...years.entries()].sort().map(([key, t]) => ({ key, ...t, net: r2(t.revenue - t.expense) }));
    const fys = [...new Set([...years.keys(), fyOfKey(today)])].sort();

    res.json({
      success: true,
      period: { from, to, totals, byHead, byDay, openingBalance, closingBalance,
        entries: inPeriod.map(({ day, head, side, amount, type, description, mode, bank, ref, row, from: src }) => ({ day, head, side, amount, type, description, mode, bank, ref, row, from: src })) },
      monthly: { fy, months },
      yearly,
      fys,
      lastSyncAt: cfg?.lastSyncAt || null,
      connected: !!cfg?.spreadsheetId,
    });
  } catch (e) { console.error("[finance-report]", e.message); fail(res, 500, "Could not build the report."); }
};

// GET /vouchers/reports/heads — every account head in the sheet and what it counts as
exports.heads = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const cfg = await FinanceSheetSync.findOne({ company: cid }).lean();
    const { out, typeOf } = await movements(cid, cfg);
    const map = new Map();
    for (const m of out) {
      const k = `${m.side}|${norm(m.head)}`;
      const h = map.get(k) || { head: m.head, side: m.side, amount: 0, count: 0 };
      h.amount = r2(h.amount + m.amount); h.count++; map.set(k, h);
    }
    const heads = [...map.values()]
      .map((h) => ({ ...h, type: typeOf(h.head, h.side), custom: typeOf.isOverridden(h.head, h.side) }))
      .sort((a, b) => (a.side === b.side ? b.amount - a.amount : a.side === "credit" ? -1 : 1));
    res.json({ success: true, heads });
  } catch (e) { fail(res, 500, "Could not load the account heads."); }
};

// PUT /vouchers/reports/heads — { head, side, type } (type null → back to default)
exports.setHead = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const b = req.body || {};
    const head = String(b.head || "").trim().slice(0, 120);
    const side = b.side === "credit" ? "credit" : b.side === "debit" ? "debit" : null;
    if (!head || !side) return fail(res, 400, "Choose an account head.");
    const type = b.type == null || b.type === "" ? null : String(b.type);
    if (type && !TYPES.includes(type)) return fail(res, 400, "Choose revenue, investment, expense or leave out.");
    const cfg = await FinanceSheetSync.findOne({ company: cid });
    if (!cfg) return fail(res, 400, "Connect the Google Sheet first.");
    const list = (cfg.headTypes || []).filter((h) => !(h.side === side && norm(h.head) === norm(head)));
    if (type) list.push({ head, side, type });
    cfg.headTypes = list;
    await cfg.save();
    res.json({ success: true });
  } catch (e) { fail(res, 500, "Could not save."); }
};

exports._internals = { classifier, fyOfKey, monthsOfFy, fyRange };
