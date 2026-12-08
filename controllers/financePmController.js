// controllers/financePmController.js — Finance panel ↔ project management (PM) link.
// Only the company named in PM_LINK_COMPANY_ID sees any of this (see services/pmIntegrationService.js).
const mongoose = require("mongoose");
const pm = require("../services/pmIntegrationService");
const PmClient = require("../models/PmClient");

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function companyIdOf(req) {
  if (req.developer) return isId(req.params?.companyId) ? String(req.params.companyId) : null;
  const c = req.admin?.company?._id || req.admin?.company || null;
  return c ? String(c) : null;
}
function guard(req, res) {
  const cid = companyIdOf(req);
  if (!cid) { fail(res, 400, "Company context not found"); return null; }
  if (!pm.enabledFor(cid)) { fail(res, 404, "Project management isn't linked for this company."); return null; }
  return cid;
}

// GET /pm/status — always answers (enabled:false hides the PM buttons)
exports.status = async (req, res) => {
  const cid = companyIdOf(req);
  if (!cid) return fail(res, 400, "Company context not found");
  try { res.json({ success: true, ...(await pm.status(cid)) }); } catch (e) { fail(res, 500, e.message); }
};

// POST /pm/sync — "Sync from PM" button
let running = false;
exports.sync = async (req, res) => {
  const cid = guard(req, res); if (!cid) return;
  if (running) return fail(res, 409, "A sync is already running — try again in a minute.");
  running = true;
  try {
    const r = await pm.syncAll(cid, req.admin?.name ? `${req.admin.name} (button)` : "Sync button");
    res.status(r.ok ? 200 : 207).json({ success: r.ok, ...r, ...(await pm.status(cid)) });
  } catch (e) { fail(res, 502, e.message); }
  finally { running = false; }
};

// GET /pm/attendance?employee=&month=YYYY-MM — fills a salary slip
exports.attendance = async (req, res) => {
  const cid = guard(req, res); if (!cid) return;
  const month = String(req.query.month || "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return fail(res, 400, "month must be YYYY-MM");
  if (!isId(req.query.employee)) return fail(res, 400, "Invalid employee");
  try { res.json({ success: true, attendance: await pm.attendanceFor(cid, month, req.query.employee) }); }
  catch (e) { fail(res, e.status && e.status < 500 ? e.status : 502, e.message); }
};

// GET /pm/clients?q= — the new-invoice picker (from the synced copy)
exports.clients = async (req, res) => {
  const cid = guard(req, res); if (!cid) return;
  const q = String(req.query.q || "").trim().slice(0, 80);
  const f = { company: cid };
  if (q) { const rx = new RegExp(esc(q), "i"); f.$or = [{ name: rx }, { companyName: rx }, { email: rx }, { phone: rx }, { "projects.title": rx }]; }
  try {
    const clients = await PmClient.find(f).sort({ companyName: 1 }).limit(30).lean();
    res.json({ success: true, clients });
  } catch (e) { fail(res, 500, e.message); }
};

// POST /pm/push/:invoiceId — "Send to project management" on an invoice.
// The only way anything goes from the CRM to project management.
exports.push = async (req, res) => {
  const cid = guard(req, res); if (!cid) return;
  if (!isId(req.params.invoiceId)) return fail(res, 400, "Invalid invoice");
  try {
    const FinanceInvoice = require("../models/FinanceInvoice");
    const fin = require("../services/financeService");
    const inv = await FinanceInvoice.findOne({ _id: req.params.invoiceId, company: cid }).lean();
    if (!inv) return fail(res, 404, "Invoice not found");
    if (inv.status === "cancelled") return fail(res, 400, "This invoice is cancelled.");
    const r = await pm.pushInvoice(inv);
    const fresh = await FinanceInvoice.findOne({ _id: inv._id, company: cid });
    if (!r.ok) return res.status(422).json({ success: false, message: r.error, invoice: fin.toDTO(fresh) });
    res.json({ success: true, client: r.client, project: r.project, invoice: fin.toDTO(fresh) });
  } catch (e) { fail(res, 502, e.message); }
};
