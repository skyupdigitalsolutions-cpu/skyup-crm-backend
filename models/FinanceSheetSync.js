// models/FinanceSheetSync.js — Finance dashboard → Payment vouchers → Google Sheet.
// One per company: which sheet/tab, which column is which voucher field, the
// conditions a row must meet, and how often to check. Rows that meet the
// conditions become vouchers (one row = one voucher) and stay in sync.
"use strict";
const mongoose = require("mongoose");

const conditionSchema = new mongoose.Schema({
  column: { type: String, required: true, trim: true, maxlength: 120 },
  // eq / ne / contains / not_contains / empty / not_empty / gt / gte / lt / lte / in
  op:     { type: String, required: true, enum: ["eq", "ne", "contains", "not_contains", "empty", "not_empty", "gt", "gte", "lt", "lte", "in"] },
  value:  { type: String, default: "", trim: true, maxlength: 300 },
}, { _id: false });

const financeSheetSyncSchema = new mongoose.Schema({
  company: { type: mongoose.Schema.Types.ObjectId, ref: "Company", required: true, unique: true },

  sheetUrl:      { type: String, default: "", trim: true, maxlength: 500 },
  spreadsheetId: { type: String, default: "", trim: true, maxlength: 120 },
  sheetTitle:    { type: String, default: "", trim: true, maxlength: 200 },
  tab:           { type: String, default: "", trim: true, maxlength: 120 },
  headerRow:     { type: Number, default: 1, min: 1, max: 50 },

  // Column (header text) for each voucher field. details may join several columns.
  mapping: {
    key:         { type: String, default: "" },   // a unique id column (recommended); empty → row number
    date:        { type: String, default: "" },
    head:        { type: String, default: "" },
    details:     { type: [String], default: [] },
    amount:      { type: String, default: "" },
    tdsPercent:  { type: String, default: "" },
    paymentMode: { type: String, default: "" },
    paymentRef:  { type: String, default: "" },
    paidTo:      { type: String, default: "" },
  },
  // Used when a column isn't mapped or the cell is empty
  defaults: {
    head:        { type: String, default: "", trim: true, maxlength: 120 },
    paymentMode: { type: String, enum: ["cash", "cheque", "online"], default: "cash" },
    tdsPercent:  { type: Number, default: 0, min: 0, max: 100 },
  },
  dateOrder: { type: String, enum: ["DMY", "MDY", "YMD"], default: "DMY" },

  conditions: { type: [conditionSchema], default: [] },
  matchAll:   { type: Boolean, default: true },          // AND (true) / OR (false)

  enabled:     { type: Boolean, default: false },
  intervalMin: { type: Number, default: 2, min: 1, max: 60 },
  hookSecret:  { type: String, default: "" },            // instant sync from the sheet (Apps Script)

  lastSyncAt:  { type: Date, default: null },
  lastResult:  { type: mongoose.Schema.Types.Mixed, default: null },   // { created, updated, unchanged, skipped, missing, held, errors: [{ row, message }] }
  lastError:   { type: String, default: "" },
  updatedByName: { type: String, default: "" },
}, { timestamps: true });

module.exports = mongoose.model("FinanceSheetSync", financeSheetSyncSchema);
