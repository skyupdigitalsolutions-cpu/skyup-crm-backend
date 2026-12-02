// utils/leadAutoClassify.js
// ─────────────────────────────────────────────────────────────────────────────
// AUTOMATIC lead status + Hot / Warm / Cold — derived from the call remarks
// (outcomes) agents log. Agents no longer set either field by hand (mobile app
// and web); the server is the single source of truth.
//
// STATUS  (outcome.autoStatus from Customize CRM → Call Outcomes)
//   • moves the lead FORWARD only (New → In Progress → Interested → Converted)
//   • never touches leads in verification
//   • a "lost" lead can be re-opened only by a stronger outcome
//     (Interested / Converted), e.g. a returned Not-Interested lead that is
//     later reached and turns interested
//   • Not Interested / Invalid keep their own verification workflows
//     (/not-interested, /invalid) — this module only sets their temperature.
//
// TEMPERATURE
//   Hot  ← Interested, Client Meeting, Proposal Sent, Converted
//          (any outcome whose autoStatus is an interested/won status)
//   Warm ← any other ANSWERED outcome (Answered, Call Back Later …).
//          A Hot lead stays Hot on a neutral call — it only cools on a
//          negative outcome.
//   Cold ← Not Interested, Invalid, or 3+ unanswered calls in a row
//          (Not Answered / Busy / Switch Off …) with no answered call between.
//   Otherwise (1–2 unanswered calls) the temperature is left as it is.
// ─────────────────────────────────────────────────────────────────────────────
"use strict";

const R = require("./customizationResolver");

const UNANSWERED_STREAK_FOR_COLD = 3;

function tempKey(cust, name) {
  const t = R.findTemperature(cust, name);
  return t ? t.key : name;
}

function isNotAnsweredOutcome(o) {
  return !!o && (o.group === "notAnswered" || o.countsAsConnected === false) && o.behavior !== "invalid";
}

/** Outcome object → "hot" | "warm" | "cold" | "unanswered" | null */
function outcomeClass(cust, o) {
  if (!o) return null;
  if (o.behavior === "notInterested" || o.behavior === "invalid") return "cold";
  if (o.behavior === "interested" || o.behavior === "clientMeeting") return "hot";
  const cat = o.autoStatus ? R.statusCategory(cust, o.autoStatus) : null;
  if (cat === "interested" || cat === "won") return "hot";
  if (isNotAnsweredOutcome(o)) return "unanswered";
  return "warm";
}

/**
 * Temperature the lead should have after logging `outcome`.
 * @param cust        company customization
 * @param outcome     outcome key / label just logged
 * @param lead        the lead BEFORE this update (needs temperature, callHistory)
 * @returns temperature key, or null for "leave unchanged"
 */
function autoTemperature(cust, outcome, lead) {
  const o = R.findOutcome(cust, outcome);
  const cls = outcomeClass(cust, o);
  if (!cls) return null;
  const HOT = tempKey(cust, "Hot");
  const WARM = tempKey(cust, "Warm");
  const COLD = tempKey(cust, "Cold");
  const current = lead && lead.temperature ? String(lead.temperature) : "";

  if (cls === "hot") return HOT;
  if (cls === "cold") return COLD;
  if (cls === "warm") return current === HOT ? null : WARM;

  // Unanswered: count the streak of unanswered outcomes at the end of history.
  let streak = 1; // this call
  const hist = Array.isArray(lead && lead.callHistory) ? lead.callHistory : [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const h = hist[i];
    if (!h || !h.outcome) continue;
    const ho = R.findOutcome(cust, h.outcome);
    if (!ho) continue;                       // auto-dialer rows ("Outgoing Call") — skip
    if (isNotAnsweredOutcome(ho)) { streak++; continue; }
    break;                                   // an answered / other outcome ends the streak
  }
  return streak >= UNANSWERED_STREAK_FOR_COLD ? COLD : null;
}

/**
 * Status the lead should move to after logging `outcome`, or null to keep it.
 */
function autoStatus(cust, outcome, currentStatus) {
  const o = R.findOutcome(cust, outcome);
  if (!o || !o.autoStatus) return null;
  const target = R.findStatus(cust, o.autoStatus);
  if (!target) return null;
  const current = R.findStatus(cust, currentStatus);
  if (!current) return target.key;
  if (current.key === target.key) return null;
  if (current.category === "verification") return null;
  if (current.category === "lost") {
    return (target.category === "interested" || target.category === "won") ? target.key : null;
  }
  if (current.category === "won") return null;
  return (target.order || 0) > (current.order || 0) ? target.key : null;
}

module.exports = { autoTemperature, autoStatus, outcomeClass, UNANSWERED_STREAK_FOR_COLD };
