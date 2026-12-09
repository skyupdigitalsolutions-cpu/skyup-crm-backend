// jobs/voucherSheetJob.js — Google Sheet → payment vouchers, live.
// Every minute: each company with live sync on is synced when its interval
// (1–60 min, default 2) has passed. Edits in the sheet also sync within a few
// seconds through the sheet's Apps Script hook; this job is the safety net.
"use strict";
const cron = require("node-cron");
const FinanceSheetSync = require("../models/FinanceSheetSync");
const { syncCompany } = require("../services/voucherSheetSync");

async function runVoucherSheetSync() {
  const list = await FinanceSheetSync.find({ enabled: true, spreadsheetId: { $ne: "" }, tab: { $ne: "" } }).lean();
  const now = Date.now();
  for (const cfg of list) {
    const due = !cfg.lastSyncAt || now - new Date(cfg.lastSyncAt).getTime() >= (cfg.intervalMin || 2) * 60000 - 5000;
    if (!due) continue;
    try { await syncCompany(cfg); }
    catch (e) { console.error(`[voucherSheetJob] company ${cfg.company}: ${e.message}`); }
  }
}

function startVoucherSheetJob() {
  cron.schedule("* * * * *", () => { runVoucherSheetSync().catch((e) => console.error("[voucherSheetJob]", e && e.message)); });
  console.log("📄 Google Sheet → payment vouchers sync scheduled (every minute, per-company interval)");
}
module.exports = { startVoucherSheetJob, runVoucherSheetSync };
