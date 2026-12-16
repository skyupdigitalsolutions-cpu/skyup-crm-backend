// scripts/notAnsweredNoAutoRetry.js
// One-off: stop the automatic "call again in 2 working hours" reminder for
// Not Answered (Busy keeps it). Companies that saved their call outcomes while
// Not Answered was on "Automatic" keep that saved choice, so the new default
// alone doesn't reach them — this switches it off in their saved settings.
//
// It also closes Not Answered retry reminders that are still waiting (they
// would otherwise ring once more each). Leads then show under "Not scheduled"
// until someone sets a follow-up.
//
//   node scripts/notAnsweredNoAutoRetry.js            → shows what it would change
//   node scripts/notAnsweredNoAutoRetry.js --apply    → changes it
//   add --company=<companyId> to do one company only
//   add --keep-pending to leave the waiting reminders alone
require('dotenv').config();
const mongoose = require('mongoose');
const CompanyCustomization = require('../models/CompanyCustomization');
const Lead = require('../models/Leads');
const svc = require('../services/customizationService');

const APPLY = process.argv.includes('--apply');
const KEEP_PENDING = process.argv.includes('--keep-pending');
const ONLY = (process.argv.find((a) => a.startsWith('--company=')) || '').split('=')[1] || null;
const NOTE_RX = /outcome: Not Answered$/;   // note written on automatic follow-ups (leadController patchLead)

(async () => {
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/skyup-crm');
  const q = ONLY ? { company: ONLY } : {};
  const docs = await CompanyCustomization.find(q).select('company outcomes').lean();
  let settingsFixed = 0;
  for (const d of docs) {
    const list = Array.isArray(d.outcomes) ? d.outcomes : null;
    if (!list) continue;                                   // never saved → already uses the new default
    const i = list.findIndex((o) => o && (o.key === 'Not Answered' || o.label === 'Not Answered'));
    if (i < 0 || list[i].followUp !== 'auto') continue;
    console.log(`${d.company}: Not Answered is "Automatic" (${list[i].autoFollowUpDays || 0} d ${list[i].autoFollowUpHours || 0} h) → Optional`);
    if (APPLY) {
      const next = list.map((o, j) => (j === i ? { ...o, followUp: 'optional', autoFollowUpHours: 0, autoFollowUpDays: 1 } : o));
      await svc.updateSection(String(d.company), 'outcomes', next, { role: 'system', name: 'Not Answered auto-retry off' });
    }
    settingsFixed++;
  }

  let pendingClosed = 0;
  if (!KEEP_PENDING) {
    const leadQ = {
      ...(ONLY ? { company: ONLY } : {}),
      scheduledCalls: { $elemMatch: { done: { $ne: true }, scheduledAt: { $gte: new Date() }, note: NOTE_RX } },
    };
    const n = await Lead.countDocuments(leadQ);
    console.log(`${n} lead(s) have a waiting Not Answered retry reminder${APPLY ? ' → closing them' : ''}`);
    if (APPLY && n) {
      const r = await Lead.updateMany(leadQ, {
        $set: {
          'scheduledCalls.$[e].done': true,
          'scheduledCalls.$[e].doneAt': new Date(),
          'scheduledCalls.$[e].doneVia': 'auto-retry-off',
        },
      }, { arrayFilters: [{ 'e.done': { $ne: true }, 'e.scheduledAt': { $gte: new Date() }, 'e.note': NOTE_RX }] });
      pendingClosed = r.modifiedCount || 0;
    }
  }

  console.log(APPLY
    ? `Done: ${settingsFixed} compan${settingsFixed === 1 ? 'y' : 'ies'} switched off, ${pendingClosed} lead(s) cleared.`
    : `Dry run: ${settingsFixed} compan${settingsFixed === 1 ? 'y' : 'ies'} would be switched off. Run again with --apply.`);
  await mongoose.disconnect();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
