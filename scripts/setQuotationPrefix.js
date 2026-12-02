// scripts/setQuotationPrefix.js
// ─────────────────────────────────────────────────────────────────────────────
// One-time switch of the quotation number prefix (e.g. SKY → SDS).
//
// The new default prefix is "SDS", but companies whose quotation settings were
// already saved have "SKY" stored, so they keep getting SKY/… numbers until
// the prefix is changed (Template settings → Number prefix, or this script).
//
// Only FUTURE quotations change. Existing numbers are never rewritten (they are
// already printed / sent). The yearly sequence continues: after SKY/2026/0015
// the next quotation is SDS/2026/0016.
//
// Usage:
//   node scripts/setQuotationPrefix.js                 # dry run: SKY → SDS, all companies
//   node scripts/setQuotationPrefix.js --apply         # do it
//   node scripts/setQuotationPrefix.js --company <id> --apply
//   node scripts/setQuotationPrefix.js --from SKY --to SDS --apply
// ─────────────────────────────────────────────────────────────────────────────
"use strict";
require("dotenv").config();
const mongoose = require("mongoose");
const QuotationSettings = require("../models/QuotationSettings");

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : dflt;
}

(async () => {
  const apply = process.argv.includes("--apply");
  const from = String(arg("from", "SKY")).toUpperCase();
  const to = String(arg("to", "SDS")).toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 12);
  const company = arg("company", null);
  if (!to) { console.error("Invalid --to prefix."); process.exit(1); }

  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const filter = { numberPrefix: from };
  if (company) filter.company = new mongoose.Types.ObjectId(company);

  const n = await QuotationSettings.countDocuments(filter);
  console.log(`${n} company setting(s) use prefix ${from}${company ? ` (company ${company})` : ""}.`);
  if (!apply) {
    console.log(`Dry run — add --apply to change them to ${to}.`);
  } else if (n) {
    const r = await QuotationSettings.updateMany(filter, { $set: { numberPrefix: to, updatedByName: "Prefix script" } });
    console.log(`Updated ${r.modifiedCount}. New quotations will be numbered ${to}/YEAR/NNNN.`);
  }
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
