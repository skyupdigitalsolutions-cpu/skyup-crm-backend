// controllers/financeVoucherSheetController.js — Payment vouchers ← Excel file.
// The Excel file reaches the CRM two ways:
//   • the PC sync program (on the computer with the file) sends it every time
//     it's saved → POST /api/finance-excel-push/:companyId (key-checked)
//   • someone uploads it in the dashboard → POST /vouchers/sheet/upload
// Either way the latest copy is kept (FinanceExcelFile) and, with live sync on,
// synced at once. Finance dashboard only (same auth / company scoping as the
// voucher routes).
"use strict";
const crypto = require("crypto");
const mongoose = require("mongoose");
const FinanceSheetSync = require("../models/FinanceSheetSync");
const FinanceExcelFile = require("../models/FinanceExcelFile");
const FinanceVoucher = require("../models/FinanceVoucher");
const sync = require("../services/voucherSheetSync");
const { readXlsx } = require("../utils/xlsxRead");
const { pcProgram } = require("../services/excelPcProgram");

const MAX_STORED = 14 * 1024 * 1024;   // a Mongo document holds 16 MB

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
const newKey = () => crypto.randomBytes(18).toString("hex");
const header = (req, name, max = 500) => { try { return decodeURIComponent(String(req.get(name) || "")).slice(0, max); } catch { return String(req.get(name) || "").slice(0, max); } };

function pushUrl(req, cid) {
  const base = (process.env.PUBLIC_API_URL || "").replace(/\/+$/, "")
    || `${(req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0]}://${req.get("x-forwarded-host") || req.get("host")}`;
  return `${base}/api/finance-excel-push/${cid}`;
}

/** Body → clean config fields (only what's sent). */
function clean(b) {
  const out = {};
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
  return out;
}
function problems(cfg, hasFile) {
  if (!hasFile) return "Send the Excel file first: upload it, or start the PC sync program.";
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
const fileInfo = (f) => (f ? {
  fileName: f.fileName, fileModifiedAt: f.fileModifiedAt, receivedAt: f.receivedAt, via: f.via, byName: f.byName, size: f.size,
  tabs: (f.tabs || []).map((t) => t.name),
} : null);
const pcInfo = (cfg) => ({ lastSeen: cfg?.pcLastSeen || null, name: cfg?.pcName || "", path: cfg?.pcFilePath || "" });
async function ensureKey(cid) {
  const cur = await FinanceSheetSync.findOne({ company: cid }).select("hookSecret").lean();
  if (cur?.hookSecret) return cur.hookSecret;
  const key = newKey();
  await FinanceSheetSync.updateOne({ company: cid }, { $set: { hookSecret: key }, $setOnInsert: { company: cid } }, { upsert: true });
  return key;
}

/** Excel bytes → stored copy. Returns the saved file document. */
async function storeFile(cid, buf, meta) {
  const { tabs } = readXlsx(buf);
  if (Buffer.byteLength(JSON.stringify(tabs)) > MAX_STORED) {
    const e = new Error("The Excel file has too much in it to keep (over 14 MB of cells). Delete unused sheets or old rows."); e.code = "BAD_XLSX"; throw e;
  }
  const mod = meta.modifiedAt ? new Date(meta.modifiedAt) : null;
  return FinanceExcelFile.findOneAndUpdate({ company: cid }, { $set: {
    fileName: meta.fileName || "Excel file", fileModifiedAt: mod && !isNaN(mod) ? mod : null,
    receivedAt: new Date(), via: meta.via, byName: meta.byName || "", size: buf.length, tabs,
  }, $setOnInsert: { company: cid } }, { new: true, upsert: true }).lean();
}

/** After a new file: sync when live sync is on and the settings are complete. */
async function syncIfLive(cid, actor) {
  const cfg = await FinanceSheetSync.findOne({ company: cid }).lean();
  if (!cfg || !cfg.enabled || problems(cfg, true)) return { live: false };
  const result = await sync.syncCompany(cfg, { actor, fresh: true });
  return { live: true, result: { ...result, headers: undefined, sample: undefined, errors: result.errors.slice(0, 50) }, review: await review(cid) };
}

// GET /vouchers/sheet — settings, the latest file, the PC program, review counts
exports.getConfig = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const [cfg, file] = await Promise.all([
      FinanceSheetSync.findOne({ company: cid }).lean(),
      FinanceExcelFile.findOne({ company: cid }).select("-tabs.values").lean(),
    ]);
    res.json({
      success: true,
      config: cfg ? { ...cfg, hookSecret: undefined } : null,
      file: fileInfo(file),
      pc: pcInfo(cfg),
      review: await review(cid),
    });
  } catch (e) { fail(res, 500, "Could not load the Excel settings."); }
};

// POST /vouchers/sheet/upload — Excel file bytes (x-file-name, x-file-modified headers)
exports.upload = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    if (!Buffer.isBuffer(req.body) || !req.body.length) return fail(res, 400, "Choose an Excel file.");
    const file = await storeFile(cid, req.body, { fileName: header(req, "x-file-name", 260), modifiedAt: header(req, "x-file-modified", 40), via: "upload", byName: actorName(req) });
    let synced = { live: false };
    try { synced = await syncIfLive(cid, `Excel (${actorName(req)})`); }
    catch (e) { synced = { live: true, error: e.message }; }
    res.json({ success: true, file: fileInfo(file), ...synced });
  } catch (e) { fail(res, e.code === "BAD_XLSX" ? 400 : 500, e.code === "BAD_XLSX" ? e.message : "Could not read the Excel file."); }
};

// POST /vouchers/sheet/preview — the stored file with these settings: sheets,
// columns, the first rows and (with a mapping) what a sync would do.
exports.preview = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const [saved, file] = await Promise.all([FinanceSheetSync.findOne({ company: cid }).lean(), FinanceExcelFile.findOne({ company: cid }).lean()]);
    if (!file || !(file.tabs || []).length) return fail(res, 400, "Send the Excel file first: upload it, or start the PC sync program.");
    const cfg = { ...(saved || {}), company: cid, ...clean(req.body || {}) };
    const names = file.tabs.map((t) => t.name);
    const tab = cfg.tab && names.includes(cfg.tab) ? cfg.tab : names[0];
    const values = file.tabs.find((t) => t.name === tab).values || [];
    const { headers, rows } = sync.table(values, cfg.headerRow || 1);
    const out = { success: true, title: file.fileName, tabs: names, tab, headers, rows: rows.slice(0, 8), totalRows: rows.length, file: fileInfo(file) };
    if (cfg.mapping && cfg.mapping.amount) out.dryRun = await sync.syncCompany({ ...cfg, tab }, { dryRun: true, values });
    res.json(out);
  } catch (e) { fail(res, 400, e.message || "Could not read the Excel file."); }
};

// PUT /vouchers/sheet — save settings (and turn live sync on/off)
exports.saveConfig = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const set = clean(req.body || {});
    const [cur0, hasFile] = await Promise.all([FinanceSheetSync.findOne({ company: cid }).lean(), FinanceExcelFile.exists({ company: cid })]);
    const cur = cur0 || {};
    const next = { ...cur, ...set };
    if (next.enabled) { const p = problems(next, !!hasFile); if (p) return fail(res, 400, p); }
    // Changing the ID column re-keys every row: existing vouchers from the
    // file would all look "removed" and come back as new ones.
    if (set.mapping && cur.mapping && (set.mapping.key || "") !== (cur.mapping.key || "")) {
      const n = await FinanceVoucher.countDocuments({ company: cid, source: "sheet" });
      if (n && !req.body.confirmKeyChange) {
        return res.status(409).json({ success: false, needsConfirm: true, message: `${n} voucher(s) already came from the Excel file. Changing the ID column makes them look removed and imports those rows again as new vouchers.` });
      }
    }
    if (!cur.hookSecret) set.hookSecret = newKey();
    set.updatedByName = actorName(req);
    const cfg = await FinanceSheetSync.findOneAndUpdate({ company: cid }, { $set: set, $setOnInsert: { company: cid } }, { new: true, upsert: true, runValidators: true }).lean();
    res.json({ success: true, config: { ...cfg, hookSecret: undefined }, pc: pcInfo(cfg) });
  } catch (e) { fail(res, 500, e.name === "ValidationError" ? "Check the settings." : "Could not save the settings."); }
};

// POST /vouchers/sheet/sync — sync now from the latest file
exports.syncNow = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const [cfg, hasFile] = await Promise.all([FinanceSheetSync.findOne({ company: cid }).lean(), FinanceExcelFile.exists({ company: cid })]);
    const p = cfg ? problems(cfg, !!hasFile) : "Set up the Excel file first.";
    if (p) return fail(res, 400, p);
    const result = await sync.syncCompany(cfg, { actor: `Excel (${actorName(req)})` });
    res.json({ success: true, result: { ...result, headers: undefined }, review: await review(cid) });
  } catch (e) { fail(res, 400, e.message || "Sync failed."); }
};

// GET /vouchers/sheet/pc-program — the PC sync program, with this company's key
exports.pcProgram = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    const key = await ensureKey(cid);
    res.json({ success: true, fileName: "Skyup Excel Sync.cmd", content: pcProgram({ url: pushUrl(req, cid), key }) });
  } catch (e) { fail(res, 500, "Could not prepare the PC sync program."); }
};

// POST /vouchers/sheet/reset-key — the old PC program stops working
exports.resetKey = async (req, res) => {
  try {
    const cid = companyIdOf(req); if (!cid) return fail(res, 400, "Company not resolved.");
    await FinanceSheetSync.updateOne({ company: cid }, { $set: { hookSecret: newKey(), pcLastSeen: null }, $setOnInsert: { company: cid } }, { upsert: true });
    res.json({ success: true });
  } catch (e) { fail(res, 500, "Could not reset the key."); }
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
        v.status = "cancelled"; v.cancelReason = v.sheetMissingReason || "Removed from the Excel file";
        v.sheetMissing = false; break;
      case "keep":
        v.sheetMissing = false; v.sheetKeep = true; break;
      case "use_sheet": {
        const p = v.sheetPending;
        if (!p || !p.data) return fail(res, 400, "There's no newer Excel version.");
        const data = { ...p.data, voucherDate: new Date(p.data.voucherDate), lines: (p.data.lines || []).map((l) => ({ ...l, date: l.date ? new Date(l.date) : null })) };
        if (sync.fyOf(data.voucherDate) !== v.fy) return fail(res, 400, `The Excel date is in another financial year; this voucher's number belongs to ${v.fy}.`);
        Object.assign(v, data, { sheetHash: p.hash, sheetPending: null, sheetChangedAfterEdit: false, sheetEditedInCrm: false, sheetSyncedAt: new Date() });
        break;
      }
      case "keep_mine":
        v.sheetChangedAfterEdit = false;
        if (v.sheetPending) v.sheetHash = v.sheetPending.hash;     // don't ask again for this same change
        v.sheetPending = null; break;
      default: return fail(res, 400, "Choose cancel, keep, use the Excel version or keep yours.");
    }
    v.updatedByName = who;
    v.markModified("sheetPending");
    await v.save();
    res.json({ success: true, voucher: v.toObject(), review: await review(cid) });
  } catch (e) { fail(res, 500, "Could not update the voucher."); }
};

// POST /api/finance-excel-push/:companyId — from the PC sync program, with the
// key in x-sync-key. Body = the Excel file's bytes; an empty body (?ping=1)
// only says the program is running.
exports.push = async (req, res) => {
  try {
    const cid = String(req.params.companyId || "");
    if (!isId(cid)) return res.status(404).json({ success: false });
    const key = String(req.get("x-sync-key") || "");
    const cfg = await FinanceSheetSync.findOne({ company: cid }).select("hookSecret enabled").lean();
    const ok = cfg && cfg.hookSecret && key.length === cfg.hookSecret.length
      && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(cfg.hookSecret));
    if (!ok) return res.status(403).json({ success: false, message: "Wrong key: download the PC sync program again from the finance dashboard." });

    const seen = { pcLastSeen: new Date(), pcName: header(req, "x-pc-name", 120), pcFilePath: header(req, "x-file-path", 500) };
    await FinanceSheetSync.updateOne({ company: cid }, { $set: seen });
    const hasBody = Buffer.isBuffer(req.body) && req.body.length > 0;
    if (!hasBody) return res.json({ success: true, live: !!cfg.enabled });

    const file = await storeFile(cid, req.body, { fileName: header(req, "x-file-name", 260), modifiedAt: header(req, "x-file-modified", 40), via: "pc", byName: seen.pcName });
    let synced = { live: false };
    try { synced = await syncIfLive(cid, "Excel (PC sync)"); }
    catch (e) { synced = { live: true, error: e.message }; }
    const r = synced.result;
    res.json({
      success: true, fileName: file.fileName, tabs: (file.tabs || []).length, live: synced.live, error: synced.error,
      result: r ? { created: r.created, updated: r.updated, unchanged: r.unchanged, held: r.held, missing: r.missing, errors: r.errors.length } : undefined,
    });
  } catch (e) {
    res.status(e.code === "BAD_XLSX" ? 400 : 500).json({ success: false, message: e.code === "BAD_XLSX" ? e.message : "The CRM couldn't take the file. It will try again." });
  }
};
