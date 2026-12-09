// controllers/financeController.js — NEW FILE
// Finance Dashboard API. Three kinds of caller share these handlers:
//   • admin / super_admin  (protectAdmin)      → full access to their company
//   • developer            (protectDeveloper)  → same, for /developer/companies/:companyId/finance
//   • employee             (protect)           → only invoices assigned to them,
//                                                and only follow-up date + remarks
"use strict";

const mongoose       = require("mongoose");
const FinanceInvoice = require("../models/FinanceInvoice");

// ── Keep the lead's revenueReceived in sync with real money collected ─────────────
// Marketing ROAS reads lead.revenueReceived. We set it to the total actually PAID across that lead's active invoices,
// so ROAS reflects money received (not a manually-typed deal value). Called after any invoice payment change.
const Lead = require("../models/Leads");
async function syncLeadRevenueFromInvoices(leadId) {
  try {
    if (!leadId) return;
    const invs = await FinanceInvoice.find({ lead: leadId, status: { $ne: "cancelled" } }).select("paidAmount").lean();
    const received = invs.reduce((sum, i) => sum + (Number(i.paidAmount) || 0), 0);
    await Lead.updateOne({ _id: leadId }, { $set: { revenueReceived: Math.round(received * 100) / 100 } });
  } catch (e) { /* best-effort; never block the invoice save */ }
}
const User           = require("../models/Users");
const { istDayKey }  = require("../utils/istDate");
const fin            = require("../services/financeService");

// ── helpers ──────────────────────────────────────────────────────────────────
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const num  = (v) => (v === "" || v === null || v === undefined ? NaN : Number(v));
const esc  = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function companyIdOf(req) {
  // Only a developer may pick the company via the URL. Everyone else is pinned
  // to the company on their own token — otherwise an admin/employee could reach
  // another tenant through /developer/companies/:companyId/finance.
  if (req.developer) return isId(req.params?.companyId) ? String(req.params.companyId) : null;
  const c =
    req.admin?.company?._id || req.admin?.company ||
    req.user?.companyId || req.user?.company?._id || req.user?.company ||
    null;
  return c ? String(c) : null;
}

function actorOf(req) {
  if (req.developer) return { id: req.developer._id, name: req.developer.name || "Developer", role: "developer" };
  if (req.admin)     return { id: req.admin._id,     name: req.admin.name || "Admin",         role: req.admin.role || "admin" };
  return { id: req.user?._id || req.user?.id || null, name: req.user?.name || "Employee", role: "employee" };
}

const fail = (res, code, message, extra = {}) => res.status(code).json({ success: false, message, ...extra });

function sendDup(res, e, fallback) {
  if (e && e.code === 11000) return fail(res, 409, "That invoice number is already used. Choose a different one.");
  console.error("[finance]", fallback, e && e.message);
  return fail(res, 500, fallback);
}

async function loadInvoice(req, res) {
  if (!isId(req.params.id)) { fail(res, 400, "Invalid invoice id"); return null; }
  const cid = companyIdOf(req);
  if (!cid) { fail(res, 400, "Company context not found"); return null; }
  const inv = await FinanceInvoice.findOne({ _id: req.params.id, company: cid });
  if (!inv) { fail(res, 404, "Invoice not found"); return null; }
  return inv;
}

async function resolveAssignee(cid, assignedTo) {
  if (!assignedTo) return { assignedTo: null, assignedToName: "" };
  if (!isId(assignedTo)) return { error: "Invalid employee" };
  const u = await User.findOne({ _id: assignedTo, company: cid }).select("name").lean();
  if (!u) return { error: "Employee not found in your company" };
  return { assignedTo: u._id, assignedToName: u.name || "" };
}

// "SDS/26-27/041" and "sds/26-27/041 " are the same number.
async function numberTaken(cid, number, exceptId = null) {
  const q = { company: cid, invoiceNumber: new RegExp(`^${esc(number)}$`, "i") };
  if (exceptId) q._id = { $ne: exceptId };
  return !!(await FinanceInvoice.exists(q));
}

// Receipt numbers: typed by hand, unique per company (capitals/spaces ignored).
// Returns { value } or { error }. exceptPaymentId lets a payment keep its own.
async function cleanReceiptNumber(cid, raw, exceptPaymentId = null) {
  const v = String(raw ?? "").trim();
  if (!v) return { value: "" };
  if (v.length > 40) return { error: "Receipt number is too long (max 40 characters)." };
  const match = { receiptNumber: new RegExp(`^${esc(v)}$`, "i") };
  if (exceptPaymentId) match._id = { $ne: new mongoose.Types.ObjectId(String(exceptPaymentId)) };
  if (await FinanceInvoice.exists({ company: cid, payments: { $elemMatch: match } })) return { error: `Receipt number ${v} is already used. Choose a different one.` };
  return { value: v };
}

// A payment can't be dated in the future (IST calendar day).
function paymentDay(value) {
  const d = value ? fin.parseDay(value) : fin.parseDay(new Date());
  if (!d) return { error: "Invalid payment date" };
  if (istDayKey(d) > fin.todayKey()) return { error: "A payment date can't be in the future." };
  return { date: d };
}

function parseFollowUp(value) {
  if (value === null || value === "" ) return { date: null };
  const d = fin.parseDay(value);
  if (!d) return { error: "Invalid follow-up date" };
  return { date: d };
}

function pushRemark(inv, actor, text, kind = "remark") {
  inv.remarks.push({ text, kind, by: actor.id, byName: actor.name, byRole: actor.role, at: new Date() });
}

const fmtDay = (d) => (d ? istDayKey(d) : "none");

// ── Form options: client sources + service names from Customize CRM ─────────
exports.getMeta = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!cid) return fail(res, 400, "Company context not found");
    const o = await fin.listOptions(cid);
    res.json({ success: true, sources: o.sources, services: o.services });
  } catch (e) { fail(res, 500, "Could not load options"); }
};

// ── Employees for the "assign follow-up to" dropdown ─────────────────────────
exports.listAssignees = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!cid) return fail(res, 400, "Company context not found");
    const users = await User.find({ company: cid }).select("name role").sort({ name: 1 }).lean();
    res.json({ success: true, assignees: users.map((u) => ({ _id: u._id, name: u.name, role: u.role })) });
  } catch (e) { fail(res, 500, "Could not load employees"); }
};

// ── List + summary ───────────────────────────────────────────────────────────
function buildFilter(cid, q) {
  const f = { company: new mongoose.Types.ObjectId(cid) };
  const today = fin.todayKey();
  const status = q.status || "all";

  if (status === "cancelled") f.status = "cancelled";
  else f.status = "active";

  if (status === "no_number") f.invoiceNumber = "";
  if (status === "unpaid" || status === "partial" || status === "paid") f.paymentStatus = status;
  if (status === "pending") f.paymentStatus = { $in: ["unpaid", "partial"] };
  if (status === "overdue") {
    f.paymentStatus = { $ne: "paid" };
    f.nextFollowUpDate = { $ne: null, $lt: fin.parseDay(today) };
  }
  if (status === "due_today") {
    f.paymentStatus = { $ne: "paid" };
    f.nextFollowUpDate = { $gte: fin.parseDay(today), $lte: fin.endOfDay(today) };
  }

  if (q.source === "lead" || q.source === "manual") f.source = q.source;
  if (q.clientSource) f.clientSource = String(q.clientSource).slice(0, 60);
  if (q.clientId && isId(q.clientId)) f.clientId = new mongoose.Types.ObjectId(q.clientId);
  if (q.assignedTo && isId(q.assignedTo)) f.assignedTo = new mongoose.Types.ObjectId(q.assignedTo);
  if (q.assignedTo === "none") f.assignedTo = null;

  const from = q.from ? fin.parseDay(q.from) : null;
  const to   = q.to   ? fin.parseDay(q.to)   : null;
  if (from || to) {
    f.conversionDate = {};
    if (from) f.conversionDate.$gte = from;
    if (to)   f.conversionDate.$lte = fin.endOfDay(istDayKey(to));
  }

  const ffrom = q.followFrom ? fin.parseDay(q.followFrom) : null;
  const fto   = q.followTo   ? fin.parseDay(q.followTo)   : null;
  if (ffrom || fto) {
    const r = f.nextFollowUpDate && typeof f.nextFollowUpDate === "object" ? f.nextFollowUpDate : {};
    if (ffrom) r.$gte = ffrom;
    if (fto)   r.$lte = fin.endOfDay(istDayKey(fto));
    f.nextFollowUpDate = r;
  }

  const term = String(q.q || "").trim().slice(0, 80);
  if (term) {
    const rx = new RegExp(esc(term), "i");
    f.$or = [{ invoiceNumber: rx }, { customerName: rx }, { businessName: rx }, { assignedToName: rx }, { service: rx }, { referredBy: rx }, { "payments.receiptNumber": rx }];
  }
  return f;
}

async function computeSummary(cid) {
  const today = fin.todayKey();
  const startToday = fin.parseDay(today);
  const endToday   = fin.endOfDay(today);
  const base = { company: new mongoose.Types.ObjectId(cid), status: "active" };
  const [agg] = await FinanceInvoice.aggregate([
    { $match: base },
    { $group: {
        _id: null,
        count:     { $sum: 1 },
        invoiced:  { $sum: "$totalAmount" },
        collected: { $sum: "$paidAmount" },
        outstanding: { $sum: "$balance" },
        paid:    { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, 1, 0] } },
        partial: { $sum: { $cond: [{ $eq: ["$paymentStatus", "partial"] }, 1, 0] } },
        unpaid:  { $sum: { $cond: [{ $eq: ["$paymentStatus", "unpaid"] }, 1, 0] } },
        overdue: { $sum: { $cond: [{ $and: [
          { $ne: ["$paymentStatus", "paid"] },
          { $ne: ["$nextFollowUpDate", null] },
          { $lt: ["$nextFollowUpDate", startToday] },
        ] }, 1, 0] } },
        dueToday: { $sum: { $cond: [{ $and: [
          { $ne: ["$paymentStatus", "paid"] },
          { $gte: ["$nextFollowUpDate", startToday] },
          { $lte: ["$nextFollowUpDate", endToday] },
        ] }, 1, 0] } },
        needsAmount: { $sum: { $cond: [{ $eq: ["$totalAmount", 0] }, 1, 0] } },
        needsNumber: { $sum: { $cond: [{ $eq: ["$invoiceNumber", ""] }, 1, 0] } },
    } },
  ]);
  const cancelled = await FinanceInvoice.countDocuments({ company: base.company, status: "cancelled" });
  const r = agg || {};
  return {
    count: r.count || 0, invoiced: r.invoiced || 0, collected: r.collected || 0, outstanding: r.outstanding || 0,
    paid: r.paid || 0, partial: r.partial || 0, unpaid: r.unpaid || 0,
    overdue: r.overdue || 0, dueToday: r.dueToday || 0, needsAmount: r.needsAmount || 0, needsNumber: r.needsNumber || 0, cancelled,
  };
}

// ── Invoice "from" details (FinanceSettings, falling back to the company) ────
const SELLER_FIELDS = ["legalName", "gstin", "address", "phone", "email", "bankDetails", "terms", "signatory"];

async function sellerFor(companyId) {
  const FinanceSettings = require("../models/FinanceSettings");
  const Company = require("../models/Company");
  const QuotationSettings = require("../models/QuotationSettings");
  const [st, co, qs] = await Promise.all([
    FinanceSettings.findOne({ company: companyId }).lean(),
    Company.findById(companyId).select("name brandName headerName address phone email logo brandLogoUrl headerLogoUrl website").lean(),
    QuotationSettings.findOne({ company: companyId }).select("letterheadUrl marginTopMm marginBottomMm marginSideMm").lean(),
  ]);
  const s = st || {};
  // Company letterhead (uploaded once in Quotations → Settings): printed behind
  // invoices, proformas and work orders; margins keep text off its header/footer.
  const letterhead = s.useLetterhead !== false && qs?.letterheadUrl
    ? { url: qs.letterheadUrl, top: Number(qs.marginTopMm ?? 40), bottom: Number(qs.marginBottomMm ?? 25), side: Number(qs.marginSideMm ?? 15) }
    : null;
  return {
    name:        s.legalName || co?.brandName || co?.headerName || co?.name || "",
    gstin:       s.gstin || "",
    address:     s.address || co?.address || "",
    phone:       s.phone || co?.phone || "",
    email:       s.email || co?.email || "",
    website:     co?.website || "",
    logo:        co?.headerLogoUrl || co?.brandLogoUrl || co?.logo || "",
    bankDetails: s.bankDetails || "",
    terms:       s.terms || "",
    signatory:   s.signatory || "",
    letterhead,
    letterheadAvailable: !!qs?.letterheadUrl,
  };
}

exports.sellerFor = sellerFor;

// GET/PUT /settings — finance team edits the invoice "from" block.
exports.getSettings = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!cid) return fail(res, 400, "Company context not found");
    const FinanceSettings = require("../models/FinanceSettings");
    const st = (await FinanceSettings.findOne({ company: cid }).lean()) || {};
    const settings = {};
    for (const k of SELLER_FIELDS) settings[k] = st[k] || "";
    settings.useLetterhead = st.useLetterhead !== false;
    res.json({ success: true, settings, preview: await sellerFor(cid) });
  } catch (e) { fail(res, 500, "Could not load invoice settings"); }
};

exports.updateSettings = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!cid) return fail(res, 400, "Company context not found");
    const FinanceSettings = require("../models/FinanceSettings");
    const b = req.body || {};
    const $set = {};
    for (const k of SELLER_FIELDS) if (b[k] !== undefined) $set[k] = String(b[k] ?? "").trim();
    if ($set.gstin) $set.gstin = $set.gstin.toUpperCase();
    if (b.useLetterhead !== undefined) $set.useLetterhead = b.useLetterhead !== false && b.useLetterhead !== "false";
    const st = await FinanceSettings.findOneAndUpdate(
      { company: cid }, { $set, $setOnInsert: { company: cid } },
      { new: true, upsert: true, runValidators: true }
    ).lean();
    const settings = {};
    for (const k of SELLER_FIELDS) settings[k] = st[k] || "";
    settings.useLetterhead = st.useLetterhead !== false;
    res.json({ success: true, settings, preview: await sellerFor(cid) });
  } catch (e) { fail(res, 500, e?.name === "ValidationError" ? "One of the fields is too long." : "Could not save invoice settings"); }
};

async function quotationInfoFor(inv) {
  if (!inv.quotation) return null;
  const Quotation = require("../models/Quotation");
  return Quotation.findOne({ _id: inv.quotation, company: inv.company })
    .select("number title status source fileUrl fileName lineItems currency oneTimeSubtotal recurringSubtotal discountAmount discountedBy gstPercent gstAmount grandTotal handledBy createdAt")
    .lean();
}

exports.listInvoices = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!cid) return fail(res, 400, "Company context not found");

    // Pull any newly converted leads in before listing
    await fin.migrateLegacy();
    await fin.syncConvertedLeads(cid);

    const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const sortMap = {
      conversion_desc: { conversionDate: -1, _id: -1 },
      conversion_asc:  { conversionDate: 1, _id: 1 },
      followup_asc:    { nextFollowUpDate: 1, _id: 1 },
      balance_desc:    { balance: -1, _id: -1 },
      amount_desc:     { totalAmount: -1, _id: -1 },
    };
    const sort = sortMap[req.query.sort] || sortMap.conversion_desc;
    const filter = buildFilter(cid, req.query);

    const [total, rows, summary] = await Promise.all([
      FinanceInvoice.countDocuments(filter),
      FinanceInvoice.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
      computeSummary(cid),
    ]);
    const now = new Date();
    res.json({
      success: true,
      invoices: rows.map((r) => fin.toDTO(r, now)),
      total, page, pages: Math.max(1, Math.ceil(total / limit)), summary,
    });
  } catch (e) {
    console.error("[finance] list:", e.message);
    fail(res, 500, "Could not load invoices");
  }
};

exports.getInvoice = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    const dto = fin.toDTO(inv);
    // Finance logins can't call /api/quotations, so send the linked quotation
    // along (same company only), plus the "from" block for the download.
    dto.quotationInfo = await quotationInfoFor(inv);
    res.json({ success: true, invoice: dto, seller: await sellerFor(inv.company) });
  } catch (e) { fail(res, 500, "Could not load invoice"); }
};

// ── Documents (invoice drawer → Documents) ───────────────────────────────────
// Everything for this client in one place: the lead's quotations (full, so the
// finance panel can print them with the company template), the proposal and
// other files uploaded on the lead's meetings, plus this invoice's proforma and
// work order details (those are on the invoice itself).
exports.getDocuments = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    const Quotation = require("../models/Quotation");
    const QuotationSettings = require("../models/QuotationSettings");
    const { settingsDTO } = require("./quotationController");
    const or = [];
    if (inv.quotation) or.push({ _id: inv.quotation });
    if (inv.lead) or.push({ lead: inv.lead });
    const quotations = or.length
      ? await Quotation.find({ company: inv.company, $or: or }).sort({ createdAt: -1 }).limit(20).lean()
      : [];
    const st = quotations.length ? await QuotationSettings.findOne({ company: inv.company }).lean() : null;

    const files = [];
    if (inv.lead) {
      const lead = await Lead.findOne({ _id: inv.lead, company: inv.company }).select("meetingRemarks").lean();
      for (const m of (lead && lead.meetingRemarks) || []) {
        for (const d of m.documents || []) if (d && d.url) files.push({ name: d.name || "Document", url: d.url, type: d.type || "document", at: d.uploadedAt || m.metAt });
        // meetings logged before the documents list existed
        if (m.documentUrl && !(m.documents || []).some((d) => d.url === m.documentUrl)) {
          files.push({ name: m.documentName || "Document", url: m.documentUrl, type: m.proposalSent ? "proposal" : "document", at: m.metAt });
        }
      }
    }
    files.sort((a, b) => (a.type === "proposal" ? 0 : 1) - (b.type === "proposal" ? 0 : 1) || new Date(b.at) - new Date(a.at));
    res.json({
      success: true,
      quotations: quotations.map((q) => ({ ...q, linked: !!(inv.quotation && String(inv.quotation) === String(q._id)) })),
      quotationSettings: quotations.length ? settingsDTO(st) : null,   // defaults when never saved
      files,
    });
  } catch (e) { fail(res, 500, "Could not load documents"); }
};

// Proforma number (own series, typed by hand) and date. Empty number clears it.
exports.setProforma = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    const b = req.body || {};
    const number = String(b.proformaNumber || "").trim();
    if (number.length > 40) return fail(res, 400, "Proforma number is too long (max 40 characters).");
    if (number && await FinanceInvoice.exists({ company: inv.company, _id: { $ne: inv._id }, proformaNumber: new RegExp(`^${esc(number)}$`, "i") })) {
      return fail(res, 409, `Proforma number ${number} is already used. Choose a different one.`);
    }
    let date = null;
    if (number) {
      date = b.proformaDate ? fin.parseDay(b.proformaDate) : (inv.proformaDate || fin.parseDay(new Date()));
      if (!date) return fail(res, 400, "Invalid proforma date.");
    }
    const actor = actorOf(req);
    const before = inv.proformaNumber;
    inv.proformaNumber = number;
    inv.proformaDate = date;
    if (before !== number) pushRemark(inv, actor, number ? `Proforma invoice ${number} ${before ? `(was ${before})` : "added"}.` : `Proforma number ${before} removed.`, "system");
    await inv.save();
    const dto = fin.toDTO(inv); dto.quotationInfo = await quotationInfoFor(inv);
    res.json({ success: true, invoice: dto });
  } catch (e) {
    if (e && e.code === 11000) return fail(res, 409, "That proforma number is already used. Choose a different one.");
    fail(res, 500, "Could not save the proforma details");
  }
};

// Work order details (printed for the client to sign).
exports.setWorkOrder = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    const b = req.body || {};
    const txt = (v, max) => String(v ?? "").trim().slice(0, max);
    const day = (v, label) => { if (!v) return { d: null }; const d = fin.parseDay(v); return d ? { d } : { error: `Invalid ${label}.` }; };
    const dt = day(b.date || new Date(), "work order date"); if (dt.error) return fail(res, 400, dt.error);
    const sd = day(b.startDate, "start date"); if (sd.error) return fail(res, 400, sd.error);
    inv.workOrder = {
      number: txt(b.number, 40), date: dt.d, startDate: sd.d,
      timeline: txt(b.timeline, 300), paymentTerms: txt(b.paymentTerms, 1500),
      scope: txt(b.scope, 4000), notes: txt(b.notes, 1500), updatedAt: new Date(),
    };
    await inv.save();
    const dto = fin.toDTO(inv); dto.quotationInfo = await quotationInfoFor(inv);
    res.json({ success: true, invoice: dto });
  } catch (e) { fail(res, 500, "Could not save the work order"); }
};

// ── Clients (a client can have many invoices / services) ─────────────────────
exports.listClients = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!cid) return fail(res, 400, "Company context not found");
    const match = { company: new mongoose.Types.ObjectId(cid) };
    const term = String(req.query.q || "").trim().slice(0, 80);
    if (term) { const rx = new RegExp(esc(term), "i"); match.$or = [{ customerName: rx }, { businessName: rx }]; }
    const rows = await FinanceInvoice.aggregate([
      { $match: match },
      { $sort: { createdAt: -1 } },
      { $group: {
          _id: { $ifNull: ["$clientId", "$_id"] },
          customerName: { $first: "$customerName" }, businessName: { $first: "$businessName" },
          clientSource: { $first: "$clientSource" }, referredBy: { $first: "$referredBy" },
          assignedTo: { $first: "$assignedTo" }, assignedToName: { $first: "$assignedToName" },
          invoices: { $sum: 1 },
          outstanding: { $sum: { $cond: [{ $eq: ["$status", "active"] }, "$balance", 0] } },
      } },
      { $sort: { customerName: 1 } },
      { $limit: 20 },
    ]);
    res.json({ success: true, clients: rows.map((r) => ({ clientId: r._id, ...r, _id: undefined })) });
  } catch (e) { fail(res, 500, "Could not load clients"); }
};

exports.clientInvoices = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!cid || !isId(req.params.clientId)) return fail(res, 400, "Invalid client");
    const rows = await FinanceInvoice.find({ company: cid, clientId: req.params.clientId }).sort({ conversionDate: -1, _id: -1 }).limit(100).lean();
    res.json({ success: true, invoices: rows.map((r) => fin.toDTO(r)) });
  } catch (e) { fail(res, 500, "Could not load this client's invoices"); }
};

// ── Create (manual) ──────────────────────────────────────────────────────────
// Two ways in:
//   • new client       → customerName + clientSource (+ referredBy for a referral)
//   • existing client  → clientId; the client's details are copied and this
//                        becomes a NEW service invoice with its own number,
//                        amount and payment history.
exports.createInvoice = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    if (!cid) return fail(res, 400, "Company context not found");
    const b = req.body || {};
    const actor = actorOf(req);

    // Invoice numbers are always typed in — never generated.
    const invoiceNumber = String(b.invoiceNumber || "").trim();
    if (!invoiceNumber) return fail(res, 400, "Enter the invoice number.");
    if (invoiceNumber.length > 40) return fail(res, 400, "Invoice number is too long");
    if (await numberTaken(cid, invoiceNumber)) return fail(res, 409, "That invoice number is already used. Choose a different one.");
    const invoiceDate = b.invoiceDate ? fin.parseDay(b.invoiceDate) : fin.parseDay(new Date());
    if (!invoiceDate) return fail(res, 400, "Invalid invoice date");

    const sv = fin.cleanServices(b.services);
    if (sv.error) return fail(res, 400, sv.error);

    // ── who is the client ──
    let client, base = null;
    if (b.clientId) {
      if (!isId(b.clientId)) return fail(res, 400, "Invalid client");
      base = await FinanceInvoice.findOne({ company: cid, clientId: b.clientId }).sort({ createdAt: -1 }).lean();
      if (!base) return fail(res, 404, "Client not found");
      client = { clientId: base.clientId, lead: base.lead || null, customerName: base.customerName, businessName: base.businessName, clientSource: base.clientSource || "", referredBy: base.referredBy || "" };
    } else if (b.pmClientId) {
      // Skyup: a client picked from project management
      const pm = require("../services/pmIntegrationService");
      if (!pm.enabledFor(cid)) return fail(res, 400, "Project management isn't linked for this company.");
      const pc = await require("../models/PmClient").findOne({ company: cid, pmId: String(b.pmClientId) }).lean();
      if (!pc) return fail(res, 404, "That project management client wasn't found — run Sync from PM.");
      if (b.pmProjectId && !(pc.projects || []).some((p) => p.pmId === String(b.pmProjectId))) return fail(res, 400, "That project doesn't belong to this client.");
      // Same PM client again → same CRM client (its invoices stay together)
      const prev = await FinanceInvoice.findOne({ company: cid, pmClientId: pc.pmId }).sort({ createdAt: -1 }).lean();
      client = {
        clientId: prev ? prev.clientId : new mongoose.Types.ObjectId(), lead: prev ? prev.lead || null : null,
        customerName: pc.name || pc.companyName, businessName: pc.companyName || "",
        clientSource: "Project management", referredBy: "",
        clientGSTIN: pc.gstNumber || "", clientAddress: pc.address || "",
        pmClientId: pc.pmId, pmProjectId: b.pmProjectId ? String(b.pmProjectId) : null,
      };
      if (prev) base = prev;
    } else {
      const customerName = String(b.customerName || "").trim();
      if (!customerName) return fail(res, 400, "Customer name is required");
      if (!String(b.clientSource || "").trim()) return fail(res, 400, "Select where this client came from.");
      const src = fin.cleanSource(b.clientSource, b.referredBy);
      if (src.error) return fail(res, 400, src.error);
      client = { clientId: new mongoose.Types.ObjectId(), lead: null, customerName, businessName: String(b.businessName || "").trim(), clientSource: src.clientSource, referredBy: src.referredBy };
    }

    const planned = b.installmentsPlanned === undefined || b.installmentsPlanned === "" || b.installmentsPlanned === null
      ? null : Math.floor(Number(b.installmentsPlanned));
    if (planned !== null && !(planned >= 1 && planned <= 120)) return fail(res, 400, "Number of installments must be between 1 and 120");

    // Follow-up owner: explicit choice, else the client's existing owner
    let assignee;
    if (b.assignedTo !== undefined && b.assignedTo !== "") assignee = await resolveAssignee(cid, b.assignedTo);
    else assignee = { assignedTo: (base && base.assignedTo) || null, assignedToName: (base && base.assignedToName) || "" };
    if (assignee.error) return fail(res, 400, assignee.error);

    const fu = parseFollowUp(b.nextFollowUpDate === undefined ? null : b.nextFollowUpDate);
    if (fu.error) return fail(res, 400, fu.error);

    const conversionDate = b.conversionDate ? fin.parseDay(b.conversionDate) : fin.parseDay(new Date());
    if (!conversionDate) return fail(res, 400, "Invalid conversion date");

    const inv = new FinanceInvoice({
      company: cid,
      source: "manual",
      autoCreated: false,
      lead: client.lead,
      clientId: client.clientId,
      invoiceNumber,
      invoiceDate,
      customerName: client.customerName,
      businessName: client.businessName,
      clientSource: client.clientSource,
      referredBy: client.referredBy,
      ...(client.pmClientId ? { pmClientId: client.pmClientId, pmProjectId: client.pmProjectId, pmPushedAt: new Date(), clientGSTIN: client.clientGSTIN, clientAddress: client.clientAddress } : {}),
      services: sv.services,
      description: String(b.description || "").trim(),
      assignedTo: assignee.assignedTo,
      assignedToName: assignee.assignedToName,
      assignedAdmin: (req.admin && !req.admin.isSuperAdmin ? req.admin._id : null) || (base && base.assignedAdmin) || null,
      createdBy: actor,
      conversionDate,
      installmentsPlanned: planned,
      nextFollowUpDate: fu.date,
    });
    inv.recalc();

    // Optional first payment taken at creation
    const first = num(b.initialPayment && b.initialPayment.amount);
    if (first > 0) {
      if (first > inv.totalAmount + 0.005) return fail(res, 400, "First payment is more than the total amount");
      const pd = paymentDay(b.initialPayment.paidOn);
      if (pd.error) return fail(res, 400, pd.error);
      const rn = await cleanReceiptNumber(cid, b.initialPayment.receiptNumber);
      if (rn.error) return fail(res, 409, rn.error);
      inv.payments.push({
        amount: first,
        paidOn: pd.date,
        receiptNumber: rn.value,
        method: String(b.initialPayment.method || "").trim(),
        reference: String(b.initialPayment.reference || "").trim(),
        recordedBy: actor.id, recordedByName: actor.name,
      });
      inv.recalc();
    }

    const remark = String(b.remark || "").trim();
    if (remark) pushRemark(inv, actor, remark);
    pushRemark(inv, actor, base ? "New service started for an existing client." : "Invoice created manually.", "system");

    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
    res.status(201).json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { sendDup(res, e, "Could not create invoice"); }
};

// ── Edit core details ────────────────────────────────────────────────────────
exports.updateInvoice = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    const cid = String(inv.company);
    const b = req.body || {};
    const actor = actorOf(req);
    const changes = [];
    const clientFields = {};   // shared by every invoice of this client

    if (b.customerName !== undefined) {
      const v = String(b.customerName).trim();
      if (!v) return fail(res, 400, "Customer name cannot be empty");
      inv.customerName = v; clientFields.customerName = v;
    }
    if (b.businessName !== undefined) { inv.businessName = String(b.businessName).trim(); clientFields.businessName = inv.businessName; }
    if (b.clientGSTIN !== undefined)   { inv.clientGSTIN   = String(b.clientGSTIN).trim().toUpperCase().slice(0, 20);  clientFields.clientGSTIN   = inv.clientGSTIN; }
    if (b.clientAddress !== undefined) { inv.clientAddress = String(b.clientAddress).trim().slice(0, 300);             clientFields.clientAddress = inv.clientAddress; }

    if (b.clientSource !== undefined || b.referredBy !== undefined) {
      const src = fin.cleanSource(b.clientSource !== undefined ? b.clientSource : inv.clientSource, b.referredBy !== undefined ? b.referredBy : inv.referredBy);
      if (src.error) return fail(res, 400, src.error);
      inv.clientSource = src.clientSource; inv.referredBy = src.referredBy;
      clientFields.clientSource = src.clientSource; clientFields.referredBy = src.referredBy;
    }

    if (b.description !== undefined) inv.description = String(b.description).trim();

    if (b.invoiceDate !== undefined && b.invoiceDate !== null && b.invoiceDate !== "") {
      const d = fin.parseDay(b.invoiceDate);
      if (!d) return fail(res, 400, "Invalid invoice date");
      if (istDayKey(d) !== (inv.invoiceDate ? istDayKey(inv.invoiceDate) : "")) { changes.push(`invoice date → ${istDayKey(d)}`); inv.invoiceDate = d; }
    }

    if (b.invoiceNumber !== undefined) {
      const v = String(b.invoiceNumber).trim();
      if (!v) return fail(res, 400, "Invoice number cannot be empty");
      if (v.length > 40) return fail(res, 400, "Invoice number is too long");
      if (v !== inv.invoiceNumber) {
        if (await numberTaken(cid, v, inv._id)) return fail(res, 409, "That invoice number is already used. Choose a different one.");
        changes.push(inv.invoiceNumber ? `invoice number ${inv.invoiceNumber} → ${v}` : `invoice number set to ${v}`);
        if (!inv.invoiceNumber && !inv.invoiceDate && b.invoiceDate === undefined) inv.invoiceDate = fin.parseDay(new Date());   // issued today
        inv.invoiceNumber = v;
      }
    }

    if (b.services !== undefined) {
      const sv = fin.cleanServices(b.services);
      if (sv.error) return fail(res, 400, sv.error);
      const sum = sv.services.reduce((t, x) => t + x.amount, 0);
      if (sum + 0.005 < inv.paidAmount) return fail(res, 400, `Services total (₹${sum}) can't be lower than what's already paid (₹${inv.paidAmount}).`);
      // The edit form always sends the services; only a real change counts.
      const sig = (list) => JSON.stringify((list || []).map((x) => [String(x.name || "").trim(), Math.round((Number(x.amount) || 0) * 100)]));
      if (sig(sv.services) !== sig(inv.services)) {
        inv.services = sv.services;
        inv.amountsEditedByHand = true;
        changes.push("services updated");
      }
    } else if (b.totalAmount !== undefined) {
      // Direct total only for invoices whose services carry no amounts yet
      const t = num(b.totalAmount);
      if (!(t >= 0)) return fail(res, 400, "Total amount must be a valid number");
      if (t + 0.005 < inv.paidAmount) return fail(res, 400, `Total can't be lower than what's already paid (₹${inv.paidAmount}).`);
      if (t !== inv.totalAmount) { changes.push(`total amount ₹${inv.totalAmount} → ₹${t}`); inv.totalAmount = t; inv.amountsEditedByHand = true; }
    }

    if (b.installmentsPlanned !== undefined) {
      if (b.installmentsPlanned === null || b.installmentsPlanned === "") inv.installmentsPlanned = null;
      else {
        const n = Math.floor(Number(b.installmentsPlanned));
        if (!(n >= 1 && n <= 120)) return fail(res, 400, "Number of installments must be between 1 and 120");
        inv.installmentsPlanned = n;
      }
    }

    if (b.conversionDate !== undefined) {
      const d = fin.parseDay(b.conversionDate);
      if (!d) return fail(res, 400, "Invalid conversion date");
      inv.conversionDate = d;
    }

    if (b.assignedTo !== undefined) {
      const a = await resolveAssignee(cid, b.assignedTo || null);
      if (a.error) return fail(res, 400, a.error);
      if (String(a.assignedTo || "") !== String(inv.assignedTo || "")) {
        changes.push(`follow-up owner → ${a.assignedToName || "unassigned"}`);
        inv.assignedTo = a.assignedTo;
        inv.assignedToName = a.assignedToName;
        inv.followUpReminderDay = null; // new owner should get today's reminder
      }
    }

    if (changes.length) pushRemark(inv, actor, `Updated: ${changes.join("; ")}.`, "system");
    inv.recalc();
    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);

    // Keep the client's other invoices consistent (name / business / source / referrer)
    if (Object.keys(clientFields).length && inv.clientId) {
      await FinanceInvoice.updateMany({ company: inv.company, clientId: inv.clientId, _id: { $ne: inv._id } }, { $set: clientFields });
    }
    res.json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { sendDup(res, e, "Could not update invoice"); }
};

// ── Payments (parts) ─────────────────────────────────────────────────────────
exports.addPayment = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    if (inv.status === "cancelled") return fail(res, 400, "This invoice is cancelled.");
    if (!(inv.totalAmount > 0)) return fail(res, 400, "Set the invoice's total amount before recording a payment.");

    const b = req.body || {};
    const amount = Math.round(num(b.amount) * 100) / 100;
    if (!(amount > 0)) return fail(res, 400, "Enter a payment amount greater than 0");
    if (amount > inv.balance + 0.005) return fail(res, 400, `Amount is more than the balance due (₹${inv.balance}).`);

    const pd = paymentDay(b.paidOn);
    if (pd.error) return fail(res, 400, pd.error);
    const paidOn = pd.date;

    const rn = await cleanReceiptNumber(String(inv.company), b.receiptNumber);
    if (rn.error) return fail(res, 409, rn.error);

    const actor = actorOf(req);
    inv.payments.push({
      amount, paidOn, receiptNumber: rn.value,
      method: String(b.method || "").trim(),
      reference: String(b.reference || "").trim(),
      note: String(b.note || "").trim(),
      recordedBy: actor.id, recordedByName: actor.name,
    });
    inv.recalc();
    pushRemark(inv, actor,
      `Payment of ₹${amount} received (part ${inv.payments.length}${inv.installmentsPlanned ? ` of ${inv.installmentsPlanned}` : ""})${rn.value ? `, receipt no. ${rn.value}` : ""}. ` +
      (inv.paymentStatus === "paid" ? "Invoice fully paid." : `Balance ₹${inv.balance}.`), "system");

    // Optional: schedule the next chase in the same step
    if (b.nextFollowUpDate !== undefined && inv.paymentStatus !== "paid") {
      const fu = parseFollowUp(b.nextFollowUpDate);
      if (fu.error) return fail(res, 400, fu.error);
      if (fmtDay(fu.date) !== fmtDay(inv.nextFollowUpDate)) { inv.nextFollowUpDate = fu.date; inv.followUpReminderDay = null; }
    }
    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
    res.status(201).json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { fail(res, 500, "Could not record payment"); }
};

exports.updatePayment = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    if (inv.status === "cancelled") return fail(res, 400, "This invoice is cancelled — reopen it to change payments.");
    const p = inv.payments.id(req.params.paymentId);
    if (!p) return fail(res, 404, "Payment not found");
    const b = req.body || {};
    const actor = actorOf(req);

    if (b.amount !== undefined) {
      const amount = Math.round(num(b.amount) * 100) / 100;
      if (!(amount > 0)) return fail(res, 400, "Enter a payment amount greater than 0");
      const others = inv.paidAmount - p.amount;
      if (others + amount > inv.totalAmount + 0.005) return fail(res, 400, "That would make total paid more than the invoice total.");
      p.amount = amount;
    }
    if (b.paidOn !== undefined) { const pd = paymentDay(b.paidOn); if (pd.error) return fail(res, 400, pd.error); p.paidOn = pd.date; }
    if (b.method !== undefined)    p.method = String(b.method).trim();
    if (b.reference !== undefined) p.reference = String(b.reference).trim();
    if (b.note !== undefined)      p.note = String(b.note).trim();
    let receiptNote = "";
    if (b.receiptNumber !== undefined) {
      const rn = await cleanReceiptNumber(String(inv.company), b.receiptNumber, p._id);
      if (rn.error) return fail(res, 409, rn.error);
      if (rn.value !== (p.receiptNumber || "")) receiptNote = rn.value ? ` Receipt no. ${rn.value}.` : " Receipt no. removed.";
      p.receiptNumber = rn.value;
    }

    inv.recalc();
    pushRemark(inv, actor, `A payment entry was edited (now ₹${p.amount}).${receiptNote}`, "system");
    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
    res.json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { fail(res, 500, "Could not update payment"); }
};

exports.deletePayment = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    if (inv.status === "cancelled") return fail(res, 400, "This invoice is cancelled — reopen it to change payments.");
    const p = inv.payments.id(req.params.paymentId);
    if (!p) return fail(res, 404, "Payment not found");
    const amt = p.amount;
    p.deleteOne();
    inv.recalc();
    pushRemark(inv, actorOf(req), `A payment entry of ₹${amt} was removed.`, "system");
    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
    res.json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { fail(res, 500, "Could not remove payment"); }
};

// ── Follow-up date + remarks (admins AND the assigned employee) ──────────────
async function applyFollowUp(inv, req, res) {
  const b = req.body || {};
  const actor = actorOf(req);
  if (inv.status === "cancelled") { fail(res, 400, "This invoice is cancelled."); return null; }
  if (inv.paymentStatus === "paid") { fail(res, 400, "This invoice is fully paid — no follow-up needed."); return null; }

  const fu = parseFollowUp(b.nextFollowUpDate === undefined ? null : b.nextFollowUpDate);
  if (fu.error) { fail(res, 400, fu.error); return null; }

  const before = fmtDay(inv.nextFollowUpDate);
  const after  = fmtDay(fu.date);
  inv.nextFollowUpDate = fu.date;
  if (before !== after) inv.followUpReminderDay = null; // re-arm the reminder for the new date

  const note = String(b.remark || "").trim();
  if (before !== after || note) {
    const head = fu.date ? `Follow-up ${before === "none" ? "set" : "moved"} to ${after}` : "Follow-up date cleared";
    pushRemark(inv, actor, note ? `${head} — ${note}` : head, "followup");
  }
  await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
  return inv;
}

exports.setFollowUp = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    const out = await applyFollowUp(inv, req, res); if (!out) return;
    res.json({ success: true, invoice: fin.toDTO(out) });
  } catch (e) { fail(res, 500, "Could not save follow-up"); }
};

exports.addRemark = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    const text = String((req.body && req.body.text) || "").trim();
    if (!text) return fail(res, 400, "Write a remark first");
    if (text.length > 1000) return fail(res, 400, "Remark is too long (max 1000 characters)");
    pushRemark(inv, actorOf(req), text);
    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
    res.status(201).json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { fail(res, 500, "Could not save remark"); }
};

// ── Cancel / reopen ──────────────────────────────────────────────────────────
exports.cancelInvoice = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    if (inv.status === "cancelled") return fail(res, 400, "Already cancelled");
    inv.status = "cancelled";
    inv.autoCancelled = false;
    inv.cancelledAt = new Date();
    inv.cancelReason = String((req.body && req.body.reason) || "").trim();
    inv.nextFollowUpDate = null;
    pushRemark(inv, actorOf(req), `Invoice cancelled${inv.cancelReason ? `: ${inv.cancelReason}` : "."}`, "system");
    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
    res.json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { fail(res, 500, "Could not cancel invoice"); }
};

exports.reopenInvoice = async (req, res) => {
  try {
    const inv = await loadInvoice(req, res); if (!inv) return;
    if (inv.status !== "cancelled") return fail(res, 400, "Invoice is not cancelled");
    inv.status = "active"; inv.cancelledAt = null; inv.cancelReason = ""; inv.autoCancelled = false;
    pushRemark(inv, actorOf(req), "Invoice reopened.", "system");
    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
    res.json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { fail(res, 500, "Could not reopen invoice"); }
};

// ── Employee endpoints (/my/*) ───────────────────────────────────────────────
exports.myFollowUps = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    const uid = req.user && (req.user._id || req.user.id);
    if (!cid || !uid) return fail(res, 400, "Company context not found");
    const filter = {
      company: new mongoose.Types.ObjectId(cid),
      assignedTo: new mongoose.Types.ObjectId(String(uid)),
      status: "active",
      paymentStatus: { $ne: "paid" },
    };
    const rows = await FinanceInvoice.find(filter)
      .sort({ nextFollowUpDate: 1, conversionDate: -1 }).limit(300).lean();
    const now = new Date();
    const list = rows.map((r) => fin.toDTO(r, now));
    res.json({
      success: true,
      invoices: list,
      counts: {
        overdue:  list.filter((i) => i.isOverdue).length,
        dueToday: list.filter((i) => i.isDueToday).length,
        total:    list.length,
      },
    });
  } catch (e) { fail(res, 500, "Could not load your follow-ups"); }
};

// GET /finance/my/invoices — every active invoice assigned to the employee,
// paid ones included (so they can re-send a receipt-style copy).
exports.myInvoices = async (req, res) => {
  try {
    const cid = companyIdOf(req);
    const uid = req.user && (req.user._id || req.user.id);
    if (!cid || !uid) return fail(res, 400, "Company context not found");
    const rows = await FinanceInvoice.find({
      company: new mongoose.Types.ObjectId(cid),
      assignedTo: new mongoose.Types.ObjectId(String(uid)),
      status: "active",
    }).sort({ conversionDate: -1 }).limit(500).lean();
    const now = new Date();
    res.json({ success: true, invoices: rows.map((r) => fin.toDTO(r, now)) });
  } catch (e) { fail(res, 500, "Could not load your invoices"); }
};

// GET /finance/my/:id/document — everything needed to print the invoice.
// Only once finance has given it a number: a client must never receive a
// numberless invoice.
exports.myInvoiceDocument = async (req, res) => {
  try {
    const inv = await loadMine(req, res); if (!inv) return;
    if (inv.status === "cancelled") return fail(res, 409, "This invoice is cancelled.");
    if (!inv.invoiceNumber) return fail(res, 409, "Finance hasn't added the invoice number yet. Ask them to add it, then download.");
    if (!(Number(inv.totalAmount) > 0)) return fail(res, 409, "This invoice has no amount yet. Ask finance to complete it.");
    const dto = fin.toDTO(inv);
    dto.quotationInfo = await quotationInfoFor(inv);
    res.json({ success: true, invoice: dto, seller: await sellerFor(inv.company) });
  } catch (e) { fail(res, 500, "Could not prepare the invoice"); }
};

// Employee may only touch invoices assigned to them
async function loadMine(req, res) {
  const inv = await loadInvoice(req, res); if (!inv) return null;
  const uid = String((req.user && (req.user._id || req.user.id)) || "");
  if (!inv.assignedTo || String(inv.assignedTo) !== uid) { fail(res, 403, "This invoice is not assigned to you."); return null; }
  return inv;
}

exports.myFollowUp = async (req, res) => {
  try {
    const inv = await loadMine(req, res); if (!inv) return;
    const out = await applyFollowUp(inv, req, res); if (!out) return;
    res.json({ success: true, invoice: fin.toDTO(out) });
  } catch (e) { fail(res, 500, "Could not save follow-up"); }
};

exports.myRemark = async (req, res) => {
  try {
    const inv = await loadMine(req, res); if (!inv) return;
    const text = String((req.body && req.body.text) || "").trim();
    if (!text) return fail(res, 400, "Write a remark first");
    if (text.length > 1000) return fail(res, 400, "Remark is too long (max 1000 characters)");
    pushRemark(inv, actorOf(req), text);
    await inv.save();
    if (inv.lead) await syncLeadRevenueFromInvoices(inv.lead);
    res.status(201).json({ success: true, invoice: fin.toDTO(inv) });
  } catch (e) { fail(res, 500, "Could not save remark"); }
};
