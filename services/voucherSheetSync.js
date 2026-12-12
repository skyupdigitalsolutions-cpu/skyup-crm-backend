// services/voucherSheetSync.js — Excel file rows → payment vouchers.
//   • One row = one voucher (one expense line), made only from rows with a
//     DEBIT amount that meet the company's conditions (e.g. CREATE = YES).
//   • Every dated row with a debit or credit (and the opening balance) is
//     also kept as a ledger entry for the finance reports (expenses, revenue,
//     investment) — whatever the conditions say.
//   • Rows with nothing in the date / head / details / amount columns are
//     empty (a sheet pre-filled with "YES" in CREATE has hundreds of them).
//   • New row → new voucher, numbered in the normal PV/<FY>/<seq> series.
//   • Row changed → voucher updated — unless someone edited that voucher in
//     the dashboard: then the dashboard wins and the sheet's new values wait
//     in sheetPending ("Use sheet version" / "Keep mine").
//   • Row deleted or no longer meeting the conditions → voucher flagged
//     "Not in sheet"; finance decides (Cancel voucher / Keep). Nothing is
//     cancelled or deleted automatically.
"use strict";
const crypto = require("crypto");
const mongoose = require("mongoose");
const FinanceVoucher = require("../models/FinanceVoucher");
const FinanceSheetSync = require("../models/FinanceSheetSync");
const Counter = require("../models/Counter");
const FinanceLedgerEntry = require("../models/FinanceLedgerEntry");
const FinanceExcelFile = require("../models/FinanceExcelFile");
const { amountInWords } = require("../utils/amountInWords");

const r2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

function fyOf(date) {
  const ist = new Date(new Date(date).getTime() + 330 * 60000);
  const y = ist.getUTCFullYear(), m = ist.getUTCMonth();
  const start = m >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

// ── Reading the tab ──────────────────────────────────────────────────────────
/** values (string[][]) → { headers: [name], rows: [{ rowNo, cells: { header: text } }] } */
function table(values, headerRow = 1) {
  const hdr = values[headerRow - 1] || [];
  const seen = {};
  const headers = hdr.map((h, i) => {
    let name = String(h || "").trim() || `Column ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) : ""}`;
    if (seen[name]) { seen[name]++; name = `${name} (${seen[name]})`; } else seen[name] = 1;
    return name;
  });
  const rows = [];
  for (let r = headerRow; r < values.length; r++) {
    const line = values[r] || [];
    if (!line.some((c) => String(c).trim())) continue;               // blank row
    const cells = {};
    headers.forEach((h, i) => { cells[h] = String(line[i] ?? "").trim(); });
    rows.push({ rowNo: r + 1, cells });
  }
  return { headers, rows };
}

// ── Values ───────────────────────────────────────────────────────────────────
function parseNum(s) {
  const t = String(s ?? "").replace(/[^0-9.\-]/g, "");
  if (!t || t === "-" || t === ".") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
const monthNo = (s) => MONTHS[String(s).slice(0, 4).toLowerCase()] || MONTHS[String(s).slice(0, 3).toLowerCase()] || 0;
const ist = (y, m, d) => {
  if (!(y > 1900 && y < 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(`${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}T00:00:00+05:30`);
  return isNaN(dt) || new Date(dt.getTime() + 330 * 60000).getUTCDate() !== d ? null : dt;
};
/** "09/12/2026", "9-12-26", "2026-12-09", "9 Dec 2026", "Dec 9, 2026", 46365 (sheet serial) → IST midnight */
function parseDate(s, order = "DMY") {
  const t = String(s ?? "").trim();
  if (!t) return null;
  if (/^\d{5}(\.\d+)?$/.test(t)) {                                   // Excel serial day
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(t)) * 86400000);
    return ist(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return ist(+m[1], +m[2], +m[3]);
  m = t.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2,4})/);
  if (m) {
    let a = +m[1], b = +m[2], y = +m[3]; if (y < 100) y += 2000;
    return order === "MDY" ? ist(y, a, b) : ist(y, b, a);
  }
  m = t.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s\-/,]+([A-Za-z]{3,9})[\s\-/,]+(\d{2,4})/);
  if (m && monthNo(m[2])) { let y = +m[3]; if (y < 100) y += 2000; return ist(y, monthNo(m[2]), +m[1]); }
  m = t.match(/^([A-Za-z]{3,9})[\s\-/,]+(\d{1,2})(?:st|nd|rd|th)?[\s\-/,]+(\d{2,4})/);
  if (m && monthNo(m[1])) { let y = +m[3]; if (y < 100) y += 2000; return ist(y, monthNo(m[1]), +m[2]); }
  return null;
}
function paymentModeOf(s, fallback) {
  const t = String(s || "").toLowerCase();
  if (!t) return fallback;
  if (/che?que|chq|cheq|\bdd\b|demand draft/.test(t)) return "cheque";
  if (/cash/.test(t)) return "cash";
  if (/upi|neft|imps|rtgs|online|bank|transfer|card|gpay|google pay|phonepe|paytm|net ?banking|razorpay/.test(t)) return "online";
  return fallback;
}

// ── Conditions ───────────────────────────────────────────────────────────────
function cond(cells, c, order) {
  const raw = String(cells[c.column] ?? "").trim();
  const v = raw.toLowerCase(), want = String(c.value || "").trim().toLowerCase();
  switch (c.op) {
    case "empty": return raw === "";
    case "not_empty": return raw !== "";
    case "eq": return v === want;
    case "ne": return v !== want;
    case "contains": return v.includes(want);
    case "not_contains": return !v.includes(want);
    case "in": return want.split(",").map((x) => x.trim()).filter(Boolean).includes(v);
    default: {
      // gt / gte / lt / lte — numbers, or dates when both sides read as dates
      let a = parseNum(raw), b = parseNum(c.value);
      const da = parseDate(raw, order), db = parseDate(c.value, order);
      if (da && db) { a = da.getTime(); b = db.getTime(); }
      if (a == null || b == null) return false;
      return c.op === "gt" ? a > b : c.op === "gte" ? a >= b : c.op === "lt" ? a < b : a <= b;
    }
  }
}
function matches(cells, cfg) {
  const list = cfg.conditions || [];
  if (!list.length) return true;
  return cfg.matchAll === false ? list.some((c) => cond(cells, c, cfg.dateOrder)) : list.every((c) => cond(cells, c, cfg.dateOrder));
}

// ── Row → voucher fields ─────────────────────────────────────────────────────
function voucherOf(row, cfg) {
  const m = cfg.mapping || {}, d = cfg.defaults || {};
  const cell = (k) => (k ? row.cells[k] ?? "" : "");
  const date = m.date ? parseDate(cell(m.date), cfg.dateOrder) : null;
  if (m.date && !date) return { error: cell(m.date) ? `date "${cell(m.date)}" not understood` : "date is empty" };
  const voucherDate = date || null;
  const head = (cell(m.head) || d.head || "").slice(0, 120);
  if (!head) return { error: "account head is empty" };
  const amount = r2(parseNum(cell(m.amount)));
  if (!(amount > 0)) return { error: cell(m.amount) ? `amount "${cell(m.amount)}" not understood` : "amount is empty" };
  const details = (m.details || []).map((k) => cell(k)).filter(Boolean).join(" — ").slice(0, 300) || head;
  const tdsRaw = m.tdsPercent ? parseNum(cell(m.tdsPercent)) : null;
  const tdsPercent = Math.min(100, Math.max(0, tdsRaw != null ? tdsRaw : Number(d.tdsPercent) || 0));
  const total = amount, tdsAmount = r2(total * tdsPercent / 100), payableTotal = r2(total - tdsAmount);
  const data = {
    voucherDate,
    debitAccountHead: head,
    paidTo: cell(m.paidTo).slice(0, 120),
    lines: [{ date: voucherDate, details, amount }],
    total, tdsPercent, tdsAmount, payableTotal,
    amountInWords: amountInWords(payableTotal),
    paymentMode: paymentModeOf(cell(m.paymentMode), d.paymentMode || "cash"),
    paymentRef: cell(m.paymentRef).slice(0, 120),
    paymentModeText: cell(m.paymentMode).slice(0, 40),
  };
  return { data };
}
const hashOf = (data) => crypto.createHash("sha1").update(JSON.stringify({ ...data, voucherDate: data.voucherDate ? data.voucherDate.toISOString().slice(0, 10) : null, lines: data.lines.map((l) => ({ ...l, date: l.date ? l.date.toISOString().slice(0, 10) : null })) })).digest("hex");

/** Is the row empty where it matters (only e.g. CREATE = YES filled in)? */
function emptyRow(row, cfg) {
  const m = cfg.mapping || {};
  const cols = [m.date, m.head, m.amount, m.credit, m.balance, ...(m.details || [])].filter(Boolean);
  if (!cols.length) return false;
  return cols.every((c) => !String(row.cells[c] ?? "").trim());
}

/** Row → ledger entry fields (or null when the row has no usable amount). */
function ledgerOf(row, cfg) {
  const m = cfg.mapping || {};
  const cell = (k) => (k ? String(row.cells[k] ?? "").trim() : "");
  const details = (m.details || []).map(cell).filter(Boolean).join(" — ");
  const debit = r2(parseNum(cell(m.amount)) || 0), credit = r2(parseNum(cell(m.credit)) || 0);
  const balRaw = parseNum(cell(m.balance));
  const opening = /opening\s*bal/i.test(`${details} ${cell(m.head)}`);
  if (!(debit > 0) && !(credit > 0) && !(opening && balRaw != null)) return null;
  const date = m.date ? parseDate(cell(m.date), cfg.dateOrder) : null;
  if (!date) return { error: cell(m.date) ? `date "${cell(m.date)}" not understood` : "date is empty" };
  return { entry: {
    date, description: details.slice(0, 500), mode: cell(m.paymentMode).slice(0, 60), head: cell(m.head).slice(0, 120),
    bank: cell(m.bank).slice(0, 120), credit, debit, balance: balRaw != null ? r2(balRaw) : null,
    txnId: cell(m.paymentRef).slice(0, 120), opening,
  } };
}

function keyOf(row, cfg) {
  const k = cfg.mapping?.key;
  if (!k) return `row:${row.rowNo}`;
  const v = String(row.cells[k] ?? "").trim();
  return v ? `id:${v.toLowerCase()}` : null;
}

// ── Sync ─────────────────────────────────────────────────────────────────────
const running = new Map();

/**
 * Reads the sheet and applies it. dryRun → only counts (for the settings
 * preview). Returns { created, updated, unchanged, held, skipped, missing,
 * back, errors: [{ row, message }], rows, matched, sample }.
 */
/** The chosen tab of the company's latest Excel file (string[][]). */
async function excelValues(cfg) {
  const file = await FinanceExcelFile.findOne({ company: cfg.company }).lean();
  if (!file || !Array.isArray(file.tabs) || !file.tabs.length) {
    const e = new Error("No Excel file yet: upload it, or add the macro to it and save."); e.code = "NO_FILE"; throw e;
  }
  const tab = file.tabs.find((t) => t.name === cfg.tab) || (cfg.tab ? null : file.tabs[0]);
  if (!tab) { const e = new Error(`The Excel file has no sheet named "${cfg.tab}" any more.`); e.code = "NO_TAB"; throw e; }
  return tab.values || [];
}

async function syncCompany(cfgIn, { dryRun = false, values = null, actor = "Excel", fresh = false } = {}) {
  const cfg = cfgIn.toObject ? cfgIn.toObject() : cfgIn;
  const company = String(cfg.company);
  // A sync is already running. With fresh (a new Excel file just arrived) wait
  // for it and sync again, so the new file isn't missed.
  if (!dryRun && running.get(company)) {
    if (!fresh) return running.get(company);
    return running.get(company).catch(() => {}).then(() => syncCompany(cfgIn, { dryRun, values, actor, fresh: false }));
  }
  const job = (async () => {
    const vals = values || await excelValues(cfg);
    const { headers, rows } = table(vals, cfg.headerRow || 1);
    const res = { created: 0, updated: 0, unchanged: 0, held: 0, skipped: 0, cancelledKept: 0, missing: 0, back: 0, errors: [], rows: rows.length, matched: 0, headers, sample: [] };

    const existing = await FinanceVoucher.find({ company, source: "sheet", sheetKey: { $ne: null } }).lean();
    const byKey = new Map(existing.map((v) => [v.sheetKey, v]));
    const seen = new Map();              // key → "match" | "nomatch"
    const now = new Date();

    const ledger = [];                   // entries for the reports
    const debitCol = cfg.mapping?.amount;
    let empty = 0;
    for (const row of rows) {
      if (emptyRow(row, cfg)) { empty++; continue; }
      const key = keyOf(row, cfg);
      if (!key) { res.skipped++; continue; }                    // no id in the key column
      if (seen.has(key)) { res.errors.push({ row: row.rowNo, message: `same ID as another row (${row.cells[cfg.mapping.key]})` }); continue; }

      // Reports: every dated row with a debit / credit (and the opening balance)
      const lg = ledgerOf(row, cfg);
      if (lg?.error) { res.errors.push({ row: row.rowNo, message: lg.error }); seen.set(key, "nomatch"); continue; }
      if (lg?.entry) ledger.push({ ...lg.entry, sheetKey: key, sheetRow: row.rowNo });

      // Vouchers: only rows that pay something out and meet the conditions
      const hasDebit = (parseNum(row.cells[debitCol]) || 0) > 0;
      if (!hasDebit) {
        seen.set(key, "nomatch");
        if (!lg?.entry) res.errors.push({ row: row.rowNo, message: "no debit or credit amount" });
        else res.skipped++;
        continue;
      }
      if (!matches(row.cells, cfg)) { seen.set(key, "nomatch"); res.skipped++; continue; }
      seen.set(key, "match");
      res.matched++;
      const { data, error } = voucherOf(row, cfg);
      if (error) { res.errors.push({ row: row.rowNo, message: error }); continue; }
      if (!data.voucherDate) {                                   // no date column → today (IST)
        const t = new Date(now.getTime() + 330 * 60000);
        data.voucherDate = ist(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); data.lines[0].date = data.voucherDate;
      }
      const hash = hashOf(data);
      if (res.sample.length < 5) res.sample.push({ row: row.rowNo, date: data.voucherDate, head: data.debitAccountHead, details: data.lines[0].details, amount: data.total, mode: data.paymentMode });
      const v = byKey.get(key);

      if (!v) {
        res.created++;
        if (dryRun) continue;
        const fy = fyOf(data.voucherDate);
        const c = await Counter.findOneAndUpdate({ _id: `voucher:${company}:${fy}` }, { $inc: { seq: 1 } }, { new: true, upsert: true });
        try {
          await FinanceVoucher.create({
            company, ...data, fy, seq: c.seq, voucherNo: `PV/${fy}/${String(c.seq).padStart(4, "0")}`,
            createdByName: actor, source: "sheet", sheetKey: key, sheetRow: row.rowNo, sheetHash: hash, sheetSyncedAt: now,
          });
        } catch (e) {
          res.created--;
          if (e.code !== 11000) res.errors.push({ row: row.rowNo, message: "could not save" });
        }
        continue;
      }

      // Was flagged "Not in sheet" and is back
      const set = {};
      if (v.sheetMissing) { set.sheetMissing = false; set.sheetMissingReason = ""; set.sheetMissingSince = null; res.back++; }
      if (v.sheetRow !== row.rowNo) set.sheetRow = row.rowNo;

      if (v.status === "cancelled") { res.cancelledKept++; }
      else if (v.sheetHash === hash && !v.sheetChangedAfterEdit) { res.unchanged++; }
      else if (v.sheetEditedInCrm) {
        // Dashboard wins — keep the sheet's new values for "Use sheet version"
        if (!v.sheetPending || v.sheetPending.hash !== hash) {
          if (v.sheetHash === hash) { set.sheetChangedAfterEdit = false; set.sheetPending = null; }
          else { set.sheetChangedAfterEdit = true; set.sheetPending = { hash, row: row.rowNo, at: now, data }; }
        }
        res.held++;
      } else if (fyOf(data.voucherDate) !== v.fy) {
        res.errors.push({ row: row.rowNo, message: `date moved to another financial year (voucher ${v.voucherNo} stays in ${v.fy})` });
      } else {
        Object.assign(set, data, { sheetHash: hash, sheetSyncedAt: now, updatedByName: actor });
        res.updated++;
      }
      if (!dryRun && Object.keys(set).length) await FinanceVoucher.updateOne({ _id: v._id }, { $set: set });
    }

    // Vouchers whose row is gone / no longer meets the conditions → ask
    for (const v of existing) {
      if (seen.get(v.sheetKey) === "match" || v.status === "cancelled" || v.sheetKeep) continue;
      if (v.sheetMissing) { res.missing++; continue; }
      res.missing++;
      if (dryRun) continue;
      await FinanceVoucher.updateOne({ _id: v._id }, { $set: {
        sheetMissing: true, sheetMissingSince: now,
        sheetMissingReason: seen.get(v.sheetKey) === "nomatch" ? "No longer meets the sheet conditions" : "Row removed from the sheet",
      } });
    }

    // Ledger for the reports: upsert every entry, drop rows that are gone
    res.rows = rows.length - empty;
    res.ledger = {
      rows: ledger.length,
      credits: r2(ledger.reduce((t, e) => t + e.credit, 0)),
      debits: r2(ledger.reduce((t, e) => t + e.debit, 0)),
    };
    if (!dryRun) {
      if (ledger.length) {
        await FinanceLedgerEntry.bulkWrite(ledger.map((e) => ({
          updateOne: { filter: { company, sheetKey: e.sheetKey }, update: { $set: { ...e, company, syncedAt: now } }, upsert: true },
        })), { ordered: false });
      }
      await FinanceLedgerEntry.deleteMany({ company, sheetKey: { $nin: ledger.map((e) => e.sheetKey) } });
    }

    if (!dryRun) {
      await FinanceSheetSync.updateOne({ company }, { $set: {
        lastSyncAt: now, lastError: "",
        lastResult: { ...res, headers: undefined, sample: undefined, errors: res.errors.slice(0, 50) },
      } });
    }
    return res;
  })();
  if (dryRun) return job;
  running.set(company, job);
  try { return await job; }
  catch (e) {
    await FinanceSheetSync.updateOne({ company }, { $set: { lastSyncAt: new Date(), lastError: e.message || "Sync failed" } }).catch(() => {});
    throw e;
  }
  finally { running.delete(company); }
}

module.exports = { syncCompany, excelValues, table, parseDate, parseNum, matches, voucherOf, ledgerOf, emptyRow, paymentModeOf, fyOf };
