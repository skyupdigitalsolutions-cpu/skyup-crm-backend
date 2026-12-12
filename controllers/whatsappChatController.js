// controllers/whatsappChatController.js
// API endpoints used by the CRM frontend (agents + admin)

const mongoose = require("mongoose");
const { readPagination, sendObject, applyPage } = require("../utils/paginate");
const axios = require("axios");
const WhatsAppConfig = require("../models/WhatsAppConfig");
const WhatsAppConversation = require("../models/WhatsAppConversation");
const crypto = require("crypto");
const WhatsAppMessage = require("../models/WhatsAppMessage");
const WhatsAppSendLog  = require("../models/WhatsAppSendLog");
const WhatsAppTemplate = require("../models/WhatsAppTemplate");
const { extractBodyText, substitute } = require("../utils/templateContentResolver");
const { fetchLiveTemplateBody, syncTemplatesForCompany, templateHasDocHeader } = require("../services/msg91TemplateService");
const { getLeadDisplayName, isRealName } = require("../utils/getLeadDisplayName");
const { notifyWhatsAppLeadCreated } = require("../services/telegramService");

// ── Resolve a template's cached body text ONCE per batch, so every recipient
// in a bulk/CSV/employee blast just does a cheap string substitution instead
// of a DB lookup per-lead. Returns "" if the template isn't cached yet.
async function _resolveBatchBodyText(companyId, templateName) {
  try {
    const tplDoc = await WhatsAppTemplate.findOne({ company: companyId, name: String(templateName || "").trim() }).lean();
    return extractBodyText(tplDoc);
  } catch {
    return "";
  }
}
const Lead = require("../models/Leads");
const { normalizePhone: _sharedNormalizePhone } = require("../utils/normalizePhone");
const { resolveCanonicalConversation } = require("../utils/conversationMerge");
const { hmac } = require("../utils/fieldCrypto");

// ─────────────────────────────────────────────────────────────────────────────
// normalizePhone — WA-safe wrapper around the shared normaliser.
// The shared normaliser returns a 10-digit string or null.
// WA API calls require a full E.164 number (12 digits for India: 91 + 10).
// This wrapper appends the country prefix so WA delivery works correctly.
// ─────────────────────────────────────────────────────────────────────────────
function normalizePhone(raw) {
  if (!raw) return "";
  const ten = _sharedNormalizePhone(raw);
  if (ten) return "91" + ten;         // shared util strips country code → prepend 91
  // Fallback: strip non-digits and return as-is (e.g. non-Indian numbers already in E.164)
  const digits = String(raw).replace(/\D/g, "");
  return digits;
}

function safeWaPhone(stored) {
  return normalizePhone(stored);
}

// Fallback value for the template's {{1}} body parameter (the recipient's name)
// when we don't have a contact/lead name. Templates like `crm_followup_leads`
// REQUIRE this parameter — sending zero params makes WhatsApp reject the message
// with "number of localizable_params (0) does not match the expected number of
// params (1)". "Sir/Madam" is used as a polite, gender-neutral salutation for
// inbound WhatsApp leads whose real name is not yet known.
const DEFAULT_TEMPLATE_BODY_PARAM = "Sir/Madam";

// ─────────────────────────────────────────────────────────────────────────────
// TEMPLATES_WITH_DOC_HEADER — templates that carry a MEDIA (document) header.
// Mirrors services/autoTemplateService.js. A document header must be attached
// ONLY for templates that were actually APPROVED on MSG91/Meta with a document
// header. Attaching one to a header-less template (or omitting it on a
// template that requires one) makes the provider reject the send — this is
// the root cause of the "404 — template/language combination not found"
// error seen from the manual "Send Template & Start Chat" flow. Keep this
// list in sync with services/autoTemplateService.js. Add a name here only if
// that MSG91 template was created WITH a document header.
const TEMPLATES_WITH_DOC_HEADER = new Set(["crm_followup_leads"]);

// Build the msg91Components object for a template send, attaching the
// document header ONLY when the template actually needs one.
function buildMsg91Components({ templateName, brochureUrl, bodyParam, needsDocHdr }) {
  if (needsDocHdr === undefined)
    needsDocHdr = TEMPLATES_WITH_DOC_HEADER.has((templateName || "").trim());
  // Use bodyParam only when it looks like a real person's name. If it's blank,
  // a raw phone number, or a system token (e.g. "SJSJASSS"), fall back to
  // "Sir/Madam" so the template greeting is always polite and legible.
  const resolvedBodyParam = isRealName(bodyParam) ? bodyParam.trim() : DEFAULT_TEMPLATE_BODY_PARAM;
  return {
    ...(needsDocHdr && brochureUrl
      ? {
          header_1: {
            type: "document",
            value: brochureUrl,
            filename: "Brochure.pdf",
          },
        }
      : {}),
    // Always include the {{1}} body param — the template requires it.
    body_1: {
      type: "text",
      value: resolvedBodyParam,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// describeWaApiError — turn an axios error from the WA provider into a useful,
// user-facing message AND log the full upstream context so 404s stop being a
// mystery. The old code returned axios's generic "Request failed with status
// code 404" whenever the provider's 404 body was non-JSON (e.g. a gateway/HTML
// 404), which hid the real cause. This surfaces status, URL and body instead.
// ─────────────────────────────────────────────────────────────────────────────
function describeWaApiError(apiErr, context = "WA send") {
  const status = apiErr?.response?.status;
  const url = apiErr?.config?.url;
  const body = apiErr?.response?.data;

  // Log everything for the server operator.
  console.error(`[${context}] WhatsApp API error`, {
    status,
    url,
    method: apiErr?.config?.method,
    body: typeof body === "string" ? body.slice(0, 800) : body,
    message: apiErr?.message,
  });

  // Pick the most specific human-readable message available.
  const apiMsg =
    body?.message ||
    body?.error?.message ||
    body?.errors?.[0]?.message ||
    (typeof body === "string" && body.trim()
      ? body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200)
      : null) ||
    apiErr?.message;

  // A 404 with no JSON body almost always means the endpoint URL/path was
  // rejected by the provider gateway (deprecated route, wrong path, or the
  // template/language combination does not exist for this account).
  let hint = "";
  if (status === 404 && !body?.message && !body?.error?.message) {
    hint =
      " (404 from provider — the endpoint or the template/language combination was not found. " +
      "Verify the template name, that its approved language code matches exactly, and that a " +
      "document header is only attached for templates in TEMPLATES_WITH_DOC_HEADER at the top " +
      "of this file — a mismatched header on a header-less template also causes this exact 404.)";
  }

  return {
    status: status || 502,
    message: `WhatsApp API error${status ? ` (${status})` : ""}: ${apiMsg}${hint}`,
  };
}

// ── Find a lead by phone, searching BOTH primaryPhone and secondaryPhone ──────
async function findLeadByPhoneDual(cleanPhone, companyId) {
  const norm = _sharedNormalizePhone(cleanPhone);
  const lastTen = cleanPhone.slice(-10);

  if (norm) {
    const lead = await Lead.findOne({
      company: companyId,
      $or: [{ normalizedPhone: norm }, { normalizedSecondaryPhone: norm }],
    });
    if (lead) return lead;
  }

  // Legacy/un-migrated fallback
  return Lead.findOne({
    company: companyId,
    $or: [
      { mobile: cleanPhone },
      { mobile: lastTen },
      { mobile: `+${cleanPhone}` },
      { primaryPhone: lastTen },
      { secondaryPhone: lastTen },
    ],
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/whatsapp/conversations
// ─────────────────────────────────────────────────────────────────────────────
const getConversations = async (req, res, next) => {
  try {
    const { companyId, userId, role } = callerCtx(req);
    const filter = { company: companyId };
    // FIX: this used to check `role !== "admin"` only, which also caught
    // "super_admin" — the Admin model's role enum is ["super_admin", "admin",
    // "marketing_user"], so a super admin's list was wrongly scoped down to
    // only conversations assigned to their own super-admin user id, making
    // it look like customer replies "weren't visible" for that role. Every
    // other admin-scope check in this file already treats admin + super_admin
    // the same way — this was the one that was missed.
    const isCompanyWideViewer = role === "admin" || role === "super_admin" || role === "superadmin";
    if (!isCompanyWideViewer) filter.assignedAgent = userId;

    // Opt-in pagination (?page=&limit=) — see utils/paginate.js
    const pg = readPagination(req, { defaultLimit: 50, maxLimit: 200 });
    const [conversations, total] = await Promise.all([
      applyPage(WhatsAppConversation.find(filter).sort({ lastMessageAt: -1, _id: -1 }), pg)
        .populate("lead", "name mobile email status")
        .populate("assignedAgent", "name email")
        .lean(), // read-only response — skips Mongoose document hydration overhead
      pg.enabled ? WhatsAppConversation.countDocuments(filter) : null,
    ]);

    return sendObject(res, { success: true, conversations }, pg, total);
  } catch (err) {
    console.error("getConversations error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/whatsapp/conversations/:conversationId/messages
// ─────────────────────────────────────────────────────────────────────────────
const getMessages = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    const { companyId, userId, role } = callerCtx(req);

    const conversation = await WhatsAppConversation.findById(conversationId);
    if (!conversation)
      return res.status(404).json({ error: "Conversation not found" });

    if (role !== "admin" && role !== "super_admin") {
      const isAssigned = conversation.assignedAgent?.toString() === userId;
      let ownsLead = false;
      if (!isAssigned && conversation.lead) {
        const lead = await Lead.findOne({
          _id: conversation.lead,
          user: userId,
          company: companyId,
        }).lean();
        ownsLead = !!lead;
      }
      if (!isAssigned && !ownsLead)
        return res.status(403).json({ error: "Not authorised" });
      if (!isAssigned && ownsLead) {
        await WhatsAppConversation.findByIdAndUpdate(conversationId, {
          assignedAgent: userId,
        });
      }
    }

    // FIX: this used to fetch the ENTIRE message history with no limit, on
    // every single call — and the frontend was polling this endpoint every
    // 1.5s for the open conversation. A long-running chat (hundreds of
    // messages) meant re-fetching + re-populating the whole thing every
    // couple seconds. Default to the most recent MAX_MESSAGES (override with
    // ?limit=, capped at MAX_MESSAGES) and let the client ask for older
    // messages separately if it ever adds a "load more" control.
    const MAX_MESSAGES = 300;
    const requestedLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, MAX_MESSAGES)
      : 150;

    // "Load older": ?before=<ISO date or epoch ms> returns messages older than that.
    const msgFilter = { conversation: conversationId };
    if (req.query.before) {
      const b = /^\d+$/.test(String(req.query.before)) ? new Date(Number(req.query.before)) : new Date(req.query.before);
      if (!Number.isNaN(b.getTime())) msgFilter.waTimestamp = { $lt: b };
    }
    const recentDesc = await WhatsAppMessage.find(msgFilter)
      .populate("sentBy", "name")
      // Newest first so .limit() keeps the RECENT tail, not the oldest
      // messages — then we reverse back to chronological order below.
      // _id is the TIE-BREAKER: MSG91 timestamps are only second-accurate, so
      // several messages can share the exact same waTimestamp. Sorting on
      // timestamp alone leaves those in an arbitrary order that can even
      // change between page loads. ObjectIds increase monotonically, so
      // adding _id guarantees true insertion order.
      .sort({ waTimestamp: -1, _id: -1 })
      .limit(limit);

    // Oldest first, newest last — same as the WhatsApp app.
    const messages = recentDesc.reverse();

    // FIX: this used to write unreadCount:0 unconditionally on every call —
    // combined with the old 1.5s poll, that was a DB write roughly 40
    // times/minute per open chat, for every agent with a chat open, even
    // when there was nothing to clear. Only write when it's actually != 0.
    if (conversation.unreadCount) {
      // PERF: fire-and-forget — the reader doesn't need to wait for this write.
      WhatsAppConversation.updateOne({ _id: conversationId }, { $set: { unreadCount: 0 } })
        .catch((e) => console.warn("getMessages unread reset:", e.message));
      // Keep the object we're about to return in sync with the write above —
      // the original code left this stale (still showing the pre-clear
      // count) since `conversation` was read before the update.
      conversation.unreadCount = 0;
    }

    res.json({ success: true, messages, conversation, hasMore: recentDesc.length === limit });
  } catch (err) {
    console.error("getMessages error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/send
// ─────────────────────────────────────────────────────────────────────────────
const sendMessage = async (req, res, next) => {
  try {
    const { conversationId, text } = req.body;
    const { companyId, userId, role } = callerCtx(req);

    if (!text?.trim())
      return res.status(400).json({ error: "Message text is required" });

    const conversation = await WhatsAppConversation.findById(conversationId);
    if (!conversation)
      return res.status(404).json({ error: "Conversation not found" });

    const config = await WhatsAppConfig.findOne({
      company: companyId,
      isActive: true,
    });
    if (!config)
      return res
        .status(400)
        .json({ error: "WhatsApp is not configured for this company" });

    const now = new Date();
    const sessionOpen =
      conversation.sessionExpiresAt && conversation.sessionExpiresAt > now;
    if (!sessionOpen) {
      return res.status(400).json({
        error:
          "24-hour session window has expired. You must send a pre-approved template message to re-engage this customer.",
        code: "SESSION_EXPIRED",
      });
    }

    const provider = config.provider || "msg91";
    const authKey = config.msg91AuthKey;
    const senderNumber = normalizePhone(config.msg91IntegratedNumber);

    if (provider === "msg91" && (!authKey || !senderNumber)) {
      return res
        .status(500)
        .json({ error: "MSG91 credentials not configured." });
    }

    const recipientPhone = safeWaPhone(conversation.waPhone);

    let waMessageId;
    try {
      if (provider === "msg91") {
        const msg91Payload = {
          integrated_number: senderNumber,
          recipient_number: recipientPhone,
          content_type: "text",
          text: text.trim(),
        };
        const msg91Response = await axios.post(
          "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/",
          msg91Payload,
          {
            headers: {
              authkey: authKey,
              "Content-Type": "application/json",
              accept: "application/json",
            },
          },
        );
        waMessageId =
          msg91Response.data?.data?.message_uuid ||
          msg91Response.data?.data?.id ||
          msg91Response.data?.requestId ||
          `out_${Date.now()}_${crypto.randomUUID()}`;
      } else {
        const apiUrl = `https://graph.facebook.com/${config.graphApiVersion}/${config.phoneNumberId}/messages`;
        const metaResponse = await axios.post(
          apiUrl,
          {
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: recipientPhone,
            type: "text",
            text: { preview_url: false, body: text.trim() },
          },
          {
            headers: {
              Authorization: `Bearer ${config.accessToken}`,
              "Content-Type": "application/json",
            },
          },
        );
        waMessageId =
          metaResponse.data?.messages?.[0]?.id ||
          `out_${Date.now()}_${crypto.randomUUID()}`;
      }
    } catch (apiErr) {
      const { status, message } = describeWaApiError(apiErr, "sendMessage");
      return res.status(502).json({ error: message, providerStatus: status });
    }

    const savedMsg = await WhatsAppMessage.create({
      conversation: conversationId,
      direction: "outbound",
      body: text.trim(),
      messageType: "text",
      waMessageId,
      sentBy: userId,
      status: "sent",
      waTimestamp: new Date(),
    });

    // BUG FIX (the "green dot lies about session state" glitch): this used to
    // extend sessionExpiresAt by a fresh 24h every time an AGENT sent a
    // message. WhatsApp's actual 24-hour customer-service window is anchored
    // to the CUSTOMER's last inbound message — a business's own reply does
    // NOT extend it (elsewhere in this file, sendTemplate/start-conversation/
    // bulk-send all correctly leave sessionExpiresAt untouched for exactly
    // this reason — this function was the one place that didn't match that).
    // Extending it here made the UI show "open"/session-valid for a full new
    // 24h right after you replied, even when WhatsApp's real window (counted
    // from the customer's message) was about to expire or already had — so
    // the CRM would let you type a free-form message that WhatsApp itself
    // would then reject, with no warning beforehand.
    await WhatsAppConversation.findByIdAndUpdate(conversationId, {
      lastMessage: text.trim(),
      lastMessageAt: new Date(),
      status: "open",
      // sessionExpiresAt intentionally NOT changed — only an inbound
      // customer message may extend it (see msg91WebhookController.js).
    });

    const io = global._io;
    if (io) {
      const payload = {
        type: "wa_new_message",
        conversationId: conversationId.toString(),
        message: {
          _id: savedMsg._id.toString(),
          direction: "outbound",
          body: text.trim(),
          messageType: "text",
          waTimestamp: new Date(),
          status: "sent",
          sentBy: {
            _id: userId,
            name: req.admin?.name || req.user?.name || "Admin",
          },
        },
        waPhone: conversation.waPhone,
        companyId: companyId.toString(),
      };
      io.to(`wa_admin_${companyId.toString()}`).emit("wa_message", payload);
      io.to(`wa_agent_${conversation.assignedAgent?.toString()}`).emit(
        "wa_message",
        payload,
      );
      io.to(`wa_company_${companyId.toString()}`).emit("wa_message", payload);
    }

    res.json({ success: true, message: savedMsg });
  } catch (err) {
    console.error("sendMessage error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/send-template
// ─────────────────────────────────────────────────────────────────────────────
const sendTemplate = async (req, res, next) => {
  try {
    const {
      conversationId,
      templateName,
      languageCode = "en_US",
      components: reqComponents = [],
    } = req.body;
    const { companyId, userId } = callerCtx(req);

    const conversation = await WhatsAppConversation.findById(conversationId);
    if (!conversation)
      return res.status(404).json({ error: "Conversation not found" });

    const config = await WhatsAppConfig.findOne({
      company: companyId,
      isActive: true,
    });
    if (!config)
      return res.status(400).json({ error: "WhatsApp not configured" });

    const provider = config.provider || "msg91";
    const authKey = config.msg91AuthKey;
    const senderNumber = normalizePhone(config.msg91IntegratedNumber);
    const recipientPhone = safeWaPhone(conversation.waPhone);

    let waMessageId;
    try {
      if (provider === "msg91") {
        if (!authKey || !senderNumber)
          return res
            .status(500)
            .json({ error: "MSG91 credentials not configured." });
        const resolvedLangCode = languageCode || "en";
        const namespace = config.msg91Namespace || "";
        const brochureUrl = config.msg91BrochureUrl || "";

        const needsDocHdr = await templateHasDocHeader(companyId, templateName, TEMPLATES_WITH_DOC_HEADER);
        if (needsDocHdr && !brochureUrl) {
          return res.status(400).json({
            error:
              `Template "${templateName}" requires a document header, but no Brochure URL is configured ` +
              `for this company. Go to Communications → Integrations → WhatsApp and set the Brochure URL ` +
              `(a public PDF link), or use a template without a document header.`,
          });
        }

        let msg91Components = buildMsg91Components({
          templateName,
          brochureUrl,
          bodyParam: conversation.contactName,
          needsDocHdr,
        });
        if (
          reqComponents &&
          Array.isArray(reqComponents) &&
          reqComponents.length > 0
        )
          msg91Components = reqComponents;

        const requestPayload = {
          integrated_number: senderNumber,
          content_type: "template",
          payload: {
            messaging_product: "whatsapp",
            type: "template",
            template: {
              name: templateName,
              language: { code: resolvedLangCode, policy: "deterministic" },
              ...(namespace ? { namespace } : {}),
              to_and_components: [
                { to: [recipientPhone], components: msg91Components },
              ],
            },
          },
        };
        const msg91Response = await axios.post(
          "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/bulk/",
          requestPayload,
          { headers: { authkey: authKey, "Content-Type": "application/json" } },
        );
        waMessageId =
          msg91Response.data?.data?.[0]?.id ||
          msg91Response.data?.requestId ||
          `tmpl_${Date.now()}_${crypto.randomUUID()}`;
      } else {
        const apiUrl = `https://graph.facebook.com/${config.graphApiVersion}/${config.phoneNumberId}/messages`;
        const metaTmpl = {
          name: templateName,
          language: { code: languageCode },
        };
        if (reqComponents && reqComponents.length > 0)
          metaTmpl.components = reqComponents;
        const metaResponse = await axios.post(
          apiUrl,
          {
            messaging_product: "whatsapp",
            to: recipientPhone,
            type: "template",
            template: metaTmpl,
          },
          {
            headers: {
              Authorization: `Bearer ${config.accessToken}`,
              "Content-Type": "application/json",
            },
          },
        );
        waMessageId = metaResponse.data?.messages?.[0]?.id;
      }
    } catch (apiErr) {
      const { status, message } = describeWaApiError(apiErr, "sendTemplate");
      return res.status(502).json({ error: message, providerStatus: status });
    }

    const templatePreview = `[Template: ${templateName}]`;
    const savedMsg = await WhatsAppMessage.create({
      conversation: conversationId,
      direction: "outbound",
      body: templatePreview,
      messageType: "template",
      waMessageId,
      sentBy: userId,
      status: "sent",
      waTimestamp: new Date(),
      isTemplate: true,
      templateName,
    });

    await WhatsAppConversation.findByIdAndUpdate(conversationId, {
      lastMessage: templatePreview,
      lastMessageAt: new Date(),
      // A template send does NOT open WhatsApp's 24h window — only an inbound
      // reply from the customer does (handled in the webhook). Marking the
      // session "open" here previously tricked the UI into showing a text box
      // and let agents send free-form messages that WhatsApp silently rejects.
      status: "waiting", // waiting on the customer to reply
      // sessionExpiresAt intentionally NOT changed.
    });

    res.json({ success: true, message: savedMsg });
  } catch (err) {
    console.error("sendTemplate error:", err.message);
    next(err);
  }
};

const closeConversation = async (req, res, next) => {
  try {
    const { id } = req.params;
    const updated = await WhatsAppConversation.findByIdAndUpdate(
      id,
      { status: "closed" },
      { new: true },
    );
    res.json({ success: true, conversation: updated });
  } catch (err) {
    next(err);
  }
};

const deleteConversation = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { role } = callerCtx(req);
    if (role !== "admin")
      return res
        .status(403)
        .json({ error: "Only admins can delete conversations" });
    await WhatsAppMessage.deleteMany({ conversation: id });
    await WhatsAppConversation.findByIdAndDelete(id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

const saveConfig = async (req, res, next) => {
  try {
    const {
      provider = "msg91",
      msg91AuthKey,
      msg91IntegratedNumber,
      msg91Namespace,
      msg91BrochureUrl,
      phoneNumberId,
      accessToken,
      verifyToken,
      businessAccountId,
      graphApiVersion,
      phoneNumber,
      botWebhookUrl,
      botSecret,
      botMode,
    } = req.body;
    const { companyId } = callerCtx(req);

    if (
      provider !== "msg91" &&
      (!phoneNumberId || !accessToken || !verifyToken)
    ) {
      return res
        .status(400)
        .json({
          error:
            "phoneNumberId, accessToken and verifyToken are required for Meta provider",
        });
    }

    const updateData = {
      provider,
      phoneNumber: phoneNumber || "",
      isActive: true,
      company: companyId,
      ...(botWebhookUrl !== undefined && { botWebhookUrl: (botWebhookUrl || "").trim() }),
      ...(botMode       !== undefined && { botMode: botMode || "off" }),
      ...(botSecret?.trim()           && { botSecret: botSecret.trim() }),
    };
    if (provider === "msg91") {
      updateData.msg91AuthKey = msg91AuthKey || "";
      updateData.msg91IntegratedNumber = msg91IntegratedNumber || "";
      // Bug fix: these were collected by the config UI ("required for templates")
      // but never persisted, so the template payload always omitted the namespace.
      // Only overwrite when the field is actually sent, so partial saves don't wipe it.
      if (msg91Namespace !== undefined)
        updateData.msg91Namespace = (msg91Namespace || "").trim();
      if (msg91BrochureUrl !== undefined)
        updateData.msg91BrochureUrl = (msg91BrochureUrl || "").trim();
    } else {
      updateData.phoneNumberId = phoneNumberId || "";
      updateData.accessToken = accessToken || "";
      updateData.verifyToken = verifyToken || "";
      updateData.businessAccountId = businessAccountId || "";
      updateData.graphApiVersion = graphApiVersion || "v21.0";
    }

    const config = await WhatsAppConfig.findOneAndUpdate(
      { company: companyId },
      updateData,
      { upsert: true, new: true },
    );
    const safeConfig = { ...config.toObject() };
    if (safeConfig.msg91AuthKey) safeConfig.msg91AuthKey = "***hidden***";
    if (safeConfig.accessToken) safeConfig.accessToken = "***hidden***";
    res.json({ success: true, config: safeConfig });
  } catch (err) {
    next(err);
  }
};

const getConfig = async (req, res, next) => {
  try {
    const { companyId } = callerCtx(req);
    const config = await WhatsAppConfig.findOne({ company: companyId });
    if (!config) return res.json({ configured: false });

    const provider = config.provider || "msg91";
    res.json({
      configured: true,
      provider,
      phoneNumber: config.phoneNumber,
      isActive: config.isActive,
      msg91Configured: !!(config.msg91AuthKey && config.msg91IntegratedNumber),
      msg91IntegratedNumber: config.msg91IntegratedNumber || "",
      msg91Namespace: config.msg91Namespace || "",
      msg91BrochureUrl: config.msg91BrochureUrl || "",
      ...(provider === "meta" && {
        phoneNumberId: config.phoneNumberId,
        businessAccountId: config.businessAccountId,
        graphApiVersion: config.graphApiVersion,
      }),
      botWebhookUrl: config.botWebhookUrl || "",
      botMode:       config.botMode       || "off",
      botConfigured: !!(config.botWebhookUrl && config.botMode && config.botMode !== "off"),
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/start-conversation
// Uses dual-phone lookup to find existing lead
// ─────────────────────────────────────────────────────────────────────────────
const startConversation = async (req, res, next) => {
  try {
    const {
      phone,
      contactName = "",
      templateName,
      languageCode = "en_US",
      components = [],
    } = req.body;

    const isAdmin = !!req.admin;
    const companyId = isAdmin
      ? req.admin.company?._id || req.admin.company
      : req.user.company;
    const userId = isAdmin ? null : req.user._id;

    if (!phone?.trim())
      return res.status(400).json({ error: "Phone number is required" });
    const cleanPhone = normalizePhone(phone);
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Invalid phone number." });
    }
    if (!templateName?.trim()) {
      return res
        .status(400)
        .json({
          error: "A pre-approved template name is required.",
          code: "TEMPLATE_REQUIRED",
        });
    }

    const config = await WhatsAppConfig.findOne({
      company: companyId,
      isActive: true,
    });
    if (!config)
      return res
        .status(400)
        .json({ error: "WhatsApp is not configured for this company" });

    const provider = config.provider || "msg91";
    const authKey = config.msg91AuthKey;
    const senderNumber = normalizePhone(config.msg91IntegratedNumber);
    if (provider === "msg91" && (!authKey || !senderNumber)) {
      return res.status(500).json({ error: "MSG91 credentials missing" });
    }

    // ── Dual-phone lead lookup ────────────────────────────────────────────────
    const lead = await findLeadByPhoneDual(cleanPhone, companyId);

    let waMessageId;
    try {
      if (provider === "msg91") {
        const resolvedLangCode = languageCode || "en";
        const namespace = config.msg91Namespace || "";
        const brochureUrl = config.msg91BrochureUrl || "";

        const needsDocHdr = await templateHasDocHeader(companyId, templateName, TEMPLATES_WITH_DOC_HEADER);
        if (needsDocHdr && !brochureUrl) {
          return res.status(400).json({
            error:
              `Template "${templateName}" requires a document header, but no Brochure URL is configured ` +
              `for this company. Go to Communications → Integrations → WhatsApp and set the Brochure URL ` +
              `(a public PDF link), or use a template without a document header.`,
          });
        }

        let msg91Components = buildMsg91Components({
          templateName,
          brochureUrl,
          bodyParam: contactName?.trim() ? contactName : lead?.name,
          needsDocHdr,
        });
        if (components && Array.isArray(components) && components.length > 0)
          msg91Components = components;

        const requestPayload = {
          integrated_number: senderNumber,
          content_type: "template",
          payload: {
            messaging_product: "whatsapp",
            type: "template",
            template: {
              name: templateName.trim(),
              language: { code: resolvedLangCode, policy: "deterministic" },
              ...(namespace ? { namespace } : {}),
              to_and_components: [
                { to: [cleanPhone], components: msg91Components },
              ],
            },
          },
        };
        const msg91Response = await axios.post(
          "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/bulk/",
          requestPayload,
          { headers: { authkey: authKey, "Content-Type": "application/json" } },
        );
        waMessageId =
          msg91Response.data?.data?.[0]?.id ||
          msg91Response.data?.requestId ||
          `tmpl_${Date.now()}_${crypto.randomUUID()}`;
      } else {
        const apiUrl = `https://graph.facebook.com/${config.graphApiVersion}/${config.phoneNumberId}/messages`;
        const metaPayload = {
          messaging_product: "whatsapp",
          to: cleanPhone,
          type: "template",
          template: {
            name: templateName.trim(),
            language: { code: languageCode },
          },
        };
        if (components && components.length > 0)
          metaPayload.template.components = components;
        const metaResponse = await axios.post(apiUrl, metaPayload, {
          headers: {
            Authorization: `Bearer ${config.accessToken}`,
            "Content-Type": "application/json",
          },
        });
        waMessageId =
          metaResponse.data?.messages?.[0]?.id ||
          `tmpl_${Date.now()}_${crypto.randomUUID()}`;
      }
    } catch (apiErr) {
      const { status, message } = describeWaApiError(apiErr, "startConversation");
      return res.status(502).json({ error: message, providerStatus: status });
    }

    // resolveCanonicalConversation() matches by lead ref AND phone, and merges
    // any duplicates it finds — so starting a template chat here always lands
    // on the same conversation record the inbound webhook uses, instead of
    // risking a second, near-empty record for this lead.
    let conversation = await resolveCanonicalConversation({
      leadId: lead?._id || null,
      phoneVariants: [cleanPhone],
      companyId,
    });

    if (!conversation) {
      conversation = await WhatsAppConversation.create({
        waPhone: cleanPhone,
        contactName: contactName.trim() || lead?.name || "",
        company: companyId,
        assignedAgent: userId,
        lead: lead?._id || null,
        // Starting a conversation with a template does NOT open WhatsApp's 24h
        // window — only the customer's reply does. Leave the session closed so
        // the UI keeps the template/Re-engage flow until they respond.
        status: "waiting",
        lastMessage: "",
        lastMessageAt: new Date(),
        // sessionExpiresAt intentionally left unset (session not open yet).
      });
    } else {
      const patch = {};
      if (!conversation.lead && lead?._id) patch.lead = lead._id;
      if (!conversation.assignedAgent && userId) patch.assignedAgent = userId;
      if (Object.keys(patch).length) {
        await WhatsAppConversation.findByIdAndUpdate(conversation._id, patch);
        const convPlain =
          typeof conversation.toObject === "function"
            ? conversation.toObject()
            : conversation;
        conversation = Object.assign({}, convPlain, patch);
      }
    }

    const templatePreview = `[Template: ${templateName}]`;
    const savedMsg = await WhatsAppMessage.create({
      conversation: conversation._id,
      direction: "outbound",
      body: templatePreview,
      messageType: "template",
      waMessageId,
      sentBy: userId,
      status: "sent",
      waTimestamp: new Date(),
      isTemplate: true,
      templateName: templateName.trim(),
    });

    await WhatsAppConversation.findByIdAndUpdate(conversation._id, {
      lastMessage: templatePreview,
      lastMessageAt: new Date(),
      // Template send does not open the 24h window — wait for the customer reply.
      status: "waiting",
      // sessionExpiresAt intentionally NOT changed.
    });

    const io = global._io;
    if (io) {
      const populatedConv = await WhatsAppConversation.findById(
        conversation._id,
      )
        .populate("lead", "name mobile email status")
        .populate("assignedAgent", "name email");
      const convPayload = { conversation: populatedConv };
      io.to(`wa_admin_${companyId.toString()}`).emit("wa_new_conversation", convPayload);
      if (userId)
        io.to(`wa_agent_${userId}`).emit("wa_new_conversation", convPayload);
      io.to(`wa_company_${companyId.toString()}`).emit(
        "wa_new_conversation",
        convPayload,
      );

      const msgPayload = {
        type: "wa_new_message",
        conversationId: conversation._id.toString(),
        message: {
          _id: savedMsg._id.toString(),
          direction: "outbound",
          body: templatePreview,
          messageType: "template",
          waTimestamp: new Date(),
          status: "sent",
          sentBy: {
            _id: userId,
            name: req.admin?.name || req.user?.name || "Agent",
          },
        },
        waPhone: cleanPhone,
        companyId: companyId.toString(),
        assignedAgent: userId?.toString(),
      };
      io.to(`wa_admin_${companyId.toString()}`).emit("wa_message", msgPayload);
      if (userId) io.to(`wa_agent_${userId}`).emit("wa_message", msgPayload);
      io.to(`wa_company_${companyId.toString()}`).emit(
        "wa_message",
        msgPayload,
      );
    }

    res.json({ success: true, conversation, message: savedMsg });
  } catch (err) {
    console.error("startConversation error:", err.message);
    next(err);
  }
};

const _sendTemplateToPhone = async ({
  cleanPhone,
  templateName,
  languageCode,
  config,
  authKey,
  senderNumber,
  contactName = "",
}) => {
  const provider = config.provider || "msg91";
  if (provider === "msg91") {
    const namespace = config.msg91Namespace || "";
    const brochureUrl = config.msg91BrochureUrl || process.env.DEFAULT_BROCHURE_URL || "";
    const needsDocHdr = await templateHasDocHeader(config.company, templateName, TEMPLATES_WITH_DOC_HEADER);
    if (needsDocHdr && !brochureUrl) {
      // Fail loudly here instead of letting WhatsApp reject it with
      // "header: Format mismatch, expected DOCUMENT, received UNKNOWN".
      throw new Error(
        `Template "${templateName}" has a document header but no Brochure URL is configured. ` +
        `Set it in Communications → Integrations → WhatsApp.`
      );
    }
    const msg91Components = buildMsg91Components({
      templateName,
      brochureUrl,
      bodyParam: contactName,
      needsDocHdr,
    });
    const resp = await axios.post(
      "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/bulk/",
      {
        integrated_number: senderNumber,
        content_type: "template",
        payload: {
          messaging_product: "whatsapp",
          type: "template",
          template: {
            name: templateName.trim(),
            language: { code: languageCode || "en", policy: "deterministic" },
            ...(namespace ? { namespace } : {}),
            to_and_components: [
              { to: [cleanPhone], components: msg91Components },
            ],
          },
        },
      },
      { headers: { authkey: authKey, "Content-Type": "application/json" } },
    );
    return (
      resp.data?.data?.[0]?.id ||
      resp.data?.requestId ||
      `bulk_${Date.now()}_${crypto.randomUUID()}`
    );
  } else {
    const apiUrl = `https://graph.facebook.com/${config.graphApiVersion}/${config.phoneNumberId}/messages`;
    const resp = await axios.post(
      apiUrl,
      {
        messaging_product: "whatsapp",
        to: cleanPhone,
        type: "template",
        template: {
          name: templateName.trim(),
          language: { code: languageCode },
        },
      },
      {
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          "Content-Type": "application/json",
        },
      },
    );
    return (
      resp.data?.messages?.[0]?.id ||
      `bulk_${Date.now()}_${crypto.randomUUID()}`
    );
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// _logWaSendBatch — writes one WhatsAppSendLog row per result, in a single
// insertMany. Used by every bulk-send path (admin blast, CSV blast, employee
// blast) so "what did we send" has one shared, queryable source of truth
// instead of each result only ever existing in the HTTP response.
// Fire-and-forget — a logging failure must never fail the actual send response.
// ─────────────────────────────────────────────────────────────────────────────
async function _logWaSendBatch({ companyId, channel, templateName, languageCode, sentByAdmin, sentByUser, sentByName, campaign, results }) {
  try {
    if (!results?.length) return;
    // Resolve the template's real body text once for the whole batch, then
    // substitute each recipient's own name — so "what did we send" shows the
    // actual message, not just the template's internal name.
    const bodyText = await _resolveBatchBodyText(companyId, templateName);
    const docs = results.map((r) => ({
      company: companyId,
      lead: r.leadId || null,
      phone: r.phone || "",
      name: r.name || "",
      templateName,
      languageCode,
      content: bodyText
        ? substitute(bodyText, { 1: r.name || "" })
        : (r.status === "sent" ? `Message sent to ${r.name || "the lead"} (template: ${templateName})` : ""),
      channel,
      status: r.status === "sent" ? "sent" : r.status === "skipped" ? "skipped" : "failed",
      reason: r.reason || "",
      sentByAdmin: sentByAdmin || null,
      sentByUser: sentByUser || null,
      sentByName: sentByName || "",
      campaign: campaign || "",
    }));
    await WhatsAppSendLog.insertMany(docs, { ordered: false });
  } catch (err) {
    console.error("_logWaSendBatch error:", err.message);
  }
}

const _saveConversationAndMessage = async ({
  cleanPhone,
  contactName,
  companyId,
  userId,
  leadId,
  templateName,
  waMessageId,
  content, // optional: real rendered template text, when resolvable
}) => {
  // Prefer the real rendered content (so the conversation thread shows what
  // was actually said) — fall back to the old "[Template: name]" placeholder
  // when the template body isn't cached yet.
  const templatePreview = content || `[Template: ${templateName}]`;
  let conversation = await resolveCanonicalConversation({
    leadId: leadId || null,
    phoneVariants: [cleanPhone],
    companyId,
  });
  if (!conversation) {
    conversation = await WhatsAppConversation.create({
      waPhone: cleanPhone,
      contactName: contactName || "",
      company: companyId,
      assignedAgent: userId,
      lead: leadId || null,
      // Template send does not open WhatsApp's 24h window — only the customer's
      // reply does. Keep the session closed so free-form text stays disabled.
      status: "waiting",
      lastMessage: templatePreview,
      lastMessageAt: new Date(),
      // sessionExpiresAt intentionally left unset.
    });
  } else {
    await WhatsAppConversation.findByIdAndUpdate(conversation._id, {
      // sessionExpiresAt intentionally NOT changed by a template send.
      status: "waiting",
      lastMessage: templatePreview,
      lastMessageAt: new Date(),
    });
  }
  await WhatsAppMessage.create({
    conversation: conversation._id,
    direction: "outbound",
    body: templatePreview,
    messageType: "template",
    waMessageId,
    sentBy: userId,
    status: "sent",
    waTimestamp: new Date(),
    isTemplate: true,
    templateName: templateName.trim(),
  });
  return conversation;
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/bulk-send
// ─────────────────────────────────────────────────────────────────────────────
// ── GET /api/whatsapp/templates — list cached MSG91 templates ─────────────────
// Same cache (WhatsAppTemplate) the nurture module uses, but exposed here
// gated by the "whatsappBlast" feature instead of "leadNurtureSequence" — a
// company can have Blast enabled without Nurture, and previously had no way
// to sync/list templates for it at all.
const listWhatsAppTemplates = async (req, res, next) => {
  try {
    const { companyId } = callerCtx(req);
    if (!companyId) return res.status(400).json({ error: "Company not resolved from token" });

    const templates = await WhatsAppTemplate.find({ company: companyId })
      .select("name language category status rawStatusField bodyVariableCount lastSyncedAt")
      .sort({ name: 1 })
      .limit(3000)
      .lean();

    res.json({
      success: true,
      templates,
      lastSyncedAt: templates[0]?.lastSyncedAt || null,
    });
  } catch (err) {
    console.error("[whatsappChatController.listWhatsAppTemplates]", err.message);
    next(err);
  }
};

// ── POST /api/whatsapp/templates/sync — pull the latest templates from MSG91 ──
const syncWhatsAppTemplates = async (req, res) => {
  try {
    const { companyId } = callerCtx(req);
    if (!companyId) return res.status(400).json({ error: "Company not resolved from token" });

    const result = await syncTemplatesForCompany(companyId);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[whatsappChatController.syncWhatsAppTemplates]", err.message);
    // Message includes which MSG91 endpoints were tried — useful to forward
    // to MSG91 support if none worked.
    res.status(502).json({ success: false, error: err.message });
  }
};

// ── GET /api/whatsapp/leads/sources — distinct Lead.source values ────────────
// Powers the Blast screen's "Source" filter dropdown with real values instead
// of a guessed/hardcoded list.
const listLeadSources = async (req, res, next) => {
  try {
    const { companyId } = callerCtx(req);
    if (!companyId) return res.status(400).json({ error: "Company not resolved from token" });

    const sources = await Lead.distinct("source", {
      company: companyId,
      source: { $nin: [null, ""] },
    });
    res.json({ success: true, sources: (sources || []).filter(Boolean).sort() });
  } catch (err) {
    console.error("[whatsappChatController.listLeadSources]", err.message);
    next(err);
  }
};

const bulkSendToLeads = async (req, res, next) => {
  try {
    const { templateName, languageCode = "en_US", campaign, filter: blastFilter } = req.body;
    const { companyId, userId } = callerCtx(req);

    if (!templateName?.trim())
      return res.status(400).json({ error: "templateName is required" });

    const config = await WhatsAppConfig.findOne({
      company: companyId,
      isActive: true,
    });
    if (!config)
      return res
        .status(400)
        .json({ error: "WhatsApp is not configured for this company" });

    const authKey = config.msg91AuthKey;
    const senderNumber = normalizePhone(config.msg91IntegratedNumber);
    if (!authKey || !senderNumber)
      return res.status(500).json({ error: "MSG91 credentials missing" });

    const filter = { company: companyId, mobile: { $exists: true, $ne: "" } };
    if (campaign && campaign.trim()) filter.campaign = campaign.trim();

    // Apply optional blast filters (status, source, date range)
    if (blastFilter) {
      if (blastFilter.status) filter.status = blastFilter.status;
      // FIX: this used to overwrite filter.campaign with blastFilter.source,
      // meaning "filter by source" silently never worked — it just clobbered
      // any campaign filter instead. Lead.source is a real, distinct field
      // ("Web Form", "Excel Import", Meta/Google ad names, etc.) separate
      // from Lead.campaign, so it needs its own filter key.
      if (blastFilter.source) filter.source = blastFilter.source;
      if (blastFilter.dateFrom || blastFilter.dateTo) {
        filter.createdAt = {};
        if (blastFilter.dateFrom) filter.createdAt.$gte = new Date(blastFilter.dateFrom);
        if (blastFilter.dateTo) {
          const end = new Date(blastFilter.dateTo);
          end.setHours(23, 59, 59, 999);
          filter.createdAt.$lte = end;
        }
      }
    }

    const leads = await Lead.find(filter).lean();
    if (leads.length === 0)
      return res.json({
        success: true,
        sent: 0,
        failed: 0,
        total: 0,
        results: [],
      });

    const results = [];
    let sent = 0,
      failed = 0;

    // Resolve the template's real body text ONCE for the whole blast, then
    // substitute each lead's own name — avoids a DB lookup per recipient.
    const bulkBodyText = await _resolveBatchBodyText(companyId, templateName);

    for (const lead of leads) {
      const cleanPhone = normalizePhone(lead.mobile);
      if (cleanPhone.length < 10) {
        results.push({
          leadId: lead._id,
          name: lead.name,
          phone: lead.mobile,
          status: "skipped",
          reason: "Invalid phone number",
        });
        failed++;
        continue;
      }
      try {
        const waMessageId = await _sendTemplateToPhone({
          cleanPhone,
          templateName,
          languageCode,
          config,
          authKey,
          senderNumber,
          contactName: lead.name,
        });
        await _saveConversationAndMessage({
          cleanPhone,
          contactName: lead.name,
          companyId,
          userId,
          leadId: lead._id,
          templateName,
          waMessageId,
          content: bulkBodyText ? substitute(bulkBodyText, { 1: lead.name || "" }) : "",
        });
        results.push({
          leadId: lead._id,
          name: lead.name,
          phone: cleanPhone,
          status: "sent",
        });
        sent++;
      } catch (err) {
        const errMsg = err.response?.data?.message || err.message;
        results.push({
          leadId: lead._id,
          name: lead.name,
          phone: cleanPhone,
          status: "failed",
          reason: errMsg,
        });
        failed++;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    // Persist a queryable record of this blast — previously `results` only
    // ever lived in this HTTP response and vanished once the modal closed.
    _logWaSendBatch({
      companyId,
      channel: "blast",
      templateName,
      languageCode,
      sentByAdmin: userId,
      sentByName: req.admin?.name || "",
      campaign: campaign || "",
      results,
    });

    res.json({ success: true, sent, failed, total: leads.length, results });
  } catch (err) {
    console.error("bulkSendToLeads error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/bulk-send-csv
// Uses dual-phone lookup to match recipients to existing leads
// ─────────────────────────────────────────────────────────────────────────────
const bulkSendCSV = async (req, res, next) => {
  try {
    const { recipients, templateName, languageCode = "en_US" } = req.body;
    const { companyId, userId } = callerCtx(req);

    if (!templateName?.trim())
      return res.status(400).json({ error: "templateName is required" });
    if (!Array.isArray(recipients) || recipients.length === 0)
      return res.status(400).json({ error: "recipients array is required" });

    const config = await WhatsAppConfig.findOne({
      company: companyId,
      isActive: true,
    });
    if (!config)
      return res.status(400).json({ error: "WhatsApp is not configured" });

    const authKey = config.msg91AuthKey;
    const senderNumber = normalizePhone(config.msg91IntegratedNumber);
    if (!authKey || !senderNumber)
      return res.status(500).json({ error: "MSG91 credentials missing" });

    const results = [];
    let sent = 0,
      failed = 0;

    // Resolve the template's real body text ONCE for the whole CSV batch.
    const csvBodyText = await _resolveBatchBodyText(companyId, templateName);

    for (const recipient of recipients) {
      const cleanPhone = normalizePhone(recipient.phone);
      const contactName = recipient.name || "";
      if (cleanPhone.length < 10) {
        results.push({
          name: contactName,
          phone: recipient.phone,
          status: "skipped",
          reason: "Invalid phone number",
        });
        failed++;
        continue;
      }
      try {
        const waMessageId = await _sendTemplateToPhone({
          cleanPhone,
          templateName,
          languageCode,
          config,
          authKey,
          senderNumber,
          contactName,
        });
        // Dual-phone lead lookup for CSV sends
        const lead = await findLeadByPhoneDual(cleanPhone, companyId);
        await _saveConversationAndMessage({
          cleanPhone,
          contactName,
          companyId,
          userId,
          leadId: lead?._id || null,
          templateName,
          waMessageId,
          content: csvBodyText ? substitute(csvBodyText, { 1: contactName || "" }) : "",
        });
        results.push({ name: contactName, phone: cleanPhone, status: "sent" });
        sent++;
      } catch (err) {
        const errMsg = err.response?.data?.message || err.message;
        results.push({
          name: contactName,
          phone: cleanPhone,
          status: "failed",
          reason: errMsg,
        });
        failed++;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    _logWaSendBatch({
      companyId,
      channel: "blast-csv",
      templateName,
      languageCode,
      sentByAdmin: userId,
      sentByName: req.admin?.name || "",
      results,
    });

    res.json({
      success: true,
      sent,
      failed,
      total: recipients.length,
      results,
    });
  } catch (err) {
    console.error("bulkSendCSV error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/whatsapp/leads
// Returns leads with both primary and secondary phone info
// ─────────────────────────────────────────────────────────────────────────────
const getLeadsForWhatsApp = async (req, res, next) => {
  try {
    const isAdmin = !!req.admin;
    const companyId = isAdmin
      ? req.admin.company?._id || req.admin.company
      : req.user.company;

    const filter = { company: companyId, mobile: { $exists: true, $ne: "" } };
    if (!isAdmin) filter.user = req.user._id;

    // Opt-in pagination (?page=&limit=) + optional ?search= on name/phone.
    if (req.query.search && String(req.query.search).trim()) {
      const rx = new RegExp(String(req.query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ name: rx }, { mobile: rx }, { secondaryPhone: rx }, { email: rx }];
    }
    const pg = readPagination(req, { defaultLimit: 100, maxLimit: 500 });
    const [leads, total] = await Promise.all([
      applyPage(Lead.find(filter).sort({ createdAt: -1 }), pg)
        .select(
          "name mobile primaryPhone secondaryPhone email status source campaign date createdAt user",
        )
        .populate("user", "name")
        .lean(),
      pg.enabled ? Lead.countDocuments(filter) : null,
    ]);

    // Build phone list including secondaryPhone for conversation lookup
    const phones = leads.flatMap((l) => {
      const out = [];
      const p = (l.mobile || "").replace(/\D/g, "");
      if (p) out.push(p);
      const s = (l.secondaryPhone || "").replace(/\D/g, "");
      if (s) out.push(s);
      return out;
    });

    // waPhone is now encrypted at rest with a random IV, so the $in lookup
    // must go through waPhoneHash (deterministic HMAC of the same plaintext)
    // instead of direct equality — see models/WhatsAppConversation.js. waPhone
    // is still selected below (decrypted automatically on read) since the
    // grouping-by-phone logic right after this needs the plaintext value.
    const existingConvs = await WhatsAppConversation.find({
      company: companyId,
      waPhoneHash: { $in: phones.map(hmac) },
    })
      .select("waPhone _id status")
      .lean();

    const convByPhone = {};
    for (const c of existingConvs) convByPhone[c.waPhone] = c;

    const result = leads.map((l) => {
      const cleanPhone = normalizePhone(l.mobile);
      const existingConv = convByPhone[cleanPhone] || null;
      return {
        ...l,
        cleanPhone,
        existingConversationId: existingConv?._id || null,
        existingConversationStatus: existingConv?.status || null,
      };
    });

    return sendObject(res, { success: true, leads: result }, pg, total);
  } catch (err) {
    console.error("getLeadsForWhatsApp error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/whatsapp/conversation-by-lead/:leadId
// ─────────────────────────────────────────────────────────────────────────────
const getConversationByLead = async (req, res, next) => {
  try {
    const { leadId } = req.params;
    const { companyId, userId, role } = callerCtx(req);

    const lead = await Lead.findOne({ _id: leadId, company: companyId }).lean();
    if (!lead) return res.status(404).json({ error: "Lead not found" });

    if (role !== "admin" && role !== "super_admin") {
      if (lead.user?.toString() !== userId) {
        return res
          .status(403)
          .json({ error: "This lead is not assigned to you" });
      }
    }

    // Build all phone variants to search — both primary and secondary
    const primaryDigits = normalizePhone(
      lead.mobile || lead.primaryPhone || "",
    );
    const secondaryDigits = lead.secondaryPhone
      ? normalizePhone(lead.secondaryPhone)
      : null;
    const lastTen = primaryDigits?.slice(-10) || "";

    const phoneVariants = [
      ...(primaryDigits ? [primaryDigits, `+${primaryDigits}`, lastTen] : []),
      ...(secondaryDigits
        ? [secondaryDigits, `+${secondaryDigits}`, secondaryDigits?.slice(-10)]
        : []),
    ].filter(Boolean);

    // ── Resolve to a SINGLE canonical conversation ────────────────────────────
    // Previously this endpoint just picked whichever matching record had the
    // most recent lastMessageAt, which meant a near-empty duplicate (created by
    // a manual template send) could "win" over the real conversation holding
    // the lead's actual WhatsApp history — showing the employee an empty chat
    // with a stale "session expired" banner even though the lead had just
    // replied on the OTHER record. resolveCanonicalConversation() finds every
    // matching record (by lead ref OR phone) and merges them into one, keeping
    // every message and the freshest sessionExpiresAt — so this self-heals any
    // duplicates that already exist instead of just papering over them.
    let conversation = await resolveCanonicalConversation({
      leadId,
      phoneVariants,
      companyId,
    });
    if (!conversation) return res.json({ success: true, conversation: null });

    const patch = {};
    const leadOwnerId = lead.user ? lead.user.toString() : null;
    const currentAgent = conversation.assignedAgent?.toString() || null;
    if (leadOwnerId && currentAgent !== leadOwnerId) {
      patch.assignedAgent = leadOwnerId;
    } else if (!conversation.assignedAgent && userId) {
      patch.assignedAgent = userId;
    }

    // Opening the chat marks it read → clear the persistent unread badge.
    // This is the ONLY thing that clears it; the notification bell's "Clear all"
    // is purely local to the bell and never touches these counts.
    if ((conversation.unreadCount || 0) > 0) {
      patch.unreadCount = 0;
    }

    if (Object.keys(patch).length) {
      await WhatsAppConversation.findByIdAndUpdate(conversation._id, patch);
      conversation = { ...conversation.toObject(), ...patch };
    }

    res.json({ success: true, conversation });
  } catch (err) {
    console.error("getConversationByLead error:", err.message);
    next(err);
  }
};

const employeeBulkSend = async (req, res, next) => {
  try {
    const { templateName, languageCode = "en_US" } = req.body;
    // FIX: this was destructuring `{ _id, company }` off callerCtx's return
    // value, but callerCtx returns `{ companyId, userId, role }` — neither
    // `_id` nor `company` exist on it, so both ended up undefined here. With
    // companyId undefined, every query below silently dropped its company
    // filter (Mongoose ignores undefined query values), so this endpoint
    // could pick ANY company's WhatsApp config and blast EVERY company's
    // leads with a mobile number — a cross-tenant leak. See callerCtx's
    // comment above for the matching fallback fix.
    const { companyId, userId } = callerCtx(req);

    if (!templateName?.trim())
      return res.status(400).json({ error: "templateName is required" });

    const config = await WhatsAppConfig.findOne({
      company: companyId,
      isActive: true,
    });
    if (!config)
      return res
        .status(400)
        .json({
          error:
            "WhatsApp is not configured for this company. Ask your admin to set it up.",
        });

    const authKey = config.msg91AuthKey;
    const senderNumber = normalizePhone(config.msg91IntegratedNumber);
    if (!authKey || !senderNumber)
      return res
        .status(500)
        .json({ error: "MSG91 credentials missing in company config" });

    const leads = await Lead.find({
      company: companyId,
      user: userId,
      mobile: { $exists: true, $ne: "" },
    }).lean();
    if (leads.length === 0)
      return res.json({
        success: true,
        sent: 0,
        failed: 0,
        total: 0,
        results: [],
      });

    const results = [];
    let sent = 0,
      failed = 0;

    // Resolve the template's real body text ONCE for the whole employee blast.
    const empBodyText = await _resolveBatchBodyText(companyId, templateName);

    for (const lead of leads) {
      const cleanPhone = normalizePhone(lead.mobile);
      if (cleanPhone.length < 10) {
        results.push({
          leadId: lead._id,
          name: lead.name,
          phone: lead.mobile,
          status: "skipped",
          reason: "Invalid phone number",
        });
        failed++;
        continue;
      }
      try {
        const waMessageId = await _sendTemplateToPhone({
          cleanPhone,
          templateName,
          languageCode,
          config,
          authKey,
          senderNumber,
          contactName: lead.name,
        });
        await _saveConversationAndMessage({
          cleanPhone,
          contactName: lead.name,
          companyId,
          userId,
          leadId: lead._id,
          templateName,
          waMessageId,
          content: empBodyText ? substitute(empBodyText, { 1: lead.name || "" }) : "",
        });
        results.push({
          leadId: lead._id,
          name: lead.name,
          phone: cleanPhone,
          status: "sent",
        });
        sent++;
      } catch (err) {
        const errMsg = err.response?.data?.message || err.message;
        results.push({
          leadId: lead._id,
          name: lead.name,
          phone: cleanPhone,
          status: "failed",
          reason: errMsg,
        });
        failed++;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    _logWaSendBatch({
      companyId,
      channel: "employee-blast",
      templateName,
      languageCode,
      sentByUser: userId,
      sentByName: req.user?.name || "",
      results,
    });

    res.json({ success: true, sent, failed, total: leads.length, results });
  } catch (err) {
    console.error("employeeBulkSend error:", err.message);
    next(err);
  }
};

// ── Caller context (role-safe) ───────────────────────────────────────────────
// protectAny populates req.user for employees and admins, but for super_admin
// it returns early having set only req.admin / req.callerCompany. Destructuring
// req.user therefore threw "Cannot destructure property 'companyId' of
// 'req.user'" for super admins. Read the context defensively so every role
// works regardless of which property the middleware happened to set.
function callerCtx(req) {
  const u = req.user || {};
  const adminCompany = req.admin && (req.admin.company?._id || req.admin.company);
  return {
    // FIX: routes using the plain `protect` middleware (e.g. /employee-bulk-send)
    // set req.user to the RAW Mongoose User document — it has `.company`, not
    // `.companyId`. Only `protectAny` normalizes it to `.companyId`. Without
    // this fallback, companyId silently resolved to null for those routes,
    // which meant queries like `Lead.find({ company: companyId, ... })` had
    // the company filter silently dropped by Mongoose — matching leads
    // across EVERY company instead of just the caller's own. Same for
    // WhatsAppConfig.findOne({ company: companyId }), which would return
    // whichever company's config Mongo happened to return first.
    companyId: u.companyId || u.company?._id || u.company || req.callerCompany || adminCompany || null,
    userId:    u.userId || u.id || u._id || (req.admin && req.admin._id) || null,
    role:      u.role || (req.admin && req.admin.role) || "user",
  };
}

// ── Unread inbound-message counts for the lead list badges ───────────────────
// Returns the PERSISTENT per-conversation unreadCount (incremented by the MSG91
// inbound webhook, cleared only when the agent opens that lead's chat) so the
// red badge in Communications survives page reloads and is completely
// independent of the notification bell's local "Clear all".
//
// Returned as two maps so the UI can match either way:
//   byLead  → { "<leadId>": 3 }
//   byPhone → { "<last10digits>": 3 }   (covers convs not yet linked to a lead)
const _myLeadIdsCache = new Map(); // "company:user" → { ids, exp }
const getUnreadCounts = async (req, res, next) => {
  try {
    const { companyId, userId, role } = callerCtx(req);
    if (!companyId) return res.json({ success: true, byLead: {}, byPhone: {} });
    const isAdmin = role === "admin" || role === "super_admin";

    // FEATURE: this endpoint used to only fetch conversations WITH an unread
    // count (unreadCount > 0), because it existed purely to drive the red
    // badge. The employee Communications list also needs, for EVERY lead
    // (read or not): when the last activity happened (so the list can sort by
    // recency instead of only pinning unread ones) and a short preview of
    // what was last sent (so an agent can see at a glance whether a template
    // already went to this lead before deciding to re-engage). Both of those
    // already live on the conversation document (lastMessage/lastMessageAt),
    // so this is one extra field on an already-cheap, already-scoped query —
    // not a second round-trip.
    const scopeQuery = { company: companyId };
    if (!isAdmin) {
      // Employees only see counts for their own leads / conversations.
      // PERF: this endpoint is polled every minute by every open screen; the
      // employee's lead-id list is cached for 60s instead of re-read each time.
      const ck = String(companyId) + ":" + String(userId);
      const hit = _myLeadIdsCache.get(ck);
      let leadIds;
      if (hit && hit.exp > Date.now()) leadIds = hit.ids;
      else {
        const myLeads = await Lead.find({ company: companyId, user: userId }).select("_id").lean();
        leadIds = myLeads.map((l) => l._id);
        if (_myLeadIdsCache.size > 5000) _myLeadIdsCache.clear();
        _myLeadIdsCache.set(ck, { ids: leadIds, exp: Date.now() + 60 * 1000 });
      }
      scopeQuery.$or = [{ assignedAgent: userId }, { lead: { $in: leadIds } }];
    }

    const convs = await WhatsAppConversation.find(scopeQuery)
      .select("lead waPhone unreadCount lastMessage lastMessageAt")
      .lean();

    const byLead = {};
    const byPhone = {};
    // NEW — additive, does not change byLead/byPhone shape or meaning, so the
    // mobile app and admin panel (which also call this endpoint) are unaffected.
    const lastMessageAtByLead   = {};
    const lastMessageAtByPhone  = {};
    const lastMessagePreviewByLead  = {};
    const lastMessagePreviewByPhone = {};

    for (const c of convs) {
      const n = c.unreadCount || 0;
      if (n > 0) {
        if (c.lead) {
          const k = String(c.lead);
          byLead[k] = (byLead[k] || 0) + n;
        }
        const last10ForBadge = String(c.waPhone || "").replace(/\D/g, "").slice(-10);
        if (last10ForBadge) byPhone[last10ForBadge] = (byPhone[last10ForBadge] || 0) + n;
      }

      if (!c.lastMessageAt) continue;
      const preview = String(c.lastMessage || "").slice(0, 120);
      const last10 = String(c.waPhone || "").replace(/\D/g, "").slice(-10);

      // Multiple conversation records can map to the same lead/phone (a merged
      // pair, or a duplicate created before resolveCanonicalConversation
      // existed) — keep whichever is most recent.
      if (c.lead) {
        const k = String(c.lead);
        if (!lastMessageAtByLead[k] || new Date(c.lastMessageAt) > new Date(lastMessageAtByLead[k])) {
          lastMessageAtByLead[k] = c.lastMessageAt;
          lastMessagePreviewByLead[k] = preview;
        }
      }
      if (last10) {
        if (!lastMessageAtByPhone[last10] || new Date(c.lastMessageAt) > new Date(lastMessageAtByPhone[last10])) {
          lastMessageAtByPhone[last10] = c.lastMessageAt;
          lastMessagePreviewByPhone[last10] = preview;
        }
      }
    }

    res.json({
      success: true,
      byLead,
      byPhone,
      lastMessageAtByLead,
      lastMessageAtByPhone,
      lastMessagePreviewByLead,
      lastMessagePreviewByPhone,
    });
  } catch (err) {
    console.error("getUnreadCounts error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/send-media
// Sends an image / video / audio / document (incl. GIF) to the lead.
// The file is uploaded to Cloudinary first (by the route middleware), which
// gives WhatsApp the public HTTPS URL it requires — WhatsApp cannot read local
// files. Mirrors sendMessage(): same 24-hour session rule, same save + socket
// emit, so the message appears live in the chat for everyone.
// ─────────────────────────────────────────────────────────────────────────────

// Map an uploaded file's mimetype to the WhatsApp media type.
// NOTE: WhatsApp has no "gif" type — animated GIFs must be sent as video to
// animate. A .gif sent as an image shows only the first frame.
function waMediaTypeFor(mimetype = "", originalname = "") {
  const mt = String(mimetype).toLowerCase();
  const name = String(originalname).toLowerCase();
  if (mt === "image/gif" || name.endsWith(".gif")) return "video";
  if (mt.startsWith("image/")) return "image";
  if (mt.startsWith("video/")) return "video";
  if (mt.startsWith("audio/")) return "audio";
  return "document";
}

const sendMedia = async (req, res, next) => {
  try {
    const { conversationId, caption } = req.body;
    const { companyId, userId } = callerCtx(req);

    if (!req.file || !req.file.path) {
      return res.status(400).json({ error: "No file received. Attach a file and try again." });
    }
    const mediaUrl  = req.file.path;                       // public Cloudinary HTTPS URL
    const fileName  = req.file.originalname || "file";
    const mediaType = waMediaTypeFor(req.file.mimetype, fileName);
    const cap       = (caption || "").trim();

    const conversation = await WhatsAppConversation.findById(conversationId);
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });

    const config = await WhatsAppConfig.findOne({ company: companyId, isActive: true });
    if (!config) return res.status(400).json({ error: "WhatsApp is not configured for this company" });

    // Same 24-hour rule as text: free-form media only inside the session window.
    const sessionOpen = conversation.sessionExpiresAt && conversation.sessionExpiresAt > new Date();
    if (!sessionOpen) {
      return res.status(400).json({
        error: "24-hour session window has expired. You must send a pre-approved template message to re-engage this customer.",
        code:  "SESSION_EXPIRED",
      });
    }

    const provider      = config.provider || "msg91";
    const authKey       = config.msg91AuthKey;
    const senderNumber  = normalizePhone(config.msg91IntegratedNumber);
    const recipientPhone = safeWaPhone(conversation.waPhone);

    if (provider === "msg91" && (!authKey || !senderNumber)) {
      return res.status(500).json({ error: "MSG91 credentials not configured." });
    }

    let waMessageId;
    try {
      if (provider === "msg91") {
        // MSG91 explicitly reports "attachment_url not found in request", so it
        // expects the media URL in an `attachment_url` field (not Meta's `link`
        // or a nested media.url). Variants are ordered with the attachment_url
        // shapes first; each rejection is logged with MSG91's exact reason.
        const metaMediaObj = { link: mediaUrl };
        if (mediaType === "document") metaMediaObj.filename = fileName;
        if (cap && mediaType !== "document") metaMediaObj.caption = cap;

        // Base flat payload using MSG91's attachment_url field.
        const flatAttachment = {
          integrated_number: senderNumber,
          recipient_number:  recipientPhone,
          content_type:      "media",
          attachment_url:    mediaUrl,
          attachment_type:   mediaType,
        };
        if (mediaType === "document") flatAttachment.filename = fileName;
        if (cap) flatAttachment.caption = cap;

        const variants = [
          {
            name: "flat attachment_url",
            body: flatAttachment,
          },
          {
            name: "attachment_url + type as content_type",
            body: (() => {
              const b = {
                integrated_number: senderNumber,
                recipient_number:  recipientPhone,
                content_type:      mediaType,
                attachment_url:    mediaUrl,
              };
              if (mediaType === "document") b.filename = fileName;
              if (cap) b.caption = cap;
              return b;
            })(),
          },
          {
            name: "media object with attachment_url",
            body: (() => {
              const media = { type: mediaType, attachment_url: mediaUrl, url: mediaUrl };
              if (mediaType === "document") media.filename = fileName;
              if (cap) media.caption = cap;
              return {
                integrated_number: senderNumber,
                recipient_number:  recipientPhone,
                content_type:      "media",
                media,
              };
            })(),
          },
          {
            name: "payload-wrapped (Meta style)",
            body: {
              integrated_number: senderNumber,
              content_type: "media",
              payload: {
                messaging_product: "whatsapp",
                to: recipientPhone,
                type: mediaType,
                [mediaType]: metaMediaObj,
              },
            },
          },
        ];

        let lastErr = null;
        for (const v of variants) {
          try {
            const resp = await axios.post(
              "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/",
              v.body,
              { headers: { authkey: authKey, "Content-Type": "application/json", accept: "application/json" } },
            );
            // MSG91 can return HTTP 200 with an error flag in the body.
            if (resp.data?.hasError === true || resp.data?.status === "error") {
              lastErr = new Error(JSON.stringify(resp.data));
              console.error(`[sendMedia] variant "${v.name}" rejected in body:`, JSON.stringify(resp.data));
              continue;
            }
            waMessageId =
              resp.data?.data?.message_uuid || resp.data?.data?.id ||
              resp.data?.requestId || `out_${Date.now()}_${crypto.randomUUID()}`;
            console.log(`[sendMedia] ✅ sent using variant "${v.name}" (${mediaType})`);
            break;
          } catch (e) {
            lastErr = e;
            console.error(
              `[sendMedia] variant "${v.name}" failed:`,
              JSON.stringify(e?.response?.data || e.message),
            );
          }
        }

        if (!waMessageId) {
          const body = lastErr?.response?.data;
          const detail =
            body?.message || body?.errors?.[0]?.message ||
            (typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body || {})) ||
            lastErr?.message || "unknown error";
          return res.status(502).json({
            error: `MSG91 rejected the ${mediaType}: ${detail}`,
          });
        }
      } else {
        // Meta Cloud API — { type: "image", image: { link, caption } }
        const mediaObj = { link: mediaUrl };
        if (mediaType === "document") mediaObj.filename = fileName;
        if (cap && mediaType !== "document") mediaObj.caption = cap;

        const resp = await axios.post(
          `https://graph.facebook.com/${config.graphApiVersion}/${config.phoneNumberId}/messages`,
          { messaging_product: "whatsapp", recipient_type: "individual", to: recipientPhone, type: mediaType, [mediaType]: mediaObj },
          { headers: { Authorization: `Bearer ${config.accessToken}`, "Content-Type": "application/json" } },
        );
        waMessageId = resp.data?.messages?.[0]?.id || `out_${Date.now()}_${crypto.randomUUID()}`;
      }
    } catch (apiErr) {
      // Log the provider's exact rejection — invaluable if a payload shape needs tweaking.
      console.error("[sendMedia] provider error:", JSON.stringify(apiErr?.response?.data || apiErr.message));
      const { status, message } = describeWaApiError(apiErr, "sendMedia");
      return res.status(502).json({ error: message, providerStatus: status });
    }

    const preview = cap || `${{ image: "📷 Photo", video: "🎥 Video", audio: "🎤 Voice message", document: "📄 " + fileName }[mediaType]}`;

    const savedMsg = await WhatsAppMessage.create({
      conversation: conversationId,
      direction:    "outbound",
      body:         cap || fileName,
      messageType:  mediaType,
      mediaUrl,
      waMessageId,
      sentBy:       userId,
      status:       "sent",
      waTimestamp:  new Date(),
    });

    // BUG FIX: same session-window bug as sendMessage — see the detailed
    // comment there. An agent-sent attachment must not extend the 24h
    // customer-service window either.
    await WhatsAppConversation.findByIdAndUpdate(conversationId, {
      lastMessage:      preview,
      lastMessageAt:    new Date(),
      status:           "open",
      // sessionExpiresAt intentionally NOT changed.
    });

    const io = global._io;
    if (io) {
      const payload = {
        type:           "wa_new_message",
        conversationId: conversationId.toString(),
        message: {
          _id:         savedMsg._id.toString(),
          direction:   "outbound",
          body:        cap || fileName,
          messageType: mediaType,
          mediaUrl,
          waTimestamp: new Date(),
          status:      "sent",
          sentBy:      { _id: userId, name: req.admin?.name || req.user?.name || "Admin" },
        },
        waPhone:   conversation.waPhone,
        companyId: companyId.toString(),
      };
      io.to(`wa_admin_${companyId.toString()}`).emit("wa_message", payload);
      io.to(`wa_agent_${conversation.assignedAgent?.toString()}`).emit("wa_message", payload);
      io.to(`wa_company_${companyId.toString()}`).emit("wa_message", payload);
    }

    res.json({ success: true, message: savedMsg });
  } catch (err) {
    console.error("sendMedia error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/whatsapp/messages/:id
// Edits the CRM's stored copy of an OUTBOUND message.
//
// ⚠ WhatsApp's Business API provides no way to edit or revoke a message that has
// already been delivered — the lead still sees the ORIGINAL text on their phone.
// This edit only corrects the record inside the CRM. The delivered text is
// preserved in originalBody so the true history is never lost.
//
// Inbound (lead) messages are deliberately NOT editable: rewriting what a
// customer said would falsify the record.
// ─────────────────────────────────────────────────────────────────────────────
const editMessage = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { text } = req.body;
    const { companyId, userId } = callerCtx(req);

    const newText = (text || "").trim();
    if (!newText) return res.status(400).json({ error: "Message text is required" });
    if (newText.length > 4096) return res.status(400).json({ error: "Message is too long (max 4096 characters)" });

    const msg = await WhatsAppMessage.findById(id);
    if (!msg) return res.status(404).json({ error: "Message not found" });

    if (msg.direction !== "outbound") {
      return res.status(403).json({
        error: "Only your own sent messages can be edited. A message received from the lead cannot be altered.",
      });
    }

    // Scope check — the message must belong to a conversation in this company.
    const conv = await WhatsAppConversation.findById(msg.conversation).select("company").lean();
    if (!conv || String(conv.company) !== String(companyId)) {
      return res.status(403).json({ error: "This message does not belong to your company" });
    }

    // Preserve what was actually delivered the first time it's edited.
    if (!msg.originalBody) msg.originalBody = msg.body || "";
    msg.body     = newText;
    msg.editedAt = new Date();
    msg.editedBy = userId || null;
    await msg.save();

    // Keep the conversation preview in sync if this was the latest message.
    await WhatsAppConversation.updateOne(
      { _id: msg.conversation, lastMessageAt: msg.waTimestamp },
      { $set: { lastMessage: newText } },
    );

    res.json({ success: true, message: msg });
  } catch (err) {
    console.error("editMessage error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/messages/:id/refresh-media
// Re-attempts fetching a lead-sent attachment and re-hosting it publicly.
// Inbound media arrives as a private Meta URL (lookaside.fbsbx.com) that 401s
// in a browser, so it must be downloaded server-side and mirrored. If the
// mirror failed when the message first arrived (transient error, missing
// Cloudinary config, or no usable credential), this lets the agent retry from
// the chat and reports the specific reason on failure.
// ─────────────────────────────────────────────────────────────────────────────
const refreshMedia = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { companyId } = callerCtx(req);

    const msg = await WhatsAppMessage.findById(id);
    if (!msg) return res.status(404).json({ error: "Message not found" });

    const conv = await WhatsAppConversation.findById(msg.conversation).select("company").lean();
    if (!conv || String(conv.company) !== String(companyId)) {
      return res.status(403).json({ error: "This message does not belong to your company" });
    }

    // Already publicly viewable — nothing to do.
    if (msg.mediaUrl && !/lookaside\.fbsbx\.com|graph\.facebook\.com/i.test(msg.mediaUrl)) {
      return res.json({ success: true, mediaUrl: msg.mediaUrl });
    }

    const source = msg.mediaUrl || msg.mediaId;
    if (!source || !/^https?:\/\//i.test(String(source))) {
      return res.status(400).json({
        error: "No downloadable link was received for this attachment, so it can't be recovered.",
      });
    }

    const config = await WhatsAppConfig.findOne({ company: companyId, isActive: true });
    const { mirrorInboundMedia } = require("./msg91WebhookController");
    const outcome = await mirrorInboundMedia({
      rawUrl:         source,
      companyId,
      config,
      messageId:      msg._id,
      conversationId: msg.conversation,
      contentType:    msg.messageType,
      // FIX (garbled/extensionless downloads): best-effort filename for the
      // manual-retry path too — msg.body often holds the original filename
      // for document messages (see the webhook's mediaFilename fix), so use
      // it unless it's just the generic "📄 Document" fallback label.
      filename:       (msg.mediaCaption || (msg.body && msg.body !== "📄 Document" ? msg.body : null)) || null,
    });

    const updated = await WhatsAppMessage.findById(id).select("mediaUrl").lean();
    const ok = updated?.mediaUrl && !/lookaside\.fbsbx\.com/i.test(updated.mediaUrl);
    if (!ok) {
      // Surface the provider's exact rejection so the cause is visible in the
      // UI without digging through server logs.
      return res.status(502).json({
        error: `WhatsApp refused the download — ${outcome?.reason || "unknown reason"}`,
      });
    }
    res.json({ success: true, mediaUrl: updated.mediaUrl });
  } catch (err) {
    console.error("refreshMedia error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/conversations/:id/mark-read
// Clears the stored unread count for a conversation.
//
// getConversationByLead already clears it when a chat is OPENED, but that misses
// the common case: the agent already has the chat open when a new message
// arrives. The webhook increments unreadCount, the socket shows the message
// (so it has effectively been read), yet nothing resets the counter — leaving a
// red badge that only disappeared after a full page refresh. The chat window
// calls this whenever it displays a message for the open conversation.
// ─────────────────────────────────────────────────────────────────────────────
const markConversationRead = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { companyId } = callerCtx(req);
    if (!companyId) return res.status(401).json({ error: "No company context" });

    const conv = await WhatsAppConversation.findOne({ _id: id, company: companyId }).select("_id unreadCount");
    if (!conv) return res.status(404).json({ error: "Conversation not found" });

    if ((conv.unreadCount || 0) !== 0) {
      await WhatsAppConversation.updateOne({ _id: id }, { $set: { unreadCount: 0 } });
    }
    res.json({ success: true });
  } catch (err) {
    console.error("markConversationRead error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/whatsapp/send-log
// The "sent template report" — reads from WhatsAppSendLog, which every send
// path (admin blast, CSV blast, employee blast, nurture cron) now writes to.
// Admin/super_admin see the whole company's history; employees only see
// their own sends (channel "employee-blast" where sentByUser === them).
// Query params: page, limit, channel, status, dateFrom, dateTo, search
// ─────────────────────────────────────────────────────────────────────────────
const getSendLogReport = async (req, res, next) => {
  try {
    const { companyId, userId, role } = callerCtx(req);
    if (!companyId) return res.status(401).json({ error: "No company context" });
    const isCompanyWideViewer = role === "admin" || role === "super_admin" || role === "superadmin";

    const page  = Math.max(parseInt(req.query.page, 10)  || 1, 1);
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);

    const filter = { company: companyId };
    if (!isCompanyWideViewer) filter.sentByUser = userId; // employees see only their own sends
    if (req.query.channel) filter.channel = req.query.channel;
    if (req.query.status)  filter.status  = req.query.status;
    if (req.query.dateFrom || req.query.dateTo) {
      filter.createdAt = {};
      // Dates are whole days in India time. The old code used UTC midnight, which
      // dropped 00:00–05:30 IST of the first day and added the next morning.
      const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
      if (isDay(req.query.dateFrom)) filter.createdAt.$gte = new Date(`${req.query.dateFrom}T00:00:00.000+05:30`);
      if (isDay(req.query.dateTo))   filter.createdAt.$lte = new Date(`${req.query.dateTo}T23:59:59.999+05:30`);
      if (!Object.keys(filter.createdAt).length) delete filter.createdAt;
    }
    if (req.query.search) {
      const s = req.query.search.trim();
      filter.$or = [
        { name: { $regex: s, $options: "i" } },
        { phone: { $regex: s, $options: "i" } },
        { templateName: { $regex: s, $options: "i" } },
      ];
    }

    // BUG FIX (Reports tab always shows Sent/Failed/Skipped as 0): Mongoose
    // auto-casts a string ObjectId in .find()/.countDocuments() filters to
    // match the schema's ObjectId field type — but .aggregate()'s $match
    // stage is raw MongoDB with NO schema-aware casting at all. companyId
    // (and userId) here come from callerCtx(), which can hand back either a
    // real ObjectId or a plain string depending on which auth middleware ran
    // (see the FIX comment on callerCtx itself). When it's a string, `.find()`
    // matched documents fine (which is why individual rows / the per-template
    // breakdown always looked correct), but `.aggregate([{ $match: filter }])`
    // compared a BSON ObjectId against a plain string and matched NOTHING —
    // so the summary counts were silently always zero regardless of how much
    // real data existed. Casting explicitly here fixes it for every query
    // built from `filter`, not just the aggregate.
    if (filter.company && mongoose.Types.ObjectId.isValid(filter.company)) {
      filter.company = new mongoose.Types.ObjectId(filter.company);
    }
    if (filter.sentByUser && mongoose.Types.ObjectId.isValid(filter.sentByUser)) {
      filter.sentByUser = new mongoose.Types.ObjectId(filter.sentByUser);
    }

    const [rows, total, summaryAgg, templateAgg] = await Promise.all([
      WhatsAppSendLog.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      WhatsAppSendLog.countDocuments(filter),
      WhatsAppSendLog.aggregate([
        { $match: filter },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      // Templates sent in the whole range (not just this page of rows)
      WhatsAppSendLog.aggregate([
        { $match: { ...filter, status: "sent", templateName: { $nin: [null, ""] } } },
        { $group: { _id: { name: "$templateName", channel: "$channel" }, count: { $sum: 1 } } },
      ]),
    ]);

    // ── Enrich rows with templateCategory (UTILITY / MARKETING) ────────────
    // Hardcoded utility templates that may not be in the WhatsAppTemplate collection
    const HARDCODED_UTILITY = new Set([
      "crm_followup_leads", "crm_call_back_later", "crm_followup_reminder",
      "crm_lead_not_interested", "crm_lead_invalid",
    ]);
    const templateNames = [...new Set(rows.map(r => r.templateName).filter(Boolean))];
    let categoryMap = new Map();
    if (templateNames.length > 0) {
      const tplDocs = await WhatsAppTemplate.find(
        { company: companyId, name: { $in: templateNames } },
        { name: 1, category: 1 }
      ).lean();
      categoryMap = new Map(tplDocs.map(t => [t.name, t.category || "UTILITY"]));
    }
    const enrichedRows = rows.map(r => ({
      ...r,
      templateCategory: r.templateName
        ? (categoryMap.get(r.templateName) || (HARDCODED_UTILITY.has(r.templateName) ? "UTILITY" : "MARKETING"))
        : null,
    }));

    const summary = { sent: 0, failed: 0, skipped: 0 };
    summaryAgg.forEach((s) => { if (s._id in summary) summary[s._id] = s.count; });

    const tplMap = new Map();
    for (const t of templateAgg) {
      const name = t._id.name;
      if (!tplMap.has(name)) tplMap.set(name, { name, count: 0, channels: {} });
      const e = tplMap.get(name);
      e.count += t.count;
      e.channels[t._id.channel || "other"] = (e.channels[t._id.channel || "other"] || 0) + t.count;
    }
    const templates = [...tplMap.values()].sort((a, b) => b.count - a.count);

    res.json({
      success: true,
      rows: enrichedRows,
      summary,
      templates,
      pagination: { page, limit, total, totalPages: Math.max(Math.ceil(total / limit), 1) },
    });
  } catch (err) {
    console.error("getSendLogReport error:", err.message);
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /whatsapp/template-body?name=crm_call_missed
// Returns the cached (generic, unsubstituted) template body text, for the
// "View" modal on template-sent timeline entries that predate content
// tracking — so even old records can show what the template generally says,
// instead of just its internal name.
// ─────────────────────────────────────────────────────────────────────────────
const getTemplateBody = async (req, res, next) => {
  try {
    const { companyId } = callerCtx(req);
    const name = String(req.query.name || "").trim();
    if (!companyId) return res.status(401).json({ success: false, message: "Unauthorized" });
    if (!name) return res.status(400).json({ success: false, message: "name is required" });

    // 1. Try the local cache first — instant, no external call.
    const tplDoc = await WhatsAppTemplate.findOne({ company: companyId, name }).lean();
    let body = extractBodyText(tplDoc);
    let source = body ? "cache" : "";

    // 2. Cache miss (or the cache has no BODY component yet) — go straight to
    // MSG91 and fetch this template's real approved text live, so "View"
    // always shows the actual sent content rather than a generic fallback.
    if (!body) {
      try {
        const live = await fetchLiveTemplateBody(companyId, name);
        body = live.body || "";
        source = body ? "msg91-live" : "";
      } catch (liveErr) {
        console.warn("getTemplateBody live MSG91 fetch failed:", liveErr.message);
      }
    }

    return res.json({ success: true, body, source });
  } catch (err) {
    console.error("getTemplateBody error:", err.message);
    return next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /whatsapp/conversations/:id/create-lead
// Agent promotes an unknown inbox contact to a CRM lead.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// POST /whatsapp/bot-reply — bot sends reply back through the CRM
// Auth: X-Bot-Secret header must match WhatsAppConfig.botSecret
// ─────────────────────────────────────────────────────────────────────────────
const botReply = async (req, res, next) => {
  try {
    const { conversationId, text, companyId } = req.body;
    if (!conversationId || !text?.trim() || !companyId)
      return res.status(400).json({ error: "conversationId, text and companyId are required" });
    const incomingSecret = req.headers["x-bot-secret"] || "";
    const config = await WhatsAppConfig.findOne({ company: companyId, isActive: true });
    if (!config) return res.status(404).json({ error: "WhatsApp not configured" });
    if (!config.botWebhookUrl) return res.status(403).json({ error: "Bot integration not enabled" });
    if (config.botSecret && incomingSecret !== config.botSecret) return res.status(403).json({ error: "Invalid X-Bot-Secret" });
    const conversation = await WhatsAppConversation.findOne({ _id: conversationId, company: companyId });
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });
    const now = new Date();
    if (!conversation.sessionExpiresAt || conversation.sessionExpiresAt <= now)
      return res.status(400).json({ error: "24-hour session expired", code: "SESSION_EXPIRED" });
    const provider       = config.provider || "msg91";
    const recipientPhone = safeWaPhone(conversation.waPhone);
    let waMessageId;
    try {
      if (provider === "msg91") {
        const senderNumber = normalizePhone(config.msg91IntegratedNumber);
        const r = await axios.post(
          "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/",
          { integrated_number: senderNumber, recipient_number: recipientPhone, content_type: "text", text: text.trim() },
          { headers: { authkey: config.msg91AuthKey, "Content-Type": "application/json", accept: "application/json" } }
        );
        waMessageId = r.data?.data?.message_uuid || r.data?.requestId || `bot_${Date.now()}`;
      } else {
        const apiUrl = `https://graph.facebook.com/${config.graphApiVersion || "v21.0"}/${config.phoneNumberId}/messages`;
        const r = await axios.post(apiUrl,
          { messaging_product: "whatsapp", recipient_type: "individual", to: recipientPhone, type: "text", text: { preview_url: false, body: text.trim() } },
          { headers: { Authorization: `Bearer ${config.accessToken}`, "Content-Type": "application/json" } }
        );
        waMessageId = r.data?.messages?.[0]?.id || `bot_${Date.now()}`;
      }
    } catch (apiErr) {
      const { status, message } = describeWaApiError(apiErr, "botReply");
      return res.status(502).json({ error: message, providerStatus: status });
    }
    const savedMsg = await WhatsAppMessage.create({
      conversation: conversationId, direction: "outbound", body: text.trim(),
      messageType: "text", waMessageId, sentBy: null, status: "sent", waTimestamp: new Date(),
    });
    await WhatsAppConversation.findByIdAndUpdate(conversationId, { lastMessage: text.trim(), lastMessageAt: new Date(), status: "open" });
    const io = global._io;
    if (io) {
      const payload = { type: "wa_new_message", conversationId: conversationId.toString(),
        message: { _id: savedMsg._id.toString(), direction: "outbound", body: text.trim(), messageType: "text", waTimestamp: new Date(), status: "sent", sentBy: { name: "Bot" } },
        waPhone: conversation.waPhone, companyId: companyId.toString() };
      io.to(`wa_company_${companyId}`).emit("wa_message", payload);
    }
    return res.json({ success: true, message: savedMsg });
  } catch (err) { console.error("botReply error:", err.message); next(err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp inbox → lead helpers
// A reply to one of OUR templates/blasts does not auto-create a lead (by
// design — see msg91WebhookController), so those chats show up as
// "Sir/Madam" with no lead attached. The three endpoints below let the inbox
// rename the contact, save it as a lead, and assign it to an employee.
// ─────────────────────────────────────────────────────────────────────────────
const User = require("../models/Users");

const isAdminRole = (role) => ["admin", "super_admin", "superadmin"].includes(role);

// Find this company's lead for a WhatsApp number in any stored format.
async function findLeadForWaPhone(waPhone, companyId) {
  const digits  = String(waPhone || "").replace(/\D/g, "");
  if (!digits) return null;
  const lastTen = digits.slice(-10);
  const norm    = _sharedNormalizePhone(digits);
  const or = [{ mobile: digits }, { mobile: lastTen }, { mobile: `+${digits}` }, { mobile: `91${lastTen}` }];
  if (norm) or.push({ normalizedPhone: norm }, { normalizedSecondaryPhone: norm });
  return Lead.findOne({ company: companyId, mergedInto: null, $or: or }).sort({ updatedAt: -1 });
}

// Employee (User) inside this company, or null.
async function findCompanyEmployee(companyId, employeeId) {
  if (!employeeId || !mongoose.Types.ObjectId.isValid(String(employeeId))) return null;
  return User.findOne({ _id: employeeId, company: companyId }).select("_id name createdBy").lean();
}

// Point a lead at an employee and log it like an admin reassignment.
async function assignLeadToEmployee(lead, employee, req, note) {
  const previous = lead.user ? String(lead.user) : null;
  if (previous === String(employee._id)) return lead;
  lead.user = employee._id;
  // Keep the lead inside the employee's admin's scope so that admin can see
  // and edit it (admins only see leads with assignedAdmin = them or owned by
  // their employees — a lead with neither is invisible to every admin).
  if (employee.createdBy) lead.assignedAdmin = employee.createdBy;
  lead.noActionAlert1hSentAt = null;
  lead.noActionAlert2hSentAt = null;
  if (Array.isArray(lead.activityTimeline)) {
    lead.activityTimeline.push({
      action: "reassigned",
      performedBy: req.admin?._id || req.user?._id || null,
      role: req.admin?.role === "admin" ? "admin" : "superadmin",
      timestamp: new Date(),
      note: note || "Assigned from WhatsApp inbox",
    });
  }
  await lead.save();
  const io = global._io;
  if (io) {
    io.to(`agent:${employee._id}`).emit("new_lead_assigned", {
      leadId: String(lead._id), leadName: lead.name, source: lead.source || "", eventType: "reassigned",
    });
  }
  return lead;
}

const isPlaceholderName = (name) => !isRealName(name);

// ── POST /whatsapp/conversations/:id/create-lead ─────────────────────────────
// Body: { name?, remark?, status?, assignTo? }
// Links the chat to an existing lead with the same number, or creates one.
// Admins may pass assignTo (employee id); an employee becomes the owner.
const createLeadFromConversation = async (req, res, next) => {
  try {
    const { id: conversationId } = req.params;
    const { companyId, userId, role } = callerCtx(req);
    if (!companyId) return res.status(400).json({ success: false, message: "Company not found for this account." });

    const conversation = await WhatsAppConversation.findOne({ _id: conversationId, company: companyId });
    if (!conversation) return res.status(404).json({ success: false, message: "Conversation not found" });

    const admin = isAdminRole(role);
    if (!admin && String(conversation.assignedAgent || "") !== String(userId)) {
      return res.status(403).json({ success: false, message: "This chat is assigned to someone else." });
    }

    const typedName = String(req.body?.name || "").trim().slice(0, 120);
    const name = (isRealName(typedName) && typedName) ||
      (isRealName(conversation.contactName) && conversation.contactName.trim()) ||
      "Sir/Madam";

    // Who should own the lead?
    let employee = null;
    if (admin && req.body?.assignTo) {
      employee = await findCompanyEmployee(companyId, req.body.assignTo);
      if (!employee) return res.status(400).json({ success: false, message: "Choose an employee from your company." });
    } else if (!admin) {
      employee = await User.findOne({ _id: userId, company: companyId }).select("_id name createdBy").lean();
    }

    // 1) Already linked, or 2) a lead with this number exists → link + update.
    let lead = conversation.lead ? await Lead.findOne({ _id: conversation.lead, company: companyId }) : null;
    if (!lead) lead = await findLeadForWaPhone(conversation.waPhone, companyId);

    let created = false;
    if (lead) {
      if (isRealName(typedName) && isPlaceholderName(lead.name)) {
        lead.name = typedName;
        await lead.save();
      }
    } else {
      const custSvc = require("../services/customizationService");
      const cust    = await custSvc.getCustomization(companyId);
      const status  = (req.body?.status && (custSvc.findStatus(cust, String(req.body.status).trim()) || {}).key) ||
        custSvc.defaultStatusKey(cust);
      const remark  = String(req.body?.remark || "").trim() || "Saved from WhatsApp inbox";
      try {
        lead = await Lead.create({
          name,
          mobile:        conversation.waPhone,
          source:        "WhatsApp",
          status,
          date:          new Date(),
          remark,
          initialRemark: remark,
          company:       companyId,
          user:          employee?._id || null,
          // An admin who saves an unassigned chat keeps the lead in their scope.
          assignedAdmin: employee?.createdBy || (role === "admin" ? req.admin?._id : null) || null,
        });
        created = true;
      } catch (e) {
        // Same number saved a moment ago (or stored in a format we didn't
        // match) — fall back to linking that lead instead of failing.
        if (e?.code === 11000) lead = await findLeadForWaPhone(conversation.waPhone, companyId);
        if (!lead) throw e;
      }
    }

    if (employee && (!lead.user || String(lead.user) !== String(employee._id))) {
      lead = await assignLeadToEmployee(lead, employee, req, "Assigned when saved from WhatsApp inbox");
    }

    const convPatch = { lead: lead._id };
    if (isRealName(name)) convPatch.contactName = name;
    if (employee) convPatch.assignedAgent = employee._id;
    const updatedConv = await WhatsAppConversation.findByIdAndUpdate(conversationId, convPatch, { new: true })
      .populate("assignedAgent", "name email")
      .populate("lead", "name mobile email status user");

    if (created) {
      console.log(`[WhatsApp] ✅ Saved ${conversation.waPhone} as lead "${lead.name}"`);
      const agentName = req.admin?.name || req.user?.name || "Admin";
      notifyWhatsAppLeadCreated({ companyId, leadName: lead.name, waPhone: conversation.waPhone, agentName })
        .catch((e) => console.error("[Telegram-WA] notifyWhatsAppLeadCreated threw:", e.message));
    }

    return res.status(created ? 201 : 200).json({
      success: true,
      created,
      message: created ? "Lead saved" : "Linked to existing lead",
      lead: { _id: lead._id, name: lead.name, status: lead.status, user: lead.user },
      conversation: updatedConv,
    });
  } catch (err) { console.error("createLeadFromConversation error:", err.message); next(err); }
};

// ── PATCH /whatsapp/conversations/:id/assign   (admin / super admin) ─────────
// Body: { agentId }  — assigns the chat AND its linked lead to that employee.
const assignConversation = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { companyId } = callerCtx(req);
    const agentId = req.body?.agentId;
    if (!agentId) return res.status(400).json({ success: false, message: "Choose an employee." });

    const conversation = await WhatsAppConversation.findOne({ _id: id, company: companyId });
    if (!conversation) return res.status(404).json({ success: false, message: "Conversation not found" });

    const employee = await findCompanyEmployee(companyId, agentId);
    if (!employee) return res.status(400).json({ success: false, message: "Choose an employee from your company." });

    await WhatsAppConversation.updateOne({ _id: conversation._id }, { assignedAgent: employee._id });

    // Keep the linked lead in step, otherwise the chat moves but the lead
    // stays unassigned (and invisible to admins).
    let lead = conversation.lead ? await Lead.findOne({ _id: conversation.lead, company: companyId }) : null;
    if (!lead) {
      lead = await findLeadForWaPhone(conversation.waPhone, companyId);
      if (lead) await WhatsAppConversation.updateOne({ _id: conversation._id }, { lead: lead._id });
    }
    if (lead) await assignLeadToEmployee(lead, employee, req, "Assigned from WhatsApp inbox");

    const updated = await WhatsAppConversation.findById(conversation._id)
      .populate("assignedAgent", "name email")
      .populate("lead", "name mobile email status user");

    const io = global._io;
    if (io) {
      io.to(`wa_agent_${employee._id}`).emit("wa_assigned", {
        conversationId: id,
        message: "A new WhatsApp conversation has been assigned to you",
      });
    }
    res.json({ success: true, conversation: updated, leadAssigned: !!lead });
  } catch (err) {
    next(err);
  }
};

// ── PATCH /whatsapp/conversations/:id/contact ────────────────────────────────
// Body: { name } — rename the chat contact. A linked lead still named with a
// placeholder ("Sir/Madam …") is renamed too; a real lead name is left alone.
const updateConversationContact = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { companyId, userId, role } = callerCtx(req);
    const name = String(req.body?.name || "").trim().slice(0, 120);
    if (!isRealName(name)) return res.status(400).json({ success: false, message: "Enter the contact's name." });

    const conversation = await WhatsAppConversation.findOne({ _id: id, company: companyId });
    if (!conversation) return res.status(404).json({ success: false, message: "Conversation not found" });
    if (!isAdminRole(role) && String(conversation.assignedAgent || "") !== String(userId)) {
      return res.status(403).json({ success: false, message: "This chat is assigned to someone else." });
    }

    await WhatsAppConversation.updateOne({ _id: conversation._id }, { contactName: name });

    let leadRenamed = false;
    if (conversation.lead) {
      const lead = await Lead.findOne({ _id: conversation.lead, company: companyId });
      if (lead && isPlaceholderName(lead.name)) {
        lead.name = name;
        await lead.save();
        leadRenamed = true;
      }
    }

    const updated = await WhatsAppConversation.findById(conversation._id)
      .populate("assignedAgent", "name email")
      .populate("lead", "name mobile email status user");
    res.json({ success: true, conversation: updated, leadRenamed });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getConversations,
  getMessages,
  sendMessage,
  sendMedia,
  editMessage,
  refreshMedia,
  markConversationRead,
  sendTemplate,
  assignConversation,
  closeConversation,
  deleteConversation,
  saveConfig,
  getConfig,
  startConversation,
  bulkSendToLeads,
  bulkSendCSV,
  getLeadsForWhatsApp,
  employeeBulkSend,
  getConversationByLead,
  getUnreadCounts,
  getSendLogReport,
  getTemplateBody,
  listWhatsAppTemplates,
  syncWhatsAppTemplates,
  listLeadSources,
  createLeadFromConversation,
  updateConversationContact,
  botReply,
};
