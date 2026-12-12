// utils/xlsxRead.js — reads an Excel .xlsx / .xlsm file into plain text cells.
// No npm packages: an .xlsx is a zip of XML files, read here with Node's zlib.
//
//   readXlsx(buffer) → { tabs: [{ name, values: string[][] }] }
//
// • Dates come out as YYYY-MM-DD (unambiguous for the voucher sync).
// • Formulas give their last calculated value (what Excel shows).
// • Numbers come out without thousands separators (561953.54).
"use strict";
const zlib = require("zlib");

const MAX_CELLS = 2_000_000;

// ── zip ─────────────────────────────────────────────────────────────────────
function unzip(buf) {
  // End of central directory: last 22..65557 bytes
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad("This isn't an Excel .xlsx file (or it's damaged).");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw bad("The Excel file is damaged.");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    files.set(name.replace(/^\/+/, ""), () => {
      const lnl = buf.readUInt16LE(local + 26), lel = buf.readUInt16LE(local + 28);
      const start = local + 30 + lnl + lel;
      const data = buf.subarray(start, start + csize);
      if (method === 0) return data.toString("utf8");
      if (method === 8) return zlib.inflateRawSync(data).toString("utf8");
      throw bad("The Excel file uses an unsupported compression.");
    });
  }
  return files;
}
function bad(message) { const e = new Error(message); e.code = "BAD_XLSX"; return e; }

// ── xml helpers (Excel's XML is simple and regular) ─────────────────────────
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function unesc(s) {
  return String(s)
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
      if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENT[e.toLowerCase()];
    })
    .replace(/_x([0-9A-F]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`)); return m ? unesc(m[1]) : null; };
// text of every <t> inside (shared strings / inline strings, rich text runs too)
const texts = (xml) => { let out = ""; const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g; let m; while ((m = re.exec(xml))) out += m[1] ? unesc(m[1]) : ""; return out; };

// ── dates ───────────────────────────────────────────────────────────────────
const DATE_IDS = new Set([14, 15, 16, 17, 22, 27, 30, 36, 45, 46, 47, 50, 57]);
function isDateFormat(code) {
  const c = String(code).replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");   // drop quoted text, [colours], escapes
  return /[dy]/i.test(c) || (/m/i.test(c) && !/h|s/i.test(c) && /[\/\-.]/.test(c));
}
function serialToYmd(serial, date1904) {
  const days = Math.floor(Number(serial));
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const d = new Date(base + days * 86400000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function numText(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return String(Math.round(n * 1e6) / 1e6);   // 561953.5400000001 → 561953.54
}
function colIndex(ref) {
  const m = String(ref || "").match(/^([A-Z]+)/i);
  if (!m) return -1;
  let n = 0; for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Excel file bytes → { tabs: [{ name, values }] } */
function readXlsx(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 100) throw bad("The file is empty.");
  if (buf.readUInt32LE(0) === 0xe011cfd0) throw bad("This is an old Excel .xls file. In Excel use File → Save As → Excel Workbook (.xlsx).");
  if (buf.readUInt32LE(0) !== 0x04034b50) throw bad("This isn't an Excel .xlsx file.");
  const zip = unzip(buf);
  const get = (name) => (zip.has(name) ? zip.get(name)() : null);

  const wb = get("xl/workbook.xml");
  if (!wb) throw bad("This isn't an Excel workbook.");
  const date1904 = /date1904="(1|true)"/.test(wb);

  // sheet name → file, via the workbook relationships
  const rels = new Map();
  for (const m of (get("xl/_rels/workbook.xml.rels") || "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], "Id"); let target = attr(m[0], "Target") || "";
    target = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
    rels.set(id, target.replace(/\/[^/]+\/\.\.\//g, "/"));
  }
  const sheets = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], "name");
    const rid = attr(m[0], "r:id") || (m[0].match(/\s\w+:id="([^"]*)"/) || [])[1];
    const state = attr(m[0], "state");
    if (state === "hidden" || state === "veryHidden") continue;
    if (rels.has(rid)) sheets.push({ name, file: rels.get(rid) });
  }

  // shared strings
  const shared = [];
  const ss = get("xl/sharedStrings.xml");
  if (ss) for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) shared.push(m[1] ? texts(m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, "")) : "");

  // which cell styles are dates
  const dateStyle = [];
  const st = get("xl/styles.xml");
  if (st) {
    const custom = new Map();
    for (const m of st.matchAll(/<numFmt\b[^>]*>/g)) custom.set(Number(attr(m[0], "numFmtId")), attr(m[0], "formatCode") || "");
    const xfs = (st.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/) || [])[1] || "";
    for (const m of xfs.matchAll(/<xf\b[^>]*>/g)) {
      const id = Number(attr(m[0], "numFmtId") || 0);
      dateStyle.push(DATE_IDS.has(id) || (custom.has(id) && isDateFormat(custom.get(id))));
    }
  }

  let cells = 0;
  const tabs = [];
  for (const s of sheets) {
    const xml = get(s.file);
    if (!xml) continue;
    const values = [];
    const data = (xml.match(/<sheetData\b[^>]*>([\s\S]*)<\/sheetData>/) || [])[1] || "";
    let rowAuto = 0;
    for (const rm of data.matchAll(/<row\b([^>]*)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const r = Number(attr(`<x${rm[1]}>`, "r")) || rowAuto + 1;
      rowAuto = r;
      if (!rm[2]) continue;
      const line = [];
      let colAuto = -1;
      for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const tag = `<c${cm[1]}>`;
        const ci = colIndex(attr(tag, "r"));
        const c = ci >= 0 ? ci : colAuto + 1;
        colAuto = c;
        const inner = cm[2] || "";
        const t = attr(tag, "t") || "n";
        const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        let out = "";
        if (t === "s") out = shared[Number(v)] ?? "";
        else if (t === "inlineStr") out = texts(inner);
        else if (t === "str" || t === "e") out = v != null ? unesc(v) : "";
        else if (t === "b") out = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
        else if (t === "d") out = v ? unesc(v).slice(0, 10) : "";
        else if (v != null && v !== "") {
          const style = Number(attr(tag, "s") || 0);
          out = dateStyle[style] ? serialToYmd(v, date1904) : numText(v);
        }
        if (out !== "") {
          while (line.length < c) line.push("");
          line[c] = out;
          if (++cells > MAX_CELLS) throw bad("The Excel file is too big to read (over 2 million cells).");
        }
      }
      while (values.length < r - 1) values.push([]);
      values[r - 1] = line.map((x) => (x == null ? "" : x));
    }
    tabs.push({ name: s.name, values });
  }
  if (!tabs.length) throw bad("No sheets found in the Excel file.");
  return { tabs };
}

module.exports = { readXlsx };
