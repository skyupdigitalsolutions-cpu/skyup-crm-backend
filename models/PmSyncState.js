// models/PmSyncState.js — one row per company: when the project management
// link was first used (only clients converted after that are pushed to PM) and
// how the last sync went.
const mongoose = require("mongoose");
const pmSyncStateSchema = new mongoose.Schema({
  company:     { type: mongoose.Schema.Types.ObjectId, ref: "Company", required: true, unique: true },
  linkedSince: { type: Date, default: null },
  lastSyncAt:  { type: Date, default: null },
  lastOk:      { type: Boolean, default: null },
  lastSummary: { type: String, default: "" },
  lastError:   { type: String, default: "" },
  lastBy:      { type: String, default: "" },
}, { timestamps: true });
module.exports = mongoose.models.PmSyncState || mongoose.model("PmSyncState", pmSyncStateSchema);
