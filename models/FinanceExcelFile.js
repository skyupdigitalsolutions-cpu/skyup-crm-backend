// models/FinanceExcelFile.js — the latest copy of the company's Excel file for
// Payment vouchers (sent by the macro in the Excel file, or uploaded in the dashboard).
// One per company; each new copy replaces the old one. Cells are kept as text.
"use strict";
const mongoose = require("mongoose");

const financeExcelFileSchema = new mongoose.Schema({
  company:        { type: mongoose.Schema.Types.ObjectId, ref: "Company", required: true, unique: true },
  fileName:       { type: String, default: "", trim: true, maxlength: 260 },
  fileModifiedAt: { type: Date, default: null },     // when the file was last saved on the PC
  receivedAt:     { type: Date, default: null },
  via:            { type: String, enum: ["pc", "upload"], default: "upload" },
  byName:         { type: String, default: "" },
  size:           { type: Number, default: 0 },
  tabs:           { type: mongoose.Schema.Types.Mixed, default: [] },   // [{ name, values: string[][] }]
}, { timestamps: true });

module.exports = mongoose.model("FinanceExcelFile", financeExcelFileSchema);
