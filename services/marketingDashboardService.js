// services/marketingDashboardService.js
// ─────────────────────────────────────────────────────────────────────────────
// Aggregates CRM leads data for the Performance Marketing Dashboard.
// Uses real Leads + Users collections. No mock data.
// Beautify-safe: no ?. or ?? operators.
// ─────────────────────────────────────────────────────────────────────────────

const mongoose = require("mongoose");
const Lead = require("../models/Leads");
const User = require("../models/Users");
const { mergeLeadScope } = require("../utils/adminLeadScope");

function safeNum(v) { return v && !isNaN(Number(v)) ? Math.round(Number(v) * 100) / 100 : 0; }

// Build Mongo filter from query params
function buildFilter(company, query) {
  const filter = { company: company, mergedInto: null,
    // Only paid ad leads. $or catches leads by source value OR by having a
    // metaConfigId/formId (older leads where source may have been set differently).
    "$or": [
      { source: { "$in": ["Meta Ads", "Meta", "Google Ads", "meta", "google", "Facebook Ads", "Instagram Ads"] } },
      { metaConfigId: { "$ne": null, "$exists": true } },
      { formId:       { "$ne": "",   "$exists": true } },
    ],
  };

  // Date range
  if (query.from || query.to) {
    filter.date = {};
    if (query.from) filter.date["$gte"] = new Date(query.from);
    if (query.to) {
      const to = new Date(query.to);
      to.setHours(23, 59, 59, 999);
      filter.date["$lte"] = to;
    }
  }

  // Campaign / source / status
  if (query.campaign) filter.campaign = query.campaign;
  if (query.source)   filter.source   = query.source;
  if (query.status)   filter.status   = query.status;
  if (query.language) filter.language = query.language;

  // Employee filter
  if (query.userId) filter["user._id"] = query.userId;

  return filter;
}

// ── Main dashboard aggregation ────────────────────────────────────────────────
async function getMarketingDashboard({ company, query, leadScope = {} }) {
  // Status buckets from the company's customization (renamed/custom statuses).
  const _svc  = require("./customizationService");
  const _cust = await _svc.getCustomization(company);
  const WON   = _svc.statusKeysByCategory(_cust, "won");
  const LOST  = _svc.statusKeysByCategory(_cust, "lost");
  const OPEN  = _svc.statusKeysByCategory(_cust, "open");
  const NEW   = _svc.statusKeysByCategory(_cust, "new");
  const VERIF = _svc.statusKeysByCategory(_cust, "verification");
  const sumOf = (counts, keys) => keys.reduce((a, k) => a + (counts[k] || 0), 0);
  const labelOf = (cat, fallback) => (_cust.statuses.find((x) => x.category === cat && x.active) || { label: fallback }).label;
  if (query && query.status) query = { ...query, status: (_svc.findStatus(_cust, query.status) || { key: query.status }).key };
  const filter = buildFilter(company, query);
  // Per-admin isolation (no-op for super_admin / marketing_user / employees).
  const scopedFilter = mergeLeadScope(filter, leadScope);

  // ── 1. Status counts ───────────────────────────────────────────────────────
  const statusAgg = await Lead.aggregate([
    { "$match": scopedFilter },
    { "$group": {
      "_id": "$status",
      "count": { "$sum": 1 },
    }},
  ]);
  const counts = {};
  for (let i = 0; i < statusAgg.length; i++) {
    counts[statusAgg[i]["_id"] || "Unknown"] = statusAgg[i].count;
  }
  const total      = Object.values(counts).reduce(function (s, v) { return s + v; }, 0);
  const converted  = sumOf(counts, WON);
  const inProgress = sumOf(counts, OPEN);
  const notInt     = sumOf(counts, LOST);
  const newLeads   = sumOf(counts, NEW);
  const verif      = sumOf(counts, VERIF);

  // ── 2. Previous period for trend arrows ───────────────────────────────────
  let prevTotal = 0, prevConverted = 0;
  if (query.from && query.to) {
    const fromD = new Date(query.from);
    const toD   = new Date(query.to);
    const diff  = toD - fromD;
    const prevFilter = Object.assign({}, filter, {
      date: { "$gte": new Date(fromD - diff), "$lte": new Date(fromD) },
    });
    delete prevFilter.date["$gte"];
    prevFilter.date = { "$gte": new Date(fromD.getTime() - diff), "$lte": fromD };
    const prevAgg = await Lead.aggregate([
      { "$match": mergeLeadScope(prevFilter, leadScope) },
      { "$group": { "_id": null, count: { "$sum": 1 }, conv: { "$sum": { "$cond": [{ "$in": ["$status", WON] }, 1, 0] } } } },
    ]);
    if (prevAgg.length) { prevTotal = prevAgg[0].count; prevConverted = prevAgg[0].conv; }
  }

  function trend(curr, prev) {
    if (!prev) return null;
    return Math.round(((curr - prev) / prev) * 100);
  }

  // ── 3. Daily trend (last 30 days if no filter) ────────────────────────────
  const dailyAgg = await Lead.aggregate([
    { "$match": scopedFilter },
    { "$group": {
      "_id": { "$dateToString": { "format": "%Y-%m-%d", "date": "$date" } },
      total:     { "$sum": 1 },
      converted: { "$sum": { "$cond": [{ "$in": ["$status", WON] }, 1, 0] } },
      inProgress: { "$sum": { "$cond": [{ "$in": ["$status", OPEN] }, 1, 0] } },
      newL:       { "$sum": { "$cond": [{ "$in": ["$status", NEW] }, 1, 0] } },
    }},
    { "$sort": { "_id": 1 } },
  ]);

  // ── 4. Campaign breakdown ─────────────────────────────────────────────────
  const campaignAgg = await Lead.aggregate([
    { "$match": scopedFilter },
    { "$group": {
      "_id": { campaign: "$campaign", source: "$source" },
      total:     { "$sum": 1 },
      converted: { "$sum": { "$cond": [{ "$in": ["$status", WON] }, 1, 0] } },
      inProgress: { "$sum": { "$cond": [{ "$in": ["$status", OPEN] }, 1, 0] } },
      newL:       { "$sum": { "$cond": [{ "$in": ["$status", NEW] }, 1, 0] } },
      notInt:     { "$sum": { "$cond": [{ "$in": ["$status", LOST] }, 1, 0] } },
    }},
    { "$sort": { total: -1 } },
    { "$limit": 20 },
  ]);

  // ── 5. Source (platform) breakdown ───────────────────────────────────────
  const sourceAgg = await Lead.aggregate([
    { "$match": scopedFilter },
    { "$group": {
      "_id": "$source",
      count:     { "$sum": 1 },
      converted: { "$sum": { "$cond": [{ "$in": ["$status", WON] }, 1, 0] } },
    }},
    { "$sort": { count: -1 } },
  ]);

  // ── 6. Employee leaderboard ────────────────────────────────────────────────
  const empAgg = await Lead.aggregate([
    { "$match": scopedFilter },
    { "$group": {
      "_id": { userId: "$user._id", name: "$user.name" },
      total:     { "$sum": 1 },
      converted: { "$sum": { "$cond": [{ "$in": ["$status", WON] }, 1, 0] } },
      inProgress: { "$sum": { "$cond": [{ "$in": ["$status", OPEN] }, 1, 0] } },
      notInt:    { "$sum": { "$cond": [{ "$in": ["$status", LOST] }, 1, 0] } },
    }},
    { "$sort": { converted: -1 } },
    { "$limit": 20 },
  ]);

  // ── 7. Follow-ups (today / upcoming / missed) ─────────────────────────────
  // Counted exactly like the Follow-ups list (Daily Report "Follow-ups" tab and
  // the mobile Follow-ups screen, services/reportService.js): every pending
  // scheduledCalls entry, bucketed by the India day. This used to count leads by
  // the old lead-level followUpDate field with the server's (UTC) day, so the
  // numbers never matched the list.
  const { getISTDayBounds } = require("./reportService");
  const { dayStart: todayStart, dayEnd: todayEnd } = getISTDayBounds();
  const fuMatch = { company: new mongoose.Types.ObjectId(String(company)), "scheduledCalls.done": false };
  if (query.userId && mongoose.Types.ObjectId.isValid(String(query.userId))) fuMatch.user = new mongoose.Types.ObjectId(String(query.userId));
  const fuAgg = await Lead.aggregate([
    { "$match": mergeLeadScope(fuMatch, leadScope) },
    { "$unwind": "$scheduledCalls" },
    { "$match": { "scheduledCalls.done": false } },
    { "$group": {
      "_id": null,
      "missed":   { "$sum": { "$cond": [{ "$lt": ["$scheduledCalls.scheduledAt", todayStart] }, 1, 0] } },
      "today":    { "$sum": { "$cond": [{ "$and": [{ "$gte": ["$scheduledCalls.scheduledAt", todayStart] }, { "$lte": ["$scheduledCalls.scheduledAt", todayEnd] }] }, 1, 0] } },
      "upcoming": { "$sum": { "$cond": [{ "$gt": ["$scheduledCalls.scheduledAt", todayEnd] }, 1, 0] } },
    } },
  ]);
  const todayFollowups    = (fuAgg[0] && fuAgg[0].today)    || 0;
  const upcomingFollowups = (fuAgg[0] && fuAgg[0].upcoming) || 0;
  const missedFollowups   = (fuAgg[0] && fuAgg[0].missed)   || 0;

  // ── 8. Distinct campaigns + sources for filter dropdowns ─────────────────
  const distinctCampaigns = await Lead.distinct("campaign", mergeLeadScope({ company: company, campaign: { "$nin": [null, ""] } }, leadScope));
  const distinctSources   = await Lead.distinct("source",   mergeLeadScope({ company: company }, leadScope));

  // ── 9. Ad-level data (join with GoogleAdsConfig where available) ──────────
  let adPerformance = [];
  try {
    const GoogleAdsConfig = require("../models/GoogleAdsConfig");
    const gAds = await GoogleAdsConfig.find({ company: company, isActive: true }).lean();
    for (let i = 0; i < gAds.length; i++) {
      const g = gAds[i];
      const leadCount = await Lead.countDocuments(mergeLeadScope({ company: company, campaign: g.campaignName, mergedInto: null }, leadScope));
      const convCount = await Lead.countDocuments(mergeLeadScope({ company: company, campaign: g.campaignName, status: { "$in": WON }, mergedInto: null }, leadScope));
      adPerformance.push({
        name:        g.campaignName,
        source:      "Google Ads",
        impressions: safeNum(g.impressions),
        clicks:      safeNum(g.clicks),
        cost:        safeNum(g.cost),
        leads:       leadCount,
        converted:   convCount,
        ctr:         safeNum(g.clicks) && safeNum(g.impressions) ? Math.round((safeNum(g.clicks) / safeNum(g.impressions)) * 10000) / 100 : 0,
        cpl:         leadCount > 0 ? Math.round((safeNum(g.cost) / leadCount) * 100) / 100 : 0,
      });
    }
  } catch (e) { /* GoogleAdsConfig may not exist */ }

  // ── 10. Funnel computation ────────────────────────────────────────────────
  const funnelLeads     = total;
  const funnelConv      = converted;
  const funnelInProg    = inProgress;
  const funnelVerif     = verif;
  const funnelNotInt    = notInt;
  const funnelNew       = newLeads;

  return {
    range: {
      from: query.from || null,
      to:   query.to   || null,
    },
    kpis: {
      totalLeads:     total,
      newLeads:       funnelNew,
      inProgress:     funnelInProg,
      converted:      funnelConv,
      notInterested:  funnelNotInt,
      verification:   funnelVerif,
      conversionRate: total > 0 ? Math.round((funnelConv / total) * 10000) / 100 : 0,
      trends: {
        totalLeads: trend(total, prevTotal),
        converted:  trend(funnelConv, prevConverted),
      },
    },
    funnel: [
      { stage: "Total Leads",   count: funnelNew + funnelInProg + funnelConv + funnelNotInt + funnelVerif, color: "#6366F1" },
      { stage: labelOf("new", "New"),                   count: funnelNew,    color: "#3B82F6" },
      { stage: labelOf("open", "In Progress"),          count: funnelInProg, color: "#F59E0B" },
      { stage: labelOf("verification", "Verification"), count: funnelVerif,  color: "#8B5CF6" },
      { stage: labelOf("won", "Converted"),             count: funnelConv,   color: "#10B981" },
      { stage: labelOf("lost", "Not Interested"),       count: funnelNotInt, color: "#EF4444" },
    ],
    followups: {
      today:    todayFollowups,
      upcoming: upcomingFollowups,
      missed:   missedFollowups,
    },
    daily: dailyAgg.map(function (d) {
      return { date: d["_id"], total: d.total, converted: d.converted, inProgress: d.inProgress, newLeads: d.newL };
    }),
    campaigns: campaignAgg.map(function (d) {
      return {
        campaign:   d["_id"].campaign || "—",
        source:     d["_id"].source   || "—",
        total:      d.total,
        converted:  d.converted,
        inProgress: d.inProgress,
        newLeads:   d.newL,
        notInt:     d.notInt,
        convRate:   d.total > 0 ? Math.round((d.converted / d.total) * 10000) / 100 : 0,
      };
    }),
    sources: sourceAgg.map(function (d) {
      return {
        source:    d["_id"] || "Unknown",
        count:     d.count,
        converted: d.converted,
        convRate:  d.count > 0 ? Math.round((d.converted / d.count) * 10000) / 100 : 0,
      };
    }),
    employees: empAgg.map(function (d) {
      const tot = d.total;
      return {
        name:       (d["_id"] && d["_id"].name) ? d["_id"].name : "Unassigned",
        userId:     (d["_id"] && d["_id"].userId) ? String(d["_id"].userId) : null,
        total:      tot,
        converted:  d.converted,
        inProgress: d.inProgress,
        notInt:     d.notInt,
        convRate:   tot > 0 ? Math.round((d.converted / tot) * 10000) / 100 : 0,
      };
    }),
    adPerformance: adPerformance,
    filters: {
      campaigns: distinctCampaigns.filter(Boolean).sort(),
      sources:   distinctSources.filter(Boolean).sort(),
    },
  };
}

module.exports = { getMarketingDashboard };
