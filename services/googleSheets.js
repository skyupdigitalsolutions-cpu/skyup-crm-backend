// services/googleSheets.js — reads Google Sheets with a service account.
// The sheet stays private: share it (Viewer is enough) with the service
// account's email, like sharing with a colleague. No extra npm packages —
// the token is a signed JWT (Node crypto) exchanged at Google's token URL.
//
// .env (one of):
//   GOOGLE_SHEETS_CREDENTIALS = the service-account JSON key (raw JSON or base64 of it)
//   GOOGLE_SHEETS_CLIENT_EMAIL + GOOGLE_SHEETS_PRIVATE_KEY  (key with \n escapes is fine)
"use strict";
const crypto = require("crypto");

const SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
let cred = null, token = null, tokenExp = 0;

function credentials() {
  if (cred) return cred;
  let email = process.env.GOOGLE_SHEETS_CLIENT_EMAIL || "";
  let key = process.env.GOOGLE_SHEETS_PRIVATE_KEY || "";
  const raw = process.env.GOOGLE_SHEETS_CREDENTIALS || "";
  if (raw) {
    try {
      const txt = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
      const j = JSON.parse(txt);
      email = j.client_email || email; key = j.private_key || key;
    } catch (e) { console.error("[sheets] GOOGLE_SHEETS_CREDENTIALS is not valid JSON / base64 JSON"); }
  }
  key = key.replace(/\\n/g, "\n");
  if (!email || !key.includes("PRIVATE KEY")) return null;
  cred = { email, key };
  return cred;
}

/** The email to share sheets with ("" when not set up on the server). */
function serviceEmail() { const c = credentials(); return c ? c.email : ""; }

const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

async function accessToken() {
  const c = credentials();
  if (!c) { const e = new Error("Google Sheets isn't set up on the server yet (service account key missing)."); e.code = "NO_CREDENTIALS"; throw e; }
  if (token && Date.now() < tokenExp - 60000) return token;
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64u(JSON.stringify({ iss: c.email, scope: SCOPE, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const sig = b64u(crypto.createSign("RSA-SHA256").update(`${head}.${claim}`).sign(c.key));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claim}.${sig}` }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) { const e = new Error(`Google sign-in failed: ${j.error_description || j.error || r.status}`); e.code = "AUTH"; throw e; }
  token = j.access_token; tokenExp = Date.now() + (j.expires_in || 3600) * 1000;
  return token;
}

/** Spreadsheet id from a link (or the id itself). */
function sheetIdFrom(input) {
  const s = String(input || "").trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/);
  if (m) return m[1];
  return /^[a-zA-Z0-9-_]{20,}$/.test(s) ? s : "";
}

async function call(url) {
  const t = await accessToken();
  const r = await fetch(url, { headers: { authorization: `Bearer ${t}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j.error?.message || `HTTP ${r.status}`;
    const e = new Error(
      r.status === 403 || r.status === 404
        ? `Can't open the sheet. Share it with ${serviceEmail()} (Viewer) and check the link.`
        : `Google Sheets error: ${msg}`);
    e.code = r.status === 403 || r.status === 404 ? "NO_ACCESS" : "GOOGLE";
    throw e;
  }
  return j;
}

/** { title, tabs: [name] } */
async function sheetInfo(spreadsheetId) {
  const j = await call(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=properties.title,sheets.properties(title,index)`);
  return { title: j.properties?.title || "", tabs: (j.sheets || []).sort((a, b) => a.properties.index - b.properties.index).map((s) => s.properties.title) };
}

/** All cells of a tab as displayed in the sheet: string[][] */
async function readTab(spreadsheetId, tab) {
  const range = `'${String(tab).replace(/'/g, "''")}'`;
  const j = await call(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`);
  return (j.values || []).map((r) => r.map((c) => (c == null ? "" : String(c))));
}

module.exports = { serviceEmail, sheetIdFrom, sheetInfo, readTab };
