// jobs/pmSyncJob.js — nightly Skyup CRM ↔ project management sync (2:30 AM IST).
// Reads from PM only: employees and PM clients/projects. Nothing is sent to PM
// (that happens only from the invoice's button). Does nothing unless PM_API_URL, PM_INTEGRATION_KEY and PM_LINK_COMPANY_ID are set.
const cron = require("node-cron");
const pm = require("../services/pmIntegrationService");

async function runPmSync() {
  const cid = pm.linkedCompanyId();
  if (!cid || !pm.enabledFor(cid)) return null;
  const r = await pm.syncAll(cid, "Nightly sync");
  console.log(`[pmSync] ${r.ok ? "ok" : "with errors"} — ${r.summary}${r.errors.length ? ` | ${r.errors.join(" | ")}` : ""}`);
  return r;
}

function startPmSyncJob() {
  if (!pm.linkedCompanyId()) { console.log("🔗 Project management link: off (PM_LINK_COMPANY_ID not set)"); return; }
  cron.schedule("30 2 * * *", () => { runPmSync().catch((e) => console.error("[pmSync]", e && e.message)); }, { timezone: "Asia/Kolkata" });
  console.log("🔗 Project management sync scheduled (nightly 2:30 AM IST)");
}

module.exports = { startPmSyncJob, runPmSync };
