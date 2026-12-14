// routes/leadRoute.js — Merge Number removed; Single Additional Phone Number system
const express = require("express");
// Lead updates from Lead Detail also clear "Remark pending" in Calls by Day.
const { markCallHandled } = require("../utils/callLogHandled");
const router = express.Router();

const {
  getLead,
  getLeads,
  getLeadsByCampaign,
  getDistinctCampaigns,
  createLead,
  adminCreateLead,
  adminCreateLeadsBulk,
  adminImportCSV,
  userImportCSV,
  updateLead,
  markFollowUpDone,
  patchLead,
  patchLeadTemperature,
  markNotInterested,
  markColdReassign,
  markInvalid,
  deleteLead,
  adminUpdateLead,
  adminDeleteLead,
  closeLeadWrongEntry,
  closeLeadByUser,
  getMyLeads,
  updateLeadEmail,
  bulkUpdateEmails,
  adminGetAllLeads,
  adminGetLead,
  checkDuplicate,
  logPhoneReveal,
  logEmailReveal,
  getFollowUpAlerts,
  getPendingNotifications,
  addSecondaryPhone,
  removeSecondaryPhone,
  swapPhones,
  mergeLead,
  getLeadActionSummary,
  getFilterOptions,
} = require("../controllers/leadController");

const { protect, protectAny } = require("../middlewares/authMiddleware");
const { protectAdmin } = require("../middlewares/adminAuthMiddleware");
const { protectSuperAdmin } = require("../middlewares/superAdminMiddleware");
const { validateObjectId } = require("../middlewares/validateObjectId");
const { checkLimit } = require("../middlewares/entitlementMiddleware");
const Lead = require("../models/Leads");

// Shared lead count function — counts all leads for the company
const countCompanyLeads = async (req) => {
  const companyId =
    req.admin?.company?._id || req.admin?.company ||
    req.superAdmin?.company?._id || req.superAdmin?.company ||
    req.user?.company?._id  || req.user?.company  || null;
  if (!companyId) return 0;
  return Lead.countDocuments({ company: companyId });
};

// ── Lead assignment: company default, shared admin pool, admin groups ───────
// (protectAdmin accepts admin AND super_admin tokens.) Must come BEFORE /:id.
{
  const la = require("../controllers/leadAssignmentController");
  router.get("/assignment/options",            protectAdmin, la.getAssignmentOptions);
  router.put("/assignment/settings",           protectAdmin, la.updateAssignmentSettings);
  router.post("/assignment/claim",             protectAdmin, la.claimPoolLeads);
  router.get("/assignment/unassigned",         protectAdmin, la.listUnassigned);
  router.get("/assignment/groups",             protectAdmin, la.listGroups);
  router.post("/assignment/groups",            protectAdmin, la.createGroup);
  router.put("/assignment/groups/:groupId",    protectAdmin, la.updateGroup);
  router.delete("/assignment/groups/:groupId", protectAdmin, la.deleteGroup);
}

// ── Lead export with super-admin approval (single use, expires at midnight IST)
{
  const ex = require("../controllers/exportRequestController");
  router.get("/export-requests/mine",          protectAdmin, ex.getMyExportRequest);
  router.post("/export-requests",              protectAdmin, ex.createExportRequest);
  router.get("/export-requests",               protectAdmin, ex.listExportRequests);
  router.post("/export-requests/:id/approve",  protectAdmin, ex.approveExportRequest);
  router.post("/export-requests/:id/reject",   protectAdmin, ex.rejectExportRequest);
  router.post("/admin/export",                 protectAdmin, ex.exportLeads);
}

// ── Duplicate-check endpoints (must come BEFORE /:id wildcard) ───────────────
router.get("/check-duplicate", protect, checkDuplicate);
router.get("/admin/check-duplicate", protectAdmin, checkDuplicate);

// ── Follow-up alert notification endpoints ────────────────────────────────────
router.get("/follow-up-alerts", protect, getFollowUpAlerts);
router.get("/filter-options", protect, getFilterOptions);   // custom-field filters configured per company
router.get("/admin/follow-up-alerts", protectAdmin, getFollowUpAlerts);
// Bell fetch-on-open: current pending no-action + follow-up notifications.
router.get("/admin/pending-notifications", protectAdmin, getPendingNotifications);

// ── RULE: All specific/named routes MUST come before wildcard /:id routes ─────

// ── GET ───────────────────────────────────────────────────────────────────────
router.get("/admin/all", protectAdmin, adminGetAllLeads);
router.get("/admin/one/:id", protectAdmin, validateObjectId("id"), adminGetLead);   // one lead for the details drawer (Call monitoring)
router.get("/my-leads", protectAny, getMyLeads);
router.get("/by-campaign", protectAdmin, getLeadsByCampaign);
router.get("/distinct-campaigns", protectAdmin, getDistinctCampaigns);
router.get("/", protect, getLeads);
// AI action summary (employee + admin) — must precede the /:id wildcard
router.get("/:id/action-summary", protect, validateObjectId("id"), getLeadActionSummary);
router.get("/admin/:id/action-summary", protectAdmin, validateObjectId("id"), getLeadActionSummary);
router.get("/:id", protect, validateObjectId("id"), getLead);

// ── POST ──────────────────────────────────────────────────────────────────────
router.post("/admin/create",      protectAdmin,      checkLimit("leads", countCompanyLeads), adminCreateLead);
router.post("/admin/bulk-create", protectAdmin,      checkLimit("leads", countCompanyLeads), adminCreateLeadsBulk);
router.post("/admin/import-csv",  protectAdmin,      checkLimit("leads", countCompanyLeads), adminImportCSV);
router.patch("/admin/bulk-update-emails", protectAdmin, bulkUpdateEmails);
router.patch("/admin/update-email/:id", protectAdmin, validateObjectId("id"), updateLeadEmail);
router.post("/superadmin/create",      protectSuperAdmin, checkLimit("leads", countCompanyLeads), adminCreateLead);
router.post("/superadmin/bulk-create", protectSuperAdmin, checkLimit("leads", countCompanyLeads), adminCreateLeadsBulk);
router.post("/superadmin/import-csv",  protectSuperAdmin, checkLimit("leads", countCompanyLeads), adminImportCSV);
router.post("/import-csv", protect, checkLimit("leads", countCompanyLeads), userImportCSV);
router.post("/",           protect, checkLimit("leads", countCompanyLeads), createLead);

// ── PATCH ─────────────────────────────────────────────────────────────────────
router.patch("/:id/not-interested", protect, validateObjectId("id"), markCallHandled("not-interested"), markNotInterested);
router.patch("/:id/cold-reassign", protect, validateObjectId("id"), markCallHandled("cold"), markColdReassign);
router.patch("/:id/invalid", protect, validateObjectId("id"), markCallHandled("invalid"), markInvalid);

// ── Phone reveal tracking ────────────────────────────────────────────────────
router.post("/:id/reveal-phone", protect, validateObjectId("id"), logPhoneReveal);
router.post("/admin/:id/reveal-phone", protectAdmin, validateObjectId("id"), logPhoneReveal);

// ── Email reveal tracking ────────────────────────────────────────────────────
router.post("/:id/reveal-email", protect, validateObjectId("id"), logEmailReveal);
router.post("/admin/:id/reveal-email", protectAdmin, validateObjectId("id"), logEmailReveal);

router.patch("/:id/temperature", protectAdmin, validateObjectId("id"), patchLeadTemperature);
// Mobile "Mark done" button on a follow-up (employees: their own leads; admins: their scope)
router.patch("/:id/follow-up/done", protectAny, validateObjectId("id"), markFollowUpDone);
router.patch("/:id", protect, validateObjectId("id"), markCallHandled("status"), patchLead);

// ── PUT ───────────────────────────────────────────────────────────────────────
router.put("/admin/:id", protectAdmin, validateObjectId("id"), adminUpdateLead);
router.put("/superadmin/:id", protectSuperAdmin, validateObjectId("id"), adminUpdateLead);
router.put("/:id", protect, validateObjectId("id"), markCallHandled("status"), updateLead);

// ── Close lead as wrong entry ─────────────────────────────────────────────────
router.patch("/admin/:id/close-wrong-entry", protectAdmin, validateObjectId("id"), closeLeadWrongEntry);
router.patch("/:id/close-wrong-entry",       protect, validateObjectId("id"),      markCallHandled("close"), closeLeadWrongEntry); // employee-level (own leads only)
// Employee closes a lead with phone number + remark → notifies admin
router.post("/:id/close-by-user", protect, validateObjectId("id"), closeLeadByUser);

// ── Additional (secondary) phone number management ────────────────────────────
// Add/replace additional number
router.put("/:id/secondary-phone", protect, validateObjectId("id"), addSecondaryPhone);
router.put("/admin/:id/secondary-phone", protectAdmin, validateObjectId("id"), addSecondaryPhone);
router.put("/superadmin/:id/secondary-phone", protectSuperAdmin, validateObjectId("id"), addSecondaryPhone);

// Remove additional number
router.delete("/:id/secondary-phone", protect, validateObjectId("id"), removeSecondaryPhone);
router.delete("/admin/:id/secondary-phone", protectAdmin, validateObjectId("id"), removeSecondaryPhone);
router.delete("/superadmin/:id/secondary-phone", protectSuperAdmin, validateObjectId("id"), removeSecondaryPhone);

// Swap primary ↔ additional number
router.put("/:id/swap-phones", protect, validateObjectId("id"), swapPhones);
router.put("/admin/:id/swap-phones", protectAdmin, validateObjectId("id"), swapPhones);
router.put("/superadmin/:id/swap-phones", protectSuperAdmin, validateObjectId("id"), swapPhones);

// ── Merge duplicate leads (add incoming number as secondary of target lead) ───
router.post("/admin/:id/merge", protectAdmin, validateObjectId("id"), mergeLead);
router.post("/superadmin/:id/merge", protectSuperAdmin, validateObjectId("id"), mergeLead);
router.post("/:id/merge", protect, validateObjectId("id"), mergeLead);

// ── DELETE ────────────────────────────────────────────────────────────────────
router.delete("/admin/:id", protectAdmin, validateObjectId("id"), adminDeleteLead);
router.delete("/superadmin/:id", protectSuperAdmin, validateObjectId("id"), adminDeleteLead);
router.delete("/:id", protect, validateObjectId("id"), deleteLead);

// ── PATCH /admin/:id/assign-roundrobin ───────────────────────────────────────
// Called by useVoicebot after a Warm result — reassigns lead round-robin
router.patch("/admin/:id/assign-roundrobin", protectAdmin, validateObjectId("id"), async (req, res) => {
  try {
    const Lead = require("../models/Leads");
    const User = require("../models/Users");
    const { id } = req.params;
    const companyId = req.admin?.company?._id || req.admin?.company;

    const lead = await Lead.findOne({ _id: id, company: companyId });
    if (!lead) return res.status(404).json({ message: "Lead Not Found" });

    const users = await User.find({ company: companyId }).select("_id").lean();
    if (!users.length)
      return res.status(400).json({ message: "No users in company" });

    const custSvc = require("../services/customizationService");
    const closedStatuses = custSvc.closedStatusKeys(await custSvc.getCustomization(companyId));
    const counts = await Promise.all(
      users.map((u) =>
        Lead.countDocuments({
          company: companyId,
          user: u._id,
          status: { $nin: closedStatuses },
        }).then((c) => ({ userId: u._id, count: c })),
      ),
    );
    counts.sort((a, b) => a.count - b.count);
    const nextUser = counts[0].userId;

    const updated = await Lead.findByIdAndUpdate(
      id,
      { user: nextUser },
      { new: true },
    ).populate("user", "name email");
    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── POST /admin/notify-hot ────────────────────────────────────────────────────
// Called by useVoicebot after a Hot result — log + optional notification
router.post("/admin/notify-hot", protectAdmin, async (req, res) => {
  try {
    const { leadId, score, summary } = req.body;
    console.log(
      `🔥 HOT LEAD ALERT: leadId=${leadId} | score=${score} | ${summary}`,
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── Client Meeting Remarks ─────────────────────────────────────────────────────
const { addMeetingRemark, getMeetingRemarks, sendMeetingWhatsApp, addWhatsAppScreenshot, getWhatsAppScreenshots, readWhatsAppScreenshot } = require('../controllers/meetingRemarkController');
// Employee routes
router.post('/:id/meeting-remark',   protect, addMeetingRemark);
router.get('/:id/meeting-remarks',   protect, getMeetingRemarks);
router.post('/:id/meeting-whatsapp', protect, sendMeetingWhatsApp);
router.post('/:id/whatsapp-screenshot',  protect, addWhatsAppScreenshot);
router.get('/:id/whatsapp-screenshots',  protect, getWhatsAppScreenshots);
// Admin routes
router.post('/admin/:id/meeting-remark',   protectAdmin, addMeetingRemark);
router.get('/admin/:id/meeting-remarks',   protectAdmin, getMeetingRemarks);
router.post('/admin/:id/meeting-whatsapp', protectAdmin, sendMeetingWhatsApp);
router.post('/admin/:id/whatsapp-screenshot', protectAdmin, addWhatsAppScreenshot);
router.get('/admin/:id/whatsapp-screenshots', protectAdmin, getWhatsAppScreenshots);
router.post('/:id/whatsapp-screenshots/:shotId/read',       protect,      readWhatsAppScreenshot);
router.post('/admin/:id/whatsapp-screenshots/:shotId/read', protectAdmin, readWhatsAppScreenshot);

module.exports = router;
