// models/FinanceLedgerEntry.js — every transaction row of the company's
// Google Sheet (credits and debits), kept in step with the sheet by the
// voucher sync. Used for the finance reports: expenses (debits), revenue and
// investment (credits, split by account head), month / year comparisons.
// Payment vouchers are made only from some rows (debit + the sheet's
// conditions); this keeps them all.
"use strict";
const mongoose = require("mongoose");

const financeLedgerEntrySchema = new mongoose.Schema({
  company:  { type: mongoose.Schema.Types.ObjectId, ref: "Company", required: true },
  sheetKey: { type: String, required: true },          // same row id the vouchers use
  sheetRow: { type: Number, default: null },
  date:     { type: Date, required: true },             // IST midnight
  description: { type: String, default: "", maxlength: 500 },
  mode:     { type: String, default: "", maxlength: 60 },
  head:     { type: String, default: "", maxlength: 120 },
  bank:     { type: String, default: "", maxlength: 120 },
  credit:   { type: Number, default: 0 },
  debit:    { type: Number, default: 0 },
  balance:  { type: Number, default: null },           // the sheet's closing balance on that row
  txnId:    { type: String, default: "", maxlength: 120 },
  opening:  { type: Boolean, default: false },         // "OPENING BALANCE" row
  syncedAt: { type: Date, default: Date.now },
}, { timestamps: false });

financeLedgerEntrySchema.index({ company: 1, sheetKey: 1 }, { unique: true });
financeLedgerEntrySchema.index({ company: 1, date: 1 });

module.exports = mongoose.model("FinanceLedgerEntry", financeLedgerEntrySchema);
