// controllers/financeVoucherSheetController.js — Payment vouchers ↔ Google Sheet.
// Finance dashboard only (same auth / company scoping as the voucher routes).
"use strict";
const crypto = require("crypto");
const mongoose = require("mongoose");
const FinanceSheetSync = require("../models/FinanceSheetSync");
const FinanceVoucher = require("../models/FinanceVoucher");
const sheets = require("../services/googleSheets");
const sync = require("../services/voucherSheetSync");

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
function companyIdOf(req) {
  if (req.developer) return isId(req.params?.companyId) ? String(req.params.companyId) : null;
  const c = req.admin?.company?._id || req.admin?.company || req.user?.companyId || req.user?.company?._id || req.user?.company || null;
  return c ? String(c) : null;
}
const actorName = (req) => req.developer?.name || req.admin?.name || req.user?.name || "Finance";
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const str = (v, max) => String(v ?? "").trim().slice(0, max);
const OPS = ["eq", "ne", "contains", "not_contains", "empty", "not_empty", "gt", "gte", "lt", "lte", "in"];

function hookUrl(req, cid) {
  const base = (process.env.PUBLIC_API_URL || "").replace(/\/+$/, "")
    || `${(req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0]}://${req.get("x-forwarded-host") || req.get("host")}`;
  return `${base}/api/finance-sheet-hook/${cid}`;
}

/** Body → clean config fields (only what's sent). */
function clean(b) {
  const out = {};
  if ("sheetUrl" in b) {
    out.sheetUrl = str(b.sheetUrl, 500);
    out.spreadsheetId = sheets.sheetIdFrom(out.sheetUrl);
  }
  if ("tab" in b) out.tab = str(b.tab, 120);
  if ("headerRow" in b) out.headerRow = Math.min(50, Math.max(1, Math.floor(Number(b.headerRow) || 1)));
  if (b.mapping && typeof b.mapping === "object") {
    const m = b.mapping;
    out.mapping = {
      key: str(m.key, 120), date: str(m.date, 120), head: str(m.head, 120),
      details: (Array.isArray(m.details) ? m.details : [m.details]).map((x) => str(x, 120)).filter(Boolean).slice(0, 4),
      amount: str(m.amount, 120), tdsPercent: str(m.tdsPercent, 120), paymentMode: str(m.paymentMode, 120),
      paymentRef: str(m.paymentRef, 120), paidTo: str(m.paidTo, 120),
      credit: str(m.credit, 120), bank: str(m.bank, 120), balance: str(m.balance, 120),
    };
  }
  if (b.defaults && typeof b.defaults === "object") {
    out.defaults = {
      head: str(b.defaults.head, 120),
      paymentMode: ["cash", "cheque", "online"].includes(b.defaults.paymentMode) ? b.defaults.paymentMode : "cash",
      tdsPercent: Math.min(100, Math.max(0, Number(b.defaults.tdsPercent) || 0)),
    };
  }
  if ("dateOrder" in b) out.dateOrder = ["DMY", "MDY", "YMD"].includes(b.dateOrder) ? b.dateOrder : "DMY";
  if (Array.isArray(b.conditions)) {
    out.conditions = b.conditions.slice(0, 20)
      .map((c) => ({ column: str(c?.column, 120), op: OPS.includes(c?.op) ? c.op : "eq", value: str(c?.value, 300) }))
      .filter((c) => c.column);
  }
  if ("matchAll" in b) out.matchAll = b.matchAll !== false;
  if ("enabled" in b) out.enabled = !!b.enabled;
  if ("intervalMin" in b) out.intervalMin = Math.min(60, Math.max(1, Math.floor(Number(b.intervalMin) || 2)));
  return out;
}
function problems(cfg) {
  if (!cfg.spreadsheetId) return "Paste the Google Sheet link.";
  if (!cfg.tab) return "Choose the tab (sheet) to read.";
  const m = cfg.mapping || {};
  if (!m.amount) return "Choose the DEBIT (amount paid) column.";
  if (!m.head && !cfg.defaults?.head) return "Choose the account head column, or type a default account head.";
  return "";
}
async function review(cid) {
  const [missing, changed] = await Promise.all([
    FinanceVoucher.countDocuments({ company: cid, source: "sheet", sheetMissing: true, status: "active" }),
    FinanceVoucher.countDocuments({ company: cid, source: "sheet", sheetChangedAfterEdit: true, status: "active" }),
  ]);
  return { missing, changed };
}

// GET /vouchers/sheet — settings + what to share with + review counts
exports.getConfig = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const cfg = await FinanceSheetSync.findOne({ company: cid }).lean();
    res.json({
      success: true,
      config: cfg ? { ...cfg, hookSecret: undefined } : null,
      serviceEmail: sheets.serviceEmail(),
      hook: cfg?.hookSecret ? { url: hookUrl(req, cid), secret: cfg.hookSecret } : null,
      review: await review(cid),
    });
  } catch (e) { fail(res, 500, "Could not load the Google Sheet settings."); }
};

// POST /vouchers/sheet/preview — open the sheet with these settings and show
// tabs, columns, the first rows and (with a mapping) what a sync would do.
exports.preview = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const saved = (await FinanceSheetSync.findOne({ company: cid }).lean()) || {};
    const cfg = { ...saved, company: cid, ...clean(req.body || {}) };
    if (!cfg.spreadsheetId) return fail(res, 400, "Paste a Google Sheet link (docs.google.com/spreadsheets/d/…).");
    const info = await sheets.sheetInfo(cfg.spreadsheetId);
    const tab = cfg.tab && info.tabs.includes(cfg.tab) ? cfg.tab : info.tabs[0];
    const values = await sheets.readTab(cfg.spreadsheetId, tab);
    const { headers, rows } = sync.table(values, cfg.headerRow || 1);
    const out = { success: true, title: info.title, tabs: info.tabs, tab, headers, rows: rows.slice(0, 8), totalRows: rows.length };
    if (cfg.mapping && cfg.mapping.amount) {
      out.dryRun = await sync.syncCompany({ ...cfg, tab }, { dryRun: true, values });
    }
    res.json(out);
  } catch (e) {
    fail(res, e.code === "NO_CREDENTIALS" ? 503 : 400, e.message || "Could not open the sheet.");
  }
};

// PUT /vouchers/sheet — save settings (and turn live sync on/off)
exports.saveConfig = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const set = clean(req.body || {});
    const cur = (await FinanceSheetSync.findOne({ company: cid }).lean()) || {};
    const next = { ...cur, ...set };
    if (next.enabled) { const p = problems(next); if (p) return fail(res, 400, p); }
    // Changing the ID column re-keys every row: existing sheet vouchers would
    // all look "removed" and come back as new ones.
    if (set.mapping && cur.mapping && (set.mapping.key || "") !== (cur.mapping.key || "")) {
      const n = await FinanceVoucher.countDocuments({ company: cid, source: "sheet" });
      if (n && !req.body.confirmKeyChange) {
        return res.status(409).json({ success: false, needsConfirm: true, message: `${n} voucher(s) already came from the sheet. Changing the ID column makes them look removed and imports those rows again as new vouchers.` });
      }
    }
    if (!cur.hookSecret) set.hookSecret = crypto.randomBytes(18).toString("hex");
    set.updatedByName = actorName(req);
    const cfg = await FinanceSheetSync.findOneAndUpdate({ company: cid }, { $set: set, $setOnInsert: { company: cid } }, { new: true, upsert: true, runValidators: true }).lean();
    res.json({ success: true, config: { ...cfg, hookSecret: undefined }, hook: { url: hookUrl(req, cid), secret: cfg.hookSecret } });
  } catch (e) { fail(res, 500, e.name === "ValidationError" ? "Check the settings." : "Could not save the settings."); }
};

// POST /vouchers/sheet/sync — sync now
exports.syncNow = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const cfg = await FinanceSheetSync.findOne({ company: cid }).lean();
    const p = cfg ? problems(cfg) : "Connect a Google Sheet first.";
    if (p) return fail(res, 400, p);
    const result = await sync.syncCompany(cfg, { actor: `Google Sheet (${actorName(req)})` });
    res.json({ success: true, result: { ...result, headers: undefined }, review: await review(cid) });
  } catch (e) { fail(res, 400, e.message || "Sync failed."); }
};

// POST /vouchers/:id/sheet-review — { action: cancel | keep | use_sheet | keep_mine }
exports.reviewVoucher = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!isId(req.params.id)) return fail(res, 400, "Invalid voucher.");
    const v = await FinanceVoucher.findOne({ _id: req.params.id, company: cid, source: "sheet" });
    if (!v) return fail(res, 404, "Voucher not found.");
    const who = actorName(req);
    switch (String((req.body || {}).action)) {
      case "cancel":
        v.status = "cancelled"; v.cancelReason = v.sheetMissingReason || "Removed from the Google Sheet";
        v.sheetMissing = false; break;
      case "keep":
        v.sheetMissing = false; v.sheetKeep = true; break;
      case "use_sheet": {
        const p = v.sheetPending;
        if (!p || !p.data) return fail(res, 400, "There's no newer sheet version.");
        const data = { ...p.data, voucherDate: new Date(p.data.voucherDate), lines: (p.data.lines || []).map((l) => ({ ...l, date: l.date ? new Date(l.date) : null })) };
        if (sync.fyOf(data.voucherDate) !== v.fy) return fail(res, 400, `The sheet date is in another financial year; this voucher's number belongs to ${v.fy}.`);
        Object.assign(v, data, { sheetHash: p.hash, sheetPending: null, sheetChangedAfterEdit: false, sheetEditedInCrm: false, sheetSyncedAt: new Date() });
        break;
      }
      case "keep_mine":
        v.sheetChangedAfterEdit = false;
        if (v.sheetPending) v.sheetHash = v.sheetPending.hash;     // don't ask again for this same change
        v.sheetPending = null; break;
      default: return fail(res, 400, "Choose cancel, keep, use the sheet version or keep yours.");
    }
    v.updatedByName = who;
    v.markModified("sheetPending");
    await v.save();
    res.json({ success: true, voucher: v.toObject(), review: await review(cid) });
  } catch (e) { fail(res, 500, "Could not update the voucher."); }
};

// POST /api/finance-sheet-hook/:companyId — called by the sheet (Apps Script)
// on every edit, with the secret. Answers at once; syncs a moment later so a
// burst of edits becomes one sync.
const pendingHooks = new Map();
exports.hook = async (req, res) => {
  try {
    const cid = String(req.params.companyId || "");
    if (!isId(cid)) return res.status(404).end();
    const secret = String(req.get("x-sheet-secret") || req.query.secret || "");
    const cfg = await FinanceSheetSync.findOne({ company: cid }).select("hookSecret enabled").lean();
    const ok = cfg && cfg.hookSecret && secret.length === cfg.hookSecret.length
      && crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(cfg.hookSecret));
    if (!ok) return res.status(403).json({ success: false });
    if (!cfg.enabled) return res.json({ success: true, skipped: "live sync is off" });
    clearTimeout(pendingHooks.get(cid));
    pendingHooks.set(cid, setTimeout(async () => {
      pendingHooks.delete(cid);
      try {
        const full = await FinanceSheetSync.findOne({ company: cid }).lean();
        if (full && full.enabled && !problems(full)) await sync.syncCompany(full);
      } catch (e) { console.error("[sheet-hook]", e.message); }
    }, 4000));
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false }); }
};
