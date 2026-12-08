// services/telegramService.js
// ─────────────────────────────────────────────────────────────────────────────
// CAMPAIGN-ONLY TELEGRAM NOTIFICATION SERVICE
//
// Business rule: Telegram notifications are sent EXCLUSIVELY for leads
// generated through campaign sources (Meta, Google Ads, Website, etc.).
// Manual entries, CSV imports, bulk uploads — never notified.
//
// Campaign sources (lead.source values that qualify):
//   "Meta"       → Facebook / Instagram Lead Ads (metaWebhookController)
//   "Google Ads" → Google Lead Form Extension (googleAdsHelper)
//   "Website"    → Landing page / website form (websiteWebhookController)
//
// Usage:
//   const { notifyCampaignLead } = require('../services/telegramService');
//   await notifyCampaignLead(lead, companyId);   // only fires for campaign sources
//
// Config stored on Company document:
//   telegramBotToken    — Telegram Bot API token (stored encrypted-at-rest in DB)
//   telegramChatId      — Group chat ID or personal chat ID for notifications
//   telegramEnabled     — master on/off switch
// ─────────────────────────────────────────────────────────────────────────────

const https           = require('https');
const Company         = require('../models/Company');
const WhatsAppConfig  = require('../models/WhatsAppConfig');
const User            = require('../models/Users');
const Lead            = require('../models/Leads');

// ── Log a Telegram send to the lead's telegramNotifications history ──────────
// Lets the lead's chronological journey show exactly when a Telegram alert
// went out and to whom, alongside calls / template sends. Fire-and-forget:
// never blocks or throws into the caller — a logging failure must never
// affect whether the actual Telegram message gets sent.
function recordTelegramNotification(lead, { type, recipientName, recipientRole, status = 'sent', detail = '' }) {
  try {
    const leadId = lead?._id || lead;
    if (!leadId) return;
    Lead.updateOne(
      { _id: leadId },
      { $push: { telegramNotifications: { type, recipientName: recipientName || '', recipientRole: recipientRole || '', sentAt: new Date(), status, detail } } }
    ).catch((e) => console.error('[Telegram] telegramNotifications record error:', e.message));
  } catch (e) {
    console.error('[Telegram] telegramNotifications record error:', e.message);
  }
}

// ── Plan entitlement gate ─────────────────────────────────────────────────────
// Telegram notifications require the "telegramNotification" feature, which is
// granted on Pro / Advance / Enterprise plans. Even if a company has toggled
// telegram on and configured a bot, we never send unless the plan allows it.
// Fails OPEN only if the entitlement service itself errors (so a transient DB
// issue never silently kills notifications for paying customers).
async function telegramEntitled(companyId) {
  try {
    const { getCompanyEntitlements } = require('./entitlementService');
    const ent = await getCompanyEntitlements(companyId);
    if (!ent) return true; // unknown → don't block
    // Respect explicit false; treat undefined as allowed for backward compat.
    return ent.telegramNotification !== false;
  } catch (e) {
    console.warn('[Telegram] entitlement check failed, allowing send:', e.message);
    return true;
  }
}

// ── Campaign source whitelist ─────────────────────────────────────────────────
// These are the ONLY lead.source values that trigger Telegram notifications.
// All other sources (Web Form, Excel Import, CSV Import, etc.) are silently skipped.
const CAMPAIGN_SOURCES = new Set([
  'Meta',          // Facebook + Instagram Lead Ads (metaWebhookController)
  'Google Ads',    // Google Lead Form Extension (googleAdsHelper)
  'Website',       // Landing page / website tracking (websiteWebhookController)
  // WhatsApp has its own dedicated notifications via notifyWhatsApp* functions
]);

// ── Platform label for notification message ───────────────────────────────────
function platformLabel(source) {
  if (source === 'Meta')       return 'Meta (Facebook/Instagram)';
  if (source === 'Google Ads') return 'Google Ads';
  if (source === 'Website')    return 'Website/Landing Page';
  if (source === 'WhatsApp')   return 'WhatsApp (inbound)';
  return source;
}

// ── Check if a lead qualifies for Telegram notification ──────────────────────
// Performance optimization: returns false early for non-campaign leads
// so we never even fetch the Telegram config from DB.
function isCampaignLead(lead) {
  if (!lead) return false;
  // Explicit sourceType field (future-proof)
  if (lead.sourceType === 'campaign') return true;
  // Source value check (current system)
  if (lead.source && CAMPAIGN_SOURCES.has(lead.source)) return true;
  return false;
}

// ── Low-level: send a message via Telegram Bot API ───────────────────────────
// Returns { ok: true } on success, throws on failure.
function sendTelegramMessage(botToken, chatId, text) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      chat_id:    chatId,
      text,
      parse_mode: 'HTML',
    });

    const options = {
      hostname: 'api.telegram.org',
      path:     `/bot${botToken}/sendMessage`,
      method:   'POST',
      headers:  {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.ok) {
            resolve(parsed);
          } else {
            reject(new Error(`Telegram API error: ${parsed.description || JSON.stringify(parsed)}`));
          }
        } catch {
          reject(new Error(`Invalid Telegram response: ${data}`));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(new Error('Telegram request timeout')); });
    req.write(body);
    req.end();
  });
}

// ── Build the notification message ───────────────────────────────────────────
async function buildMessage(lead, companyName) {
  // Resolve assigned employee name
  let assignedTo = 'Unassigned';
  if (lead.user) {
    try {
      const userId = lead.user?._id || lead.user;
      const user   = await User.findById(userId).select('name').lean();
      if (user?.name) assignedTo = user.name;
    } catch { /* non-fatal */ }
  }

  const now = new Date().toLocaleString('en-IN', {
    timeZone:   'Asia/Kolkata',
    day:        '2-digit',
    month:      'short',
    year:       'numeric',
    hour:       '2-digit',
    minute:     '2-digit',
    hour12:     true,
  });

  const phone    = lead.primaryPhone || lead.mobile || '—';
  const campaign = lead.campaign     || '—';
  const platform = platformLabel(lead.source);

  return (
    `🆕 <b>New Campaign Lead</b>\n\n` +
    `🏢 <b>Company:</b> ${escapeHtml(companyName)}\n` +
    `👤 <b>Lead Name:</b> ${escapeHtml(lead.name || 'Unknown')}\n` +
    `📞 <b>Phone:</b> <code>${escapeHtml(phone)}</code>\n` +
    `📣 <b>Campaign:</b> ${escapeHtml(campaign)}\n` +
    `🌐 <b>Platform:</b> ${escapeHtml(platform)}\n` +
    `📋 <b>Source:</b> ${escapeHtml(lead.source || '—')}\n` +
    `👷 <b>Assigned To:</b> ${escapeHtml(assignedTo)}\n` +
    formAnswersBlock(lead) +
    `🕐 <b>Time:</b> ${now}`
  );
}

// ── Lead form answers for Telegram ───────────────────────────────────────────
// FIX ("required details are not fetching in Telegram"): the alerts only ever
// printed name, phone, campaign and source. The answers to the ad form's own
// questions (software type, start time, budget, company name, email, city …)
// are saved on the lead — in its first remark as "question: answer | …" (Meta)
// or one "question: answer" per line (Google Ads) — but were never put into
// the message. They are now listed under "Form answers". initialRemark is used
// first because a later call remark overwrites `remark`.
const FORM_SKIP = /^(full_?name|first_?name|last_?name|name|phone(_?number)?|mobile(_?number)?|contact(_?number)?|whatsapp(_?number)?|tel(ephone)?|cell(_?number)?|mob|ph|number|email(_?address|_?id)?|id|created_?time|ad_?id|ad_?name|adset_?id|adset_?name|campaign_?id|campaign_?name|form_?id|form_?name|is_?organic|platform|lead_?status|inbox_?url)$/i;

function humanQuestion(k) {
  const t = String(k || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function formAnswers(lead) {
  const out = [];
  const seen = new Set();
  const add = (k, v) => {
    const val = String(v == null ? '' : v).trim();
    if (!val || val.startsWith('enc:')) return;
    const norm = String(k).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (!norm || FORM_SKIP.test(norm) || seen.has(norm)) return;
    seen.add(norm);
    out.push([humanQuestion(k), val.length > 200 ? val.slice(0, 197) + '…' : val]);
  };
  const text = String((lead && (lead.initialRemark || lead.remark)) || '');
  for (const part of text.split(/\s+\|\s+|\n/)) {
    const m = /^\s*([^:]{2,200}?)\s*:\s*(.+?)\s*$/.exec(part);
    if (m) add(m[1], m[2]);
  }
  if (lead && lead.businessName) add('company_name', lead.businessName);
  const cf = lead && lead.customFields;
  const cfEntries = cf instanceof Map ? [...cf.entries()] : Object.entries(cf || {});
  for (const [k, v] of cfEntries) if (v != null && typeof v !== 'object') add(k, v);
  return out.slice(0, 15);
}

// Email (if any) + the form answers, ready to drop into a message.
function formAnswersBlock(lead) {
  const lines = [];
  const email = lead && lead.email && !String(lead.email).startsWith('enc:') ? String(lead.email) : '';
  if (email) lines.push(`✉️ <b>Email:</b> ${escapeHtml(email)}`);
  const answers = formAnswers(lead);
  if (answers.length) {
    lines.push('', '📝 <b>Form answers</b>');
    for (const [q, a] of answers) lines.push(`• <b>${escapeHtml(q)}</b>\n   ${escapeHtml(a)}`);
  }
  let block = lines.length ? lines.join('\n') + '\n\n' : '';
  if (block.length > 3000) block = block.slice(0, 2990) + '…\n\n';   // Telegram limit is 4096 per message
  return block;
}

// Minimal HTML escaping to avoid Telegram parse errors
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ── Main exported function: notify for campaign leads only ───────────────────
// This is the ONLY entry point other modules should use.
//
// Workflow:
//   1. isCampaignLead?     → No  → return immediately (no DB hit)
//   2. Fetch company config → no token or disabled → return
//   3. Build message
//   4. Send to Telegram
//
// Always resolves (never rejects) — errors are logged, never propagated
// to avoid disrupting lead creation flow.
async function notifyCampaignLead(lead, companyId) {
  // ── Step 1: Campaign filter — exit fast for non-campaign leads ────────────
  if (!isCampaignLead(lead)) return;

  try {
    // ── Step 2: Fetch Telegram config for this company ────────────────────
    if (!companyId) {
      console.warn('[Telegram] notifyCampaignLead: no companyId provided');
      return;
    }

    // Plan gate — Pro/Advance/Enterprise only
    if (!(await telegramEntitled(companyId))) {
      console.debug('[Telegram] Skipping — telegramNotification not in plan for this company');
      return;
    }

    const company = await Company
      .findById(companyId)
      .select('name telegramBotToken telegramChatId telegramEnabled')
      .lean();

    if (!company) {
      console.warn(`[Telegram] Company ${companyId} not found`);
      return;
    }

    if (!company.telegramEnabled) return;
    if (!company.telegramBotToken || !company.telegramChatId) {
      console.debug(`[Telegram] Skipping — token or chatId not configured for "${company.name}"`);
      return;
    }

    // ── Step 3: Build message ─────────────────────────────────────────────
    const text = await buildMessage(lead, company.name);

    // ── Step 4: Send ──────────────────────────────────────────────────────
    await sendTelegramMessage(company.telegramBotToken, company.telegramChatId, text);
    console.log(`[Telegram] ✅ Campaign lead notification sent for "${lead.name}" → company "${company.name}"`);
    recordTelegramNotification(lead, { type: 'campaign_company', recipientName: company.name, recipientRole: 'company', status: 'sent' });

  } catch (err) {
    // Never crash lead creation because of a notification failure
    console.error('[Telegram] notifyCampaignLead error:', err.message);
    recordTelegramNotification(lead, { type: 'campaign_company', recipientRole: 'company', status: 'failed', detail: err.message });
  }
}

// ── Test: send a test message (called from admin settings) ───────────────────
// Resolves with { ok: true } or rejects with a user-friendly error.
async function sendTestNotification(botToken, chatId, companyName) {
  const text =
    `✅ <b>Telegram Connected!</b>\n\n` +
    `Your Telegram notifications are now active for <b>${escapeHtml(companyName)}</b>.\n\n` +
    `Campaign leads (Meta, Google Ads, Website) will be sent to this chat.`;

  await sendTelegramMessage(botToken, chatId, text);
  return { ok: true };
}

// ── Build employee assignment message ─────────────────────────────────────────
function buildEmployeeMessage(lead, employeeName) {
  const now = new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day:      '2-digit', month: 'short', year: 'numeric',
    hour:     '2-digit', minute: '2-digit', hour12: true,
  });

  const phone   = lead.primaryPhone || lead.mobile || '—';
  const source  = lead.source   || '—';
  const status  = lead.status   || 'New';
  const quality = lead.temperature || lead.Quality || '—';

  return (
    `📋 <b>New Lead Assigned to You</b>\n\n` +
    `👤 <b>Lead Name:</b> ${escapeHtml(lead.name || 'Unknown')}\n` +
    `📞 <b>Phone:</b> <code>${escapeHtml(phone)}</code>\n` +
    `📋 <b>Source:</b> ${escapeHtml(source)}\n` +
    `🔥 <b>Quality:</b> ${escapeHtml(quality)}\n` +
    `📌 <b>Status:</b> ${escapeHtml(status)}\n` +
    `👷 <b>Assigned To:</b> ${escapeHtml(employeeName)}\n` +
    formAnswersBlock(lead) +
    `🕐 <b>Time:</b> ${now}`
  );
}

// ── Notify employee on their personal Telegram chat when a lead is assigned ───
// Uses the employee's own telegramChatId (stored on User document).
// Uses the company's bot token (stored on Company document).
// Both must be configured; silently skips if either is missing.
//
// Usage:
//   const { notifyEmployeeLead } = require('../services/telegramService');
//   await notifyEmployeeLead(userId, lead, companyId);
async function notifyEmployeeLead(userId, lead, companyId) {
  if (!userId || !lead || !companyId) return;

  try {
    // Plan gate — Pro/Advance/Enterprise only
    if (!(await telegramEntitled(companyId))) return;

    // Fetch employee's personal chat ID
    const employee = await User.findById(userId)
      .select('name telegramChatId')
      .lean();

    if (!employee?.telegramChatId) return; // not configured — skip silently

    // Fetch company bot token
    const company = await Company.findById(companyId)
      .select('telegramBotToken telegramEnabled')
      .lean();

    if (!company?.telegramEnabled)  return;
    if (!company?.telegramBotToken) return;

    const text = buildEmployeeMessage(lead, employee.name);
    await sendTelegramMessage(company.telegramBotToken, employee.telegramChatId, text);
    console.log(`[Telegram] ✅ Lead assignment notified → employee "${employee.name}"`);
    recordTelegramNotification(lead, { type: 'employee_assigned', recipientName: employee.name, recipientRole: 'employee', status: 'sent', detail: `Lead assignment alert sent to ${employee.name}` });

  } catch (err) {
    // Never crash lead assignment because of a Telegram failure
    console.error('[Telegram] notifyEmployeeLead error:', err.message);
    recordTelegramNotification(lead, { type: 'employee_assigned', recipientRole: 'employee', status: 'failed', detail: err.message });
  }
}

// ── Build follow-up reminder message ──────────────────────────────────────────
function buildFollowUpMessage(lead, employeeName, scheduledAt, note) {
  const when = new Date(scheduledAt).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day:      '2-digit', month: 'short', year: 'numeric',
    hour:     '2-digit', minute: '2-digit', hour12: true,
  });
  const phone = lead.primaryPhone || lead.mobile || '—';

  return (
    `⏰ <b>Follow-up Scheduled</b>\n\n` +
    `👤 <b>Lead:</b> ${escapeHtml(lead.name || 'Unknown')}\n` +
    `📞 <b>Phone:</b> <code>${escapeHtml(phone)}</code>\n` +
    `📅 <b>When:</b> ${when}\n` +
    (note ? `📝 <b>Note:</b> ${escapeHtml(note)}\n` : '') +
    `👷 <b>Assigned To:</b> ${escapeHtml(employeeName)}`
  );
}

// ── Notify an employee on Telegram when a follow-up call is scheduled ────────
// Fired from leadController.js's patchLead whenever a new "follow-up" entry
// is pushed to Lead.scheduledCalls — so the employee gets pinged the moment
// the follow-up is set, not just when it becomes due (that's the separate
// jobs/followUpReminderJob.js, which nudges the LEAD, not the employee).
// Same plan-gate + config pattern as notifyEmployeeLead; silently skips if
// Telegram isn't configured for this employee/company.
//
// Usage:
//   const { notifyEmployeeFollowUp } = require('../services/telegramService');
//   await notifyEmployeeFollowUp(userId, lead, companyId, scheduledAt, note);
async function notifyEmployeeFollowUp(userId, lead, companyId, scheduledAt, note = '') {
  if (!userId || !lead || !companyId || !scheduledAt) return;

  try {
    if (!(await telegramEntitled(companyId))) return;

    const employee = await User.findById(userId)
      .select('name telegramChatId')
      .lean();
    if (!employee?.telegramChatId) return;

    const company = await Company.findById(companyId)
      .select('telegramBotToken telegramEnabled')
      .lean();
    if (!company?.telegramEnabled)  return;
    if (!company?.telegramBotToken) return;

    const text = buildFollowUpMessage(lead, employee.name, scheduledAt, note);
    await sendTelegramMessage(company.telegramBotToken, employee.telegramChatId, text);
    console.log(`[Telegram] ✅ Follow-up scheduled notified → employee "${employee.name}"`);
    recordTelegramNotification(lead, { type: 'employee_followup', recipientName: employee.name, recipientRole: 'employee', status: 'sent', detail: `Follow-up alert sent to ${employee.name} for ${new Date(scheduledAt).toISOString()}` });

  } catch (err) {
    // Never crash the lead update because of a Telegram failure
    console.error('[Telegram] notifyEmployeeFollowUp error:', err.message);
    recordTelegramNotification(lead, { type: 'employee_followup', recipientRole: 'employee', status: 'failed', detail: err.message });
  }
}

// ── Build admin campaign lead message ────────────────────────────────────────
// Slightly different from the company-level message — shows admin context.
function buildAdminCampaignMessage(lead, adminName, companyName) {
  const now = new Date().toLocaleString('en-IN', {
    timeZone:   'Asia/Kolkata',
    day:        '2-digit',
    month:      'short',
    year:       'numeric',
    hour:       '2-digit',
    minute:     '2-digit',
    hour12:     true,
  });

  const phone    = lead.primaryPhone || lead.mobile || '—';
  const campaign = lead.campaign     || '—';
  const platform = platformLabel(lead.source);

  return (
    `🆕 <b>New Campaign Lead</b>\n\n` +
    `🏢 <b>Company:</b> ${escapeHtml(companyName)}\n` +
    `👤 <b>Lead Name:</b> ${escapeHtml(lead.name || 'Unknown')}\n` +
    `📞 <b>Phone:</b> <code>${escapeHtml(phone)}</code>\n` +
    `📣 <b>Campaign:</b> ${escapeHtml(campaign)}\n` +
    `🌐 <b>Platform:</b> ${escapeHtml(platform)}\n` +
    `📋 <b>Source:</b> ${escapeHtml(lead.source || '—')}\n` +
    formAnswersBlock(lead) +
    `🕐 <b>Time:</b> ${now}\n\n` +
    `<i>— Notified to: ${escapeHtml(adminName)}</i>`
  );
}

// ── Notify a SINGLE admin on their personal Telegram chat for a campaign lead ─
// Uses the admin's own telegramChatId + their telegramNotificationsEnabled flag.
// Uses the company's shared bot token.
// Silently skips if anything is missing/disabled.
async function notifyAdminCampaignLead(adminId, lead, companyId) {
  if (!adminId || !lead || !companyId) return;
  if (!isCampaignLead(lead)) return;

  try {
    const Admin = require('../models/Admin');
    const admin = await Admin.findById(adminId)
      .select('name telegramChatId telegramNotificationsEnabled')
      .lean();

    if (!admin?.telegramChatId)                      return; // not configured
    if (admin.telegramNotificationsEnabled === false) return; // opted out

    const company = await Company.findById(companyId)
      .select('name telegramBotToken telegramEnabled')
      .lean();

    if (!company?.telegramEnabled)  return;
    if (!company?.telegramBotToken) return;

    const text = buildAdminCampaignMessage(lead, admin.name, company.name);
    await sendTelegramMessage(company.telegramBotToken, admin.telegramChatId, text);
    console.log(`[Telegram] ✅ Campaign lead notified → admin "${admin.name}"`);
    recordTelegramNotification(lead, { type: 'campaign_admin', recipientName: admin.name, recipientRole: 'admin', status: 'sent' });
  } catch (err) {
    console.error('[Telegram] notifyAdminCampaignLead error:', err.message);
    recordTelegramNotification(lead, { type: 'campaign_admin', recipientRole: 'admin', status: 'failed', detail: err.message });
  }
}

// ── Notify ALL admins of a company for a campaign lead ────────────────────────
// Called after a campaign lead is created. Each admin with a configured
// telegramChatId and telegramNotificationsEnabled=true receives a message.
// Uses the company's shared bot token — one token, many admin chats.
async function notifyAllAdminsCampaignLead(lead, companyId) {
  if (!isCampaignLead(lead)) return;
  if (!companyId) return;

  try {
    const company = await Company.findById(companyId)
      .select('name telegramBotToken telegramEnabled')
      .lean();

    if (!company?.telegramEnabled)  return;
    if (!company?.telegramBotToken) return;

    const Admin = require('../models/Admin');
    const admins = await Admin.find({
      company: companyId,
      // FIX: the previous filter was `{ $ne: null, $ne: '' }` — a JS object
      // literal with a duplicate key, which silently collapses to just
      // `{ $ne: '' }` (the `$ne: null` half is discarded, it never reaches
      // Mongo at all). That let admins with no telegramChatId configured
      // (null/undefined) pass the filter and get queued for a send that
      // was guaranteed to fail against the Telegram API. $nin correctly
      // excludes both null and empty string in one condition.
      telegramChatId: { $nin: [null, ''] },
      telegramNotificationsEnabled: { $ne: false },
    }).select('name telegramChatId').lean();

    if (!admins.length) return;

    // Fire to all admins concurrently; individual failures don't block others
    await Promise.allSettled(
      admins.map(async (admin) => {
        try {
          const text = buildAdminCampaignMessage(lead, admin.name, company.name);
          await sendTelegramMessage(company.telegramBotToken, admin.telegramChatId, text);
          console.log(`[Telegram] ✅ Campaign lead notified → admin "${admin.name}"`);
          recordTelegramNotification(lead, { type: 'campaign_admin', recipientName: admin.name, recipientRole: 'admin', status: 'sent' });
        } catch (e) {
          console.error(`[Telegram] Failed to notify admin "${admin.name}":`, e.message);
          recordTelegramNotification(lead, { type: 'campaign_admin', recipientName: admin.name, recipientRole: 'admin', status: 'failed', detail: e.message });
        }
      })
    );
  } catch (err) {
    console.error('[Telegram] notifyAllAdminsCampaignLead error:', err.message);
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp-specific Telegram notifications
// All use waTelegramBotToken + waTelegramChatId from WhatsAppConfig
// Completely separate from campaign-lead Telegram on Company model
// ─────────────────────────────────────────────────────────────────────────────

async function _sendWATelegram(companyId, text) {
  if (!(await telegramEntitled(companyId))) return null;
  const waConfig = await WhatsAppConfig.findOne({ company: companyId })
    .select('waTelegramBotToken waTelegramChatId waTelegramEnabled').lean();
  if (!waConfig?.waTelegramEnabled)  return null;
  if (!waConfig?.waTelegramBotToken) return null;
  if (!waConfig?.waTelegramChatId)   return null;
  await sendTelegramMessage(waConfig.waTelegramBotToken, waConfig.waTelegramChatId, text);
  return true;
}

function buildWhatsAppNewLeadMessage(companyName, lead, waPhone, msgBody) {
  const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
  const preview = msgBody && msgBody.length > 100 ? msgBody.substring(0, 100) + '…' : (msgBody || '(no text)');
  return `📲 <b>New WhatsApp Lead</b>\n\n👤 <b>Name:</b> ${escapeHtml(lead.name || 'Unknown')}\n📞 <b>Number:</b> <code>+${escapeHtml(waPhone)}</code>\n💬 <b>First message:</b> ${escapeHtml(preview)}\n📋 <b>Source:</b> WhatsApp (cold inbound)\n🕐 <b>Time:</b> ${now}\n\n<i>🏢 ${escapeHtml(companyName)}</i>`;
}

async function notifyWhatsAppNewLead({ companyId, lead, waPhone, msgBody }) {
  if (!companyId || !waPhone || !lead) return;
  try {
    const company = await Company.findById(companyId).select('name').lean();
    const text = buildWhatsAppNewLeadMessage(company?.name || '', lead, waPhone, msgBody);
    await _sendWATelegram(companyId, text);
    console.log(`[Telegram-WA] ✅ New WA lead: ${lead.name} (${waPhone})`);
  } catch (err) { console.error('[Telegram-WA] notifyWhatsAppNewLead error:', err.message); }
}

function buildWhatsAppReplyMessage(companyName, contactName, waPhone, msgBody, leadName) {
  const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
  const preview = msgBody && msgBody.length > 100 ? msgBody.substring(0, 100) + '…' : (msgBody || '(media/no text)');
  const displayName = leadName || contactName || `+${waPhone}`;
  return `💬 <b>WhatsApp Reply</b>\n\n👤 <b>From:</b> ${escapeHtml(displayName)}\n📞 <b>Number:</b> <code>+${escapeHtml(waPhone)}</code>\n💬 <b>Message:</b> ${escapeHtml(preview)}\n🕐 <b>Time:</b> ${now}\n\n<i>🏢 ${escapeHtml(companyName)}</i>`;
}

async function notifyWhatsAppInbound({ companyId, contactName, waPhone, msgBody, lead }) {
  if (!companyId || !waPhone) return;
  try {
    const hasLead = !!(lead?._id || lead);
    if (!hasLead) return; // unknown number — agent handles from inbox
    const company = await Company.findById(companyId).select('name').lean();
    const text = buildWhatsAppReplyMessage(company?.name || '', contactName, waPhone, msgBody, lead?.name);
    await _sendWATelegram(companyId, text);
    console.log(`[Telegram-WA] ✅ WA reply notified: ${waPhone}`);
  } catch (err) { console.error('[Telegram-WA] notifyWhatsAppInbound error:', err.message); }
}

function buildWhatsAppStopMessage(companyName, contactName, waPhone) {
  const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
  return `🛑 <b>WhatsApp Opt-Out</b>\n\n👤 <b>Contact:</b> ${escapeHtml(contactName || 'Unknown')}\n📞 <b>Number:</b> <code>+${escapeHtml(waPhone)}</code>\n📋 <b>Status:</b> Unsubscribed — all automated WhatsApp messages stopped\n🕐 <b>Time:</b> ${now}\n\n<i>🏢 ${escapeHtml(companyName)}</i>`;
}

async function notifyWhatsAppOptOut({ companyId, contactName, waPhone }) {
  if (!companyId || !waPhone) return;
  try {
    const company = await Company.findById(companyId).select('name').lean();
    const text = buildWhatsAppStopMessage(company?.name || '', contactName, waPhone);
    await _sendWATelegram(companyId, text);
    console.log(`[Telegram-WA] ✅ WA opt-out notified: ${waPhone}`);
  } catch (err) { console.error('[Telegram-WA] notifyWhatsAppOptOut error:', err.message); }
}

function buildLeadPromotedMessage(companyName, leadName, waPhone, agentName) {
  const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
  return `✅ <b>WhatsApp Lead Created</b>\n\n👤 <b>Lead Name:</b> ${escapeHtml(leadName || 'Unknown')}\n📞 <b>Number:</b> <code>+${escapeHtml(waPhone)}</code>\n👷 <b>Created By:</b> ${escapeHtml(agentName || 'Admin')}\n📋 <b>Source:</b> WhatsApp Inbox (manual)\n🕐 <b>Time:</b> ${now}\n\n<i>🏢 ${escapeHtml(companyName)}</i>`;
}

async function notifyWhatsAppLeadCreated({ companyId, leadName, waPhone, agentName }) {
  if (!companyId || !waPhone) return;
  try {
    const company = await Company.findById(companyId).select('name').lean();
    const text = buildLeadPromotedMessage(company?.name || '', leadName, waPhone, agentName);
    await _sendWATelegram(companyId, text);
    console.log(`[Telegram-WA] ✅ WA lead-created notified: ${leadName} (${waPhone})`);
  } catch (err) { console.error('[Telegram-WA] notifyWhatsAppLeadCreated error:', err.message); }
}

module.exports = {
  notifyCampaignLead,
  notifyEmployeeLead,
  notifyEmployeeFollowUp,
  notifyAdminCampaignLead,
  notifyAllAdminsCampaignLead,
  sendTestNotification,
  isCampaignLead,
  CAMPAIGN_SOURCES,
  // WhatsApp-specific (separate WA Telegram channel)
  notifyWhatsAppNewLead,
  notifyWhatsAppInbound,
  notifyWhatsAppOptOut,
  notifyWhatsAppLeadCreated,
};
