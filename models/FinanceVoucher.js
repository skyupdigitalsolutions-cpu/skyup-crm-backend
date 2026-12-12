// models/FinanceVoucher.js — Finance dashboard → Payment vouchers.
// The printed voucher (same layout as the paper voucher book) is produced from
// this record; the "Particulars" block (received by / prepared by / authorised)
// is left blank on print for names and signatures by hand.
const mongoose = require("mongoose");

const lineSchema = new mongoose.Schema({
  date:    { type: Date, default: null },
  details: { type: String, required: true, trim: true, maxlength: 300 },
  amount:  { type: Number, required: true, min: 0 },
}, { _id: true });

const financeVoucherSchema = new mongoose.Schema(
  {
    company:  { type: mongoose.Schema.Types.ObjectId, ref: "Company", required: true, index: true },
    voucherNo: { type: String, required: true },          // PV/2026-27/0001
    seq:       { type: Number, required: true },
    fy:        { type: String, required: true },          // "2026-27" (April–March)
    voucherDate:      { type: Date, required: true },
    debitAccountHead: { type: String, required: true, trim: true, maxlength: 120 },
    paidTo:           { type: String, default: "", trim: true, maxlength: 120 },   // for the register only — not printed
    lines:            { type: [lineSchema], default: [] },
    total:        { type: Number, default: 0 },
    tdsPercent:   { type: Number, default: 0, min: 0, max: 100 },
    tdsAmount:    { type: Number, default: 0 },
    payableTotal: { type: Number, default: 0 },
    amountInWords: { type: String, default: "" },
    paymentMode:  { type: String, enum: ["cash", "cheque", "online"], default: "cash" },
    paymentRef:   { type: String, default: "", trim: true, maxlength: 120 },          // cheque no. / UTR / UPI ref
    paymentModeText: { type: String, default: "", trim: true, maxlength: 40 },
    narration:    { type: String, default: "", trim: true, maxlength: 200 },          // printed under the details; empty → "(Being paid <head> by <mode>)"        // as written in Excel (UPI, NEFT…), for "(Being paid … by UPI)"
    status:       { type: String, enum: ["active", "cancelled"], default: "active" },
    cancelReason: { type: String, default: "", trim: true, maxlength: 300 },
    createdBy:     { type: mongoose.Schema.Types.ObjectId, default: null },
    createdByName: { type: String, default: "" },
    updatedByName: { type: String, default: "" },

    // ── From the Excel file (Payment vouchers ← Excel) ─────────────
    source:     { type: String, enum: ["manual", "sheet"], default: "manual" },
    sheetKey:   { type: String, default: null },         // row id (key column value, or "row:12")
    sheetRow:   { type: Number, default: null },         // row number in the sheet, for people
    sheetHash:  { type: String, default: "" },           // what the row looked like at the last sync
    sheetSyncedAt: { type: Date, default: null },
    // Edited in the dashboard → the dashboard wins; later sheet changes wait here
    sheetEditedInCrm:      { type: Boolean, default: false },
    sheetChangedAfterEdit: { type: Boolean, default: false },
    sheetPending:          { type: mongoose.Schema.Types.Mixed, default: null },
    // Row deleted / no longer meets the conditions → someone decides (cancel or keep)
    sheetMissing:       { type: Boolean, default: false },
    sheetMissingReason: { type: String, default: "" },
    sheetMissingSince:  { type: Date, default: null },
    sheetKeep:          { type: Boolean, default: false },   // "Keep" chosen: don't ask again
  },
  { timestamps: true }
);
financeVoucherSchema.index({ company: 1, voucherNo: 1 }, { unique: true });
financeVoucherSchema.index({ company: 1, voucherDate: -1 });
financeVoucherSchema.index(
  { company: 1, sheetKey: 1 },
  { unique: true, name: "company_sheetKey_unique", partialFilterExpression: { sheetKey: { $type: "string" } } }
);

module.exports = mongoose.model("FinanceVoucher", financeVoucherSchema);
