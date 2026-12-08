// services/pmIntegrationService.js
// Link between the CRM finance panel and Skyup's project management (PM) app.
// Only ONE company uses it: the one whose id is PM_LINK_COMPANY_ID.
//
//   PM → CRM  employees (Finance → Employees), monthly attendance (salary
//             slips), clients + projects (pick when creating an invoice)
//   CRM → PM  only when finance clicks "Send to project management" on an
//             invoice: the client becomes a PM client with a "planning" project
//             (no tasks auto-assigned there). Nothing is sent automatically.
//
// Environment (CRM server):
//   PM_API_URL           e.g. https://pm-api.skyupdigitalsolutions.com
//   PM_INTEGRATION_KEY   same value as CRM_INTEGRATION_KEY on the PM server (24+ chars)
//   PM_LINK_COMPANY_ID   the Skyup company's _id in this CRM
const axios = require("axios");
const mongoose = require("mongoose");
const FinanceEmployee = require("../models/FinanceEmployee");
const FinanceInvoice = require("../models/FinanceInvoice");
const PmClient = require("../models/PmClient");
const PmSyncState = require("../models/PmSyncState");
const Lead = require("../models/Leads");

const cfg = () => ({
  url: String(process.env.PM_API_URL || "").trim().replace(/\/+$/, ""),
  key: String(process.env.PM_INTEGRATION_KEY || "").trim(),
  company: String(process.env.PM_LINK_COMPANY_ID || "").trim(),
});

/** Is the PM link on for this company? */
function enabledFor(companyId) {
  const c = cfg();
  return !!(c.url && c.key && c.company && companyId && String(companyId._id || companyId) === c.company);
}
const linkedCompanyId = () => cfg().company || null;

async function call(method, path, data) {
  const c = cfg();
  try {
    const res = await axios({
      method, url: `${c.url}/api/integration${path}`, data,
      headers: { "x-integration-key": c.key }, timeout: 25000,
    });
    return res.data;
  } catch (e) {
    const status = e.response && e.response.status;
    const msg = (e.response && e.response.data && e.response.data.message) || e.message;
    const err = new Error(status === 401 ? "Project management refused the key (PM_INTEGRATION_KEY doesn't match)." :
      !status ? `Project management is not reachable (${e.code || e.message}).` : msg);
    err.status = status || 0;
    throw err;
  }
}

const clean = (v) => String(v ?? "").trim();
const day = (v) => (v ? new Date(v) : null);

// ── Employees ────────────────────────────────────────────────────────────────
// Synced fields are refreshed from PM when PM has a value (a blank in PM never
// wipes what finance typed). Admin logins in PM are not added as employees.
const SYNCED = ["name", "employeeCode", "designation", "department", "email", "phone", "bankName", "bankAcNo", "ifsc", "pan", "uan", "esic"];

async function syncEmployees(companyId) {
  const cid = new mongoose.Types.ObjectId(String(companyId));
  const { employees = [] } = await call("get", "/employees");
  const mine = await FinanceEmployee.find({ company: cid }).lean();
  const byPm = new Map(mine.filter((e) => e.pmUserId).map((e) => [e.pmUserId, e]));
  const free = mine.filter((e) => !e.pmUserId);
  const now = new Date();
  let created = 0, updated = 0, linked = 0;

  for (const p of employees) {
    let e = byPm.get(p.id);
    if (!e) {   // link an employee finance already added by hand: same email, else same code, else same name
      const em = clean(p.email).toLowerCase(), code = clean(p.employeeCode).toLowerCase(), nm = clean(p.name).toLowerCase();
      e = free.find((x) => em && clean(x.email).toLowerCase() === em) ||
          free.find((x) => code && clean(x.employeeCode).toLowerCase() === code) ||
          free.find((x) => nm && clean(x.name).toLowerCase() === nm);
      if (e) { free.splice(free.indexOf(e), 1); linked++; }
    }
    const set = { pmUserId: p.id, pmStatus: p.status || "", pmSyncedAt: now, active: p.status !== "inactive" };
    for (const k of SYNCED) if (clean(p[k])) set[k] = clean(p[k]);
    if (p.dateOfJoining) set.dateOfJoining = day(p.dateOfJoining);
    if (p.dob) set.dob = day(p.dob);

    if (e) {
      await FinanceEmployee.updateOne({ _id: e._id, company: cid }, { $set: set });
      updated++;
    } else {
      if (p.status === "inactive" || p.role === "admin" || !clean(p.name)) continue;
      await FinanceEmployee.create({ company: cid, ...set, createdByName: "Project management sync" });
      created++;
    }
  }
  return { created, updated, linked };
}

// ── Attendance for salary slips ──────────────────────────────────────────────
// Loss-of-pay days = absent + unpaid leave + half of half-days.
// Pay days = calendar days of the month − loss-of-pay days.
async function attendanceFor(companyId, month, employeeId) {
  const cid = new mongoose.Types.ObjectId(String(companyId));
  const emp = await FinanceEmployee.findOne({ _id: employeeId, company: cid }).lean();
  if (!emp) { const e = new Error("Employee not found"); e.status = 404; throw e; }
  if (!emp.pmUserId) { const e = new Error("This employee isn't linked to project management. Run 'Sync from PM' first."); e.status = 400; throw e; }
  const r = await call("get", `/attendance?month=${encodeURIComponent(month)}`);
  const a = (r.data || []).find((x) => x.id === emp.pmUserId);
  if (!a) { const e = new Error("No attendance found in project management for this employee."); e.status = 404; throw e; }
  const lopDays = Math.round((a.absent + a.unpaidLeave + a.halfDay * 0.5) * 10) / 10;
  return {
    month: r.month, complete: !!r.complete, daysInMonth: r.daysInMonth, workingDaysInMonth: r.workingDaysInMonth,
    ...a, lopDays, payDays: Math.max(0, Math.round((r.daysInMonth - lopDays) * 10) / 10),
  };
}

// ── Clients + projects (for the new-invoice picker) ──────────────────────────
async function syncClients(companyId) {
  const cid = new mongoose.Types.ObjectId(String(companyId));
  const { clients = [] } = await call("get", "/clients");
  const now = new Date();
  for (const c of clients) {
    await PmClient.updateOne({ company: cid, pmId: c.id }, { $set: {
      company: cid, pmId: c.id, name: clean(c.name), companyName: clean(c.companyName), email: clean(c.email), phone: clean(c.phone),
      address: clean(c.address), gstNumber: clean(c.gstNumber), isActive: c.isActive !== false, crmRef: c.crmRef || null,
      projects: (c.projects || []).map((p) => ({ pmId: p.id, title: clean(p.title), status: clean(p.status), type: clean(p.type), startDate: day(p.startDate), endDate: day(p.endDate) })),
      syncedAt: now,
    } }, { upsert: true });
  }
  const removed = await PmClient.deleteMany({ company: cid, pmId: { $nin: clients.map((c) => c.id) } });
  return { clients: clients.length, removed: removed.deletedCount || 0 };
}

// ── CRM → PM: one invoice's client, on request from the finance dashboard ────
async function pushInvoice(inv) {
  if (!inv || !enabledFor(inv.company)) return { ok: false, error: "Project management isn't linked for this company." };
  const lead = inv.lead ? await Lead.findOne({ _id: inv.lead, company: inv.company }).select("name email mobile businessName").lean() : null;
  const services = (inv.services || []).map((s) => s.name).filter(Boolean);
  const body = {
    crmRef: String(inv.lead || inv.clientId),
    name: inv.customerName || (lead && lead.name) || "",
    companyName: inv.businessName || (lead && lead.businessName) || "",
    email: (lead && lead.email) || "",
    phone: (lead && lead.mobile) || "",
    address: inv.clientAddress || "",
    gstNumber: inv.clientGSTIN || "",
    project: {
      services, budget: inv.totalAmount ? String(inv.totalAmount) : "",
      startDate: inv.conversionDate || new Date(), requirements: inv.description || "",
      title: `${inv.businessName || inv.customerName} — ${services.join(", ") || "New project"}`,
    },
  };
  try {
    const r = await call("post", "/clients", body);
    const firstTime = !inv.pmPushedAt;
    await FinanceInvoice.updateOne({ _id: inv._id }, {
      $set: { pmClientId: r.client && r.client.id, pmProjectId: r.project && r.project.id, pmPushedAt: new Date(), pmPushError: "" },
      ...(firstTime ? { $push: { remarks: { text: `Added to project management: client ${r.client.action}${r.project ? `, project "${r.project.title}" (${r.project.action}, planning)` : ""}.`, kind: "system", byName: "System", byRole: "system", at: new Date() } } } : {}),
    });
    return { ok: true, client: r.client, project: r.project };
  } catch (e) {
    const msg = e.status === 422 && /email/i.test(e.message)
      ? "Not sent to project management: it needs the client's email. Add the email on the lead, then send again."
      : `Not sent to project management: ${e.message}`;
    await FinanceInvoice.updateOne({ _id: inv._id }, { $set: { pmPushError: msg.slice(0, 300) } });
    return { ok: false, error: msg };
  }
}

/** Everything, in order. Records the outcome for the "last synced" line. */
async function syncAll(companyId, by = "Nightly sync") {
  const cid = new mongoose.Types.ObjectId(String(companyId));
  const parts = [], errors = [];
  const step = async (label, fn) => { try { return await fn(); } catch (e) { errors.push(`${label}: ${e.message}`); return null; } };
  const emp = await step("employees", () => syncEmployees(cid));
  if (emp) parts.push(`employees ${emp.created} added, ${emp.updated} updated`);
  const cl = await step("clients", () => syncClients(cid));
  if (cl) parts.push(`${cl.clients} PM clients`);
  const summary = parts.join(" · ");
  await PmSyncState.updateOne({ company: cid }, { $setOnInsert: { company: cid, linkedSince: new Date() }, $set: { lastSyncAt: new Date(), lastOk: errors.length === 0, lastSummary: summary, lastError: errors.join(" | ").slice(0, 500), lastBy: by } }, { upsert: true });
  return { ok: errors.length === 0, summary, errors };
}

async function status(companyId) {
  if (!enabledFor(companyId)) return { enabled: false };
  const st = await PmSyncState.findOne({ company: companyId }).lean();
  return { enabled: true, linkedSince: st && st.linkedSince, lastSyncAt: st && st.lastSyncAt, lastOk: st && st.lastOk, lastSummary: (st && st.lastSummary) || "", lastError: (st && st.lastError) || "", lastBy: (st && st.lastBy) || "" };
}

module.exports = { enabledFor, linkedCompanyId, syncEmployees, attendanceFor, syncClients, pushInvoice, syncAll, status };
