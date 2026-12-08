// models/PmClient.js — clients (and their projects) copied from the project
// management app, so finance can pick them when creating an invoice. Refreshed
// by the PM sync (button + nightly); never edited here.
const mongoose = require("mongoose");

const pmProjectSchema = new mongoose.Schema({
  pmId:      { type: String, required: true },
  title:     { type: String, default: "" },
  status:    { type: String, default: "" },
  type:      { type: String, default: "" },
  startDate: { type: Date, default: null },
  endDate:   { type: Date, default: null },
}, { _id: false });

const pmClientSchema = new mongoose.Schema({
  company:     { type: mongoose.Schema.Types.ObjectId, ref: "Company", required: true, index: true },
  pmId:        { type: String, required: true },
  name:        { type: String, default: "" },
  companyName: { type: String, default: "" },
  email:       { type: String, default: "" },
  phone:       { type: String, default: "" },
  address:     { type: String, default: "" },
  gstNumber:   { type: String, default: "" },
  isActive:    { type: Boolean, default: true },
  crmRef:      { type: String, default: null },
  projects:    { type: [pmProjectSchema], default: [] },
  syncedAt:    { type: Date, default: null },
}, { timestamps: true });
pmClientSchema.index({ company: 1, pmId: 1 }, { unique: true });

module.exports = mongoose.models.PmClient || mongoose.model("PmClient", pmClientSchema);
