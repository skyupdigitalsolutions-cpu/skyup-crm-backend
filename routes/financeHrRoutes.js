// routes/financeHrRoutes.js — Finance dashboard: Employees, Salary slips, Tools & Services, Notes, Recurring billing.
// Mounted under the same bases as the invoice routes, so it inherits protectFinance / developer auth from server.js.
const express = require("express");
const router = express.Router({ mergeParams: true });
const { protectFinanceOrDeveloper } = require("../middlewares/financeAuthMiddleware");
const c = require("../controllers/financeHrController");
const pv = require("../controllers/financeVoucherController");
const cv = require("../controllers/financeCredentialController");

router.use(protectFinanceOrDeveloper);

// Project management link (Skyup only — see services/pmIntegrationService.js)
const pmc = require("../controllers/financePmController");
router.get ("/pm/status", pmc.status);
router.post("/pm/sync", pmc.sync);
router.get ("/pm/attendance", pmc.attendance);
router.get ("/pm/clients", pmc.clients);
router.post("/pm/push/:invoiceId", pmc.push);   // "Send to project management" (finance clicks it)

// Payment vouchers (printed like the paper voucher book)
// Excel file → vouchers (before "/vouchers/:id" so "sheet" isn't read as an id)
const ps = require("../controllers/financeVoucherSheetController");
const excelBody = express.raw({ type: () => true, limit: "25mb" });
router.get ("/vouchers/sheet",          ps.getConfig);
router.put ("/vouchers/sheet",          ps.saveConfig);
router.post("/vouchers/sheet/upload",   excelBody, ps.upload);
router.post("/vouchers/sheet/preview",  ps.preview);
router.post("/vouchers/sheet/sync",     ps.syncNow);
router.get ("/vouchers/sheet/pc-program", ps.pcProgram);
router.post("/vouchers/sheet/reset-key",  ps.resetKey);
router.post("/vouchers/:id/sheet-review", ps.reviewVoucher);
// Reports: expenses, revenue, investment, month / year comparisons
const fr = require("../controllers/financeReportController");
router.get ("/vouchers/reports",        fr.report);
router.get ("/vouchers/reports/heads",  fr.heads);
router.put ("/vouchers/reports/heads",  fr.setHead);
router.get ("/vouchers",            pv.listVouchers);
router.post("/vouchers",            pv.createVoucher);
router.get ("/vouchers/:id",        pv.getVoucher);
router.put ("/vouchers/:id",        pv.updateVoucher);
router.post("/vouchers/:id/cancel", pv.cancelVoucher);

// Credentials vault (secrets encrypted; reveal is logged; developers can't reveal)
router.get   ("/credentials",            cv.listCredentials);
router.post  ("/credentials",            cv.createCredential);
router.put   ("/credentials/:id",        cv.updateCredential);
router.delete("/credentials/:id",        cv.deleteCredential);
router.post  ("/credentials/:id/reveal", cv.revealCredential);
router.get   ("/credentials/:id/log",    cv.credentialLog);

// Recurring billing — client charges that repeat (reminded, invoiced on click)
const rc = require("../controllers/financeRecurringController");
router.get   ("/recurring",             rc.list);
router.post  ("/recurring",             rc.create);
router.get   ("/recurring/:id",         rc.get);
router.put   ("/recurring/:id",         rc.update);
router.delete("/recurring/:id",         rc.remove);
router.post  ("/recurring/:id/status",  rc.setStatus);
router.post  ("/recurring/:id/invoice", rc.createInvoice);
router.post  ("/recurring/:id/skip",    rc.skip);

// Employees
router.get   ("/employees",     c.listEmployees);
router.post  ("/employees",     c.createEmployee);
router.get   ("/employees/:id", c.getEmployee);
router.put   ("/employees/:id", c.updateEmployee);
router.delete("/employees/:id", c.deleteEmployee);

// Salary slips
router.get ("/salary",            c.listSalary);
router.post("/salary",            c.createSalary);
router.get ("/salary/:id",        c.getSalary);
router.put ("/salary/:id",        c.updateSalary);
router.post("/salary/:id/emailed",c.markSalaryEmailed);

// Tools & Services
router.get   ("/tools",     c.listTools);
router.post  ("/tools",     c.createTool);
router.put   ("/tools/:id", c.updateTool);
router.delete("/tools/:id", c.deleteTool);

// Notes
router.get   ("/notes",     c.listNotes);
router.post  ("/notes",     c.createNote);
router.put   ("/notes/:id", c.updateNote);
router.delete("/notes/:id", c.deleteNote);

module.exports = router;
