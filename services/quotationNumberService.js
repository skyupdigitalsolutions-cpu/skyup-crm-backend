// services/quotationNumberService.js — atomic, per-company, per-year quotation numbers.
// Uses the existing Counter collection. Numbers reset each year and never repeat (gaps allowed — a deleted
// quotation's number is never reissued). Format: PREFIX/YEAR/0001 (prefix defaults to "SDS").
const Counter = require("../models/Counter");

async function nextQuotationNumber(companyId, { prefix = "SDS", year } = {}) {
  // Year in India time, so 1 Jan 00:00–05:30 IST doesn't get last year's number.
  const y = year || Number(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric" }).format(new Date()));
  const key = `quotation:${String(companyId)}:${y}`;
  // Atomic increment — concurrent requests never collide or skip.
  const doc = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  const seq = doc.seq;
  const padded = String(seq).padStart(4, "0");
  return { number: `${prefix}/${y}/${padded}`, seq, year: y };
}

// A number typed by the user for an uploaded quotation (the one printed on the
// PDF). Moves the year's counter past it, so the automatic sequence never hands
// out the same number later. ($max: never moves the counter backwards.)
async function reserveQuotationNumber(companyId, { year, seq }) {
  await Counter.updateOne({ _id: `quotation:${String(companyId)}:${year}` }, { $max: { seq } }, { upsert: true });
}

// Parse "SDS/2026/9" / "sds/2026/0009" → { number: "SDS/2026/0009", year, seq }
// or { error } when it doesn't follow the company's standard format.
function parseQuotationNumber(raw, prefix) {
  const txt = String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  const m = /^([A-Z0-9-]{1,12})\/(\d{4})\/(\d{1,6})$/.exec(txt);
  if (!m) return { error: `Use the standard format ${prefix}/YEAR/NUMBER, e.g. ${prefix}/${new Date().getFullYear()}/0009.` };
  if (m[1] !== prefix) return { error: `Quotation numbers start with ${prefix}/ — "${txt}" doesn't.` };
  const year = Number(m[2]); const seq = Number(m[3]);
  const thisYear = Number(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric" }).format(new Date()));
  if (year < 2000 || year > thisYear + 1) return { error: `${year} isn't a valid year for a quotation number.` };
  if (seq < 1) return { error: "The number after the year must be 1 or more." };
  return { number: `${prefix}/${year}/${String(seq).padStart(4, "0")}`, year, seq };
}

module.exports = { nextQuotationNumber, reserveQuotationNumber, parseQuotationNumber };
