// server.js — UPDATED
// Fix: /uploads/logos static path corrected (public/uploads/logos → uploads/logos)
// Added:
//   - addonRoutes   → /api/addons
//   - benefitRoutes → /api/benefits
//   - usageResetJob → startUsageResetJob()
// All existing code is UNCHANGED except the static path fix.
// ENV: staticAllowedOrigins now loaded from ALLOWED_ORIGINS env variable

// ── Silence ONLY Mongoose's deprecated `new`-option warning ──────────────────
// We intentionally still pass { new: true } to findOneAndUpdate in ~60 places
// (it works fine in Mongoose 7). This warning is harmless log noise and is
// tagged as a MONGOOSE-type warning (not a DeprecationWarning), so
// process.noDeprecation won't catch it. We surgically drop just this one
// message and leave every other warning fully intact.
const _emitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
  if (msg.includes('`new` option for')) return; // only this Mongoose message
  return _emitWarning(warning, ...args);
};

require('dotenv').config();
const express      = require('express');
const http         = require('http');
const { Server }   = require('socket.io');
const cors         = require('cors');
const path         = require('path');

const { generalLimiter } = require('./middlewares/rateLimiter');
const connectDB           = require('./config/db');
const initSocket          = require('./socket/socketHandler');
// ── Injection hardening (OWASP A03 · A.8.28) ─────────────────────────────────
const { nosqlSanitize } = require('./utils/nosqlSanitize');
const { escapeRegex }   = require('./utils/escapeRegex');

// ── CRM Routes ────────────────────────────────────────────────────────────────
const superAdminRoute   = require('./routes/superAdminRoute');
const developerRoutes   = require('./routes/developerRoutes');
const adminRoute        = require('./routes/adminRoute');
const authRoute         = require('./routes/authRoutes');
const leadRoute         = require('./routes/leadRoute');
const leadAIRoute       = require('./routes/leadAIAnalysisRoute');

// ── Privacy & Subscription Routes ─────────────────────────────────────────────
const privacyRoute      = require('./routes/privacyRoute');
const subscriptionRoute = require('./routes/subscriptionRoute');

// ── NEW: Addon & Benefit Routes ───────────────────────────────────────────────
const addonRoutes   = require('./routes/addonRoute');
const benefitRoutes = require('./routes/benefitRoute');

// ── Chat Engine Routes ─────────────────────────────────────────────────────────
const chatRoutes = require('./routes/chatRoutes');

// ── Meta Routes ───────────────────────────────────────────────────────────────
const metaWebhookRoute = require('./routes/metaWebhook');
const metaConfigRoute  = require('./routes/metaConfig');

// ── LinkedIn Routes ───────────────────────────────────────────────────────────
const linkedinWebhookRoute = require('./routes/linkedinWebhook');
const linkedinConfigRoute  = require('./routes/linkedinConfig');

// ── Razorpay Routes ───────────────────────────────────────────────────────────
const razorpayRoute = require('./routes/razorpayRoute');

// ── Trial + Auto-billing Routes (7-day Pro trial w/ saved payment method) ──────
const trialRoute = require('./routes/trialRoute');

// ── Google Ads Routes ─────────────────────────────────────────────────────────
const googleAdsConfigRoute = require('./routes/googleAdsConfig');
const googleAnalyticsRoute = require('./routes/googleAnalytics');
const googleAdsApiRoute    = require('./routes/googleAdsApi');
const googleWebhookRoute   = require('./routes/googleWebhook');

// ── Website Contact Form Routes ───────────────────────────────────────────────
const websiteConfigRoute  = require('./routes/websiteConfig');
const websiteWebhookRoute = require('./routes/websiteWebhook');

const projectRoute         = require('./routes/projectRoute');
const attendanceRoute      = require('./routes/attendanceRoute');
const emailCampaignRoute   = require('./routes/emailCampaign');
const emailHistoryRoute    = require('./routes/emailHistory');
const festivalCampaignRoute = require('./routes/festivalCampaignRoute'); // NEW — scheduled festive template blasts per company

// ── Jobs ──────────────────────────────────────────────────────────────────────
const { startSubscriptionExpiryJob } = require('./jobs/subscriptionExpiryJob');
const { startTrialExpiryJob }        = require('./jobs/trialExpiryJob');
const { startIdleJob }               = require('./jobs/markIdleJob');
const { startLeadAlertsJob }         = require('./jobs/leadAlertsJob');
// NEW: Monthly usage counter reset
const { startUsageResetJob }         = require('./jobs/usageResetJob');
const { startLimitOverrideExpiryJob } = require('./jobs/limitOverrideExpiryJob');
const { startAddonExpiryJob }         = require('./jobs/addonExpiryJob');
const { startMeetingReminderJob }     = require('./jobs/meetingReminderJob');
const { startFollowUpReminderJob }    = require('./jobs/followUpReminderJob');
const { startNurtureSequenceJob }     = require('./jobs/nurtureSequenceJob');
const { startMetaAutoSyncJob }        = require('./jobs/metaAutoSyncJob'); // NEW — auto-syncs new Meta ad sets & forms
const { startTemplateSyncJob }        = require('./jobs/templateSyncJob'); // NEW — auto-syncs WhatsApp templates from MSG91
const { startDailyReportJob }         = require('./jobs/dailyReportJob');
const { startFollowUpPingJob }        = require('./jobs/followUpDailyPingJob');
const { startLeadAIAnalysisJob }      = require('./jobs/leadAIAnalysisJob');
const { startFestivalCampaignJob }    = require('./jobs/festivalCampaignJob'); // NEW — fires scheduled festival template blasts on their due date
const { startFinanceFollowUpJob }      = require('./jobs/financeFollowUpJob');
const { startPmSyncJob }               = require('./jobs/pmSyncJob');               // Skyup: project management link (nightly)
const { startToolRenewalJob }          = require('./jobs/toolRenewalJob');          // Finance Dashboard — subscription renewal reminders    // NEW — Finance Dashboard payment follow-up reminders
const { startRecurringBillingJob }     = require('./jobs/recurringBillingJob');     // Finance Dashboard — recurring client charges due
const { startVoucherSheetJob }         = require('./jobs/voucherSheetJob');         // Finance Dashboard — Google Sheet → payment vouchers
const { startScreenshotAutoJob }       = require('./jobs/screenshotAutoJob');     // NEW — auto-read WhatsApp screenshots + AI analysis
const { startLeadAutoAnalysisJob }     = require('./jobs/leadAutoAnalysisJob');   // NEW — Auto AI Intelligence sweep
const { startScreenshotRetentionJob }  = require('./jobs/screenshotRetentionJob');// NEW — delete WhatsApp screenshot images after 7 days

// ── SMS Campaign Routes (MSG91) ───────────────────────────────────────────────
const smsCampaignRoute         = require('./routes/smsCampaign');
const smsCampaignEmployeeRoute = require('./routes/smsCampaignEmployee');
const smsHistoryRoute  = require('./routes/smsHistory');

const dailyReportRoute    = require('./routes/dailyReportRoute');

// ── WhatsApp Routes (MSG91 + Meta) ────────────────────────────────────────────
const whatsappRoutes    = require('./routes/whatsappRoutes');
const { screenshotUpload, extractScreenshot, importScreenshot } = require('./controllers/whatsappScreenshotController');
const msg91WebhookRoute = require('./routes/msg91Webhook');
const { auditAccess } = require('./middlewares/accessAudit');

// ── Fail fast on missing/insecure secrets (A.8.9, A.8.24) ────────────────────
// Must run before anything reads process.env for security purposes.
require('./config/validateEnv')();

const app = express();

app.set('trust proxy', 1);

// ── Security headers (A.8.9 Configuration management, A.8.26 Application
// security requirements) ─────────────────────────────────────────────────────
// helmet adds hardening headers that were previously absent entirely.
//
// PRODUCTION NOTE: Content-Security-Policy is the one header that can break a
// working app (it can block a served SPA bundle, inline scripts, or media from
// another origin). This server also serves /recordings, /uploads/logos and
// possibly a frontend build, so CSP is OPT-IN via ENABLE_CSP=true. Every other
// header below is safe for an API and is enabled now.
//
// crossOriginResourcePolicy stays 'cross-origin' so the separately-hosted
// frontend can keep loading recordings and logos.
const helmet         = require('helmet');
const { errorHandler } = require('./middlewares/errorHandler');
app.use(helmet({
  contentSecurityPolicy:
    String(process.env.ENABLE_CSP || '').toLowerCase() === 'true'
      ? {
          useDefaults: true,
          directives: {
            defaultSrc:     ["'self'"],
            scriptSrc:      ["'self'"],
            imgSrc:         ["'self'", 'data:', 'blob:', 'https:'],
            mediaSrc:       ["'self'", 'https:', 'blob:'],
            connectSrc:     ["'self'", 'https:', 'wss:'],
            frameAncestors: ["'none'"],
            objectSrc:      ["'none'"],
            baseUri:        ["'self'"],
          },
        }
      : false,
  // Force HTTPS for a year (safe: Render already terminates TLS).
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
}));

// ── Gzip compression for every JSON/text response ───────────────
// Lead lists, reports and dashboards are large JSON payloads; gzip shrinks them
// ~80-90%, which is the single biggest win on slow mobile/office networks.
// Audio/images are skipped automatically (not compressible). Optional require so
// a server without `npm install` still boots.
try {
  const compression = require('compression');
  app.use(compression({ threshold: 1024 }));
} catch (e) {
  console.warn('[perf] compression not installed — run `npm install` to enable gzip');
}

const server = http.createServer(app);

// ═════════════════════════════════════════════════════════════════════════════
// CORS — single source of truth
// ─────────────────────────────────────────────────────────────────────────────
// 1. Built-in first-party origins (always allowed, even if ALLOWED_ORIGINS is
//    missing/misspelt on the server — a bad .env must never lock out the CRM).
// 2. Extra origins from ALLOWED_ORIGINS (comma separated, trailing "/" ok).
// 3. Any sub-domain of the first-party domains (e.g. app.skyupcrm.com).
// 4. Customer landing pages registered as active WebsiteConfig (DB, cached).
// Public lead webhooks (/google-webhook, /website-webhook) are OPEN to any
// origin further below — their secret key is the security gate.
// ═════════════════════════════════════════════════════════════════════════════
const normOrigin = (o) => String(o || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').toLowerCase();

const FIRST_PARTY_DOMAINS = ['skyupcrm.com', 'skyupdigitalsolutions.com'];
const BUILTIN_ORIGINS = [
  'https://skyupcrm.com', 'https://www.skyupcrm.com',
  'https://skyupdigitalsolutions.com', 'https://www.skyupdigitalsolutions.com',
  'http://localhost:5173', 'http://localhost:5174', 'http://localhost:3000',
  'http://127.0.0.1:5173',
];
const staticAllowedOrigins = [...new Set([
  ...BUILTIN_ORIGINS,
  ...(process.env.ALLOWED_ORIGINS || '').split(',').map(normOrigin).filter(Boolean),
].map(normOrigin))];

function isFirstPartyOrigin(origin) {
  try {
    const { protocol, hostname } = new URL(origin);
    if (protocol !== 'https:' && protocol !== 'http:') return false;
    return FIRST_PARTY_DOMAINS.some((d) => hostname === d || hostname.endsWith('.' + d));
  } catch { return false; }
}

// DB lookup for registered customer websites — cached so a preflight never
// waits on Mongo, and never throws.
const _originCache = new Map(); // origin → { ok, exp }
const ORIGIN_CACHE_MS = 5 * 60 * 1000;
async function isDynamicOriginAllowed(origin) {
  const hit = _originCache.get(origin);
  if (hit && hit.exp > Date.now()) return hit.ok;
  let ok = false;
  try {
    const WebsiteConfig = require('./models/WebsiteConfig');
    const hostname = origin.replace(/^https?:\/\//, '').replace(/\/$/, '').replace(/^www\./, '');
    const lookup = WebsiteConfig.exists({
      pageUrl:  { $regex: escapeRegex(hostname), $options: 'i' }, // A.8.28 literal match
      isActive: true,
    });
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 3000));
    ok = !!(await Promise.race([lookup, timeout]));
  } catch (e) {
    console.error('CORS DB check error:', e.message);
    ok = false;
  }
  _originCache.set(origin, { ok, exp: Date.now() + (ok ? ORIGIN_CACHE_MS : 60 * 1000) });
  return ok;
}

async function isOriginAllowed(rawOrigin) {
  if (!rawOrigin) return true;                       // server-to-server, curl, mobile app
  const origin = normOrigin(rawOrigin);
  if (staticAllowedOrigins.includes(origin)) return true;
  if (isFirstPartyOrigin(origin)) return true;
  return isDynamicOriginAllowed(origin);
}

const corsOptions = {
  origin: (origin, callback) => {
    isOriginAllowed(origin)
      .then((ok) => {
        if (!ok) console.warn(`⚠️  CORS blocked unknown origin: ${origin}`);
        callback(null, ok); // false → no CORS headers (browser blocks), no 500
      })
      .catch(() => callback(null, false));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // allowedHeaders intentionally omitted → the cors package echoes whatever
  // headers the browser asks for in the preflight (Authorization,
  // x-company-id, x-webhook-key, …). Adding a new custom header can never
  // break CORS again.
  exposedHeaders: ['Content-Disposition', 'RateLimit-Remaining', 'RateLimit-Reset', 'X-Total-Count', 'X-Page', 'X-Limit', 'X-Total-Pages', 'X-Has-More'],
  maxAge: 86400,               // browsers cache the preflight for 24h
  optionsSuccessStatus: 204,
};

const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      isOriginAllowed(origin)
        .then((ok) => (ok ? callback(null, true) : callback(new Error(`CORS blocked: ${origin}`))))
        .catch(() => callback(new Error(`CORS blocked: ${origin}`)));
    },
    credentials: true,
  },
  allowUpgrades: true,
  transports: ['websocket', 'polling'],
  pingTimeout: 60000,
  pingInterval: 25000,
});

// ── Redis adapter — makes Socket.IO events work across MULTIPLE processes ────
// FIX ("fix all problems" — the PM2 restart gap): a plain `pm2 restart` on a
// single fork-mode process always has a few-second gap where nothing is
// listening (Nginx correctly returns "no live upstreams"/503 during that
// window — this is not a bug, just unavoidable with exactly one process).
// The real fix is PM2 cluster mode with multiple instances, so PM2 can
// restart them one at a time (zero-downtime `pm2 reload`) — but Socket.IO
// by default only knows about connections on ITS OWN process, so a message
// emitted on instance A would never reach a client connected to instance B.
// This adapter fixes that by using Redis pub/sub to broadcast Socket.IO
// events to ALL instances, regardless of which one a given client is
// attached to — a hard requirement before cluster mode can work correctly
// for this app's real-time WhatsApp/lead notifications.
//
// Fails open like every other Redis use in this codebase: if Redis is down
// or the adapter package isn't installed yet, Socket.IO just runs in its
// default single-process mode — fine for fork mode, a real limitation only
// once you actually switch to cluster mode.
(async () => {
  try {
    const { createAdapter } = require('@socket.io/redis-adapter');
    const { redisClient } = require('./middlewares/rateLimiter');
    const pubClient = redisClient.duplicate();
    const subClient = redisClient.duplicate();
    await Promise.all([pubClient.connect(), subClient.connect()]);
    io.adapter(createAdapter(pubClient, subClient));
    console.log('✅ Socket.IO Redis adapter attached — safe for PM2 cluster mode');
  } catch (err) {
    console.warn(
      '⚠️  Socket.IO Redis adapter not attached (Redis unavailable, or run `npm install` to' +
      ' pick up @socket.io/redis-adapter) — falling back to single-process mode. This is fine' +
      ' under PM2 fork mode (one instance); do NOT switch to PM2 cluster mode until this' +
      ' attaches successfully, or real-time events will randomly miss clients on other instances.',
      err.message,
    );
  }
})();

// ── Public website-lead webhook — accepts leads from ANY landing-page origin ──
// MUST be registered BEFORE the global allowlisted CORS below. Landing pages
// live on arbitrary customer domains, so this endpoint sets permissive CORS
// headers and answers its own preflight. If it were registered after the
// global `app.options()` catch-all, that allowlist would reject the preflight
// first (No 'Access-Control-Allow-Origin' header) and the lead POST would be
// blocked by the browser. Body is parsed inline because the global JSON parser
// is registered further down. Secret verification inside the controller is the
// real security gate — CORS here is intentionally open.
function openCors(req, res, next) {
  const origin = req.headers.origin;
  res.header('Access-Control-Allow-Origin',  origin || '*');
  res.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.header('Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] || 'Content-Type, x-webhook-key');
  res.header('Access-Control-Max-Age', '86400');
  res.header('Vary', 'Origin, Access-Control-Request-Headers');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  req._publicCors = true; // skip the allowlisted CORS below
  next();
}

app.use('/website-webhook', openCors, express.json(), websiteWebhookRoute);

// ── Public Google-Ads / custom-site lead webhook — open CORS ─────────────────
// Website forms (e.g. skyupdigitalsolutions.com) POST here from the browser and
// send the campaign key in the `x-webhook-key` header. That custom header makes
// the browser send a preflight, which the global allowlisted CORS rejected
// ("x-webhook-key is not allowed by Access-Control-Allow-Headers"). Answer the
// preflight here, BEFORE the global CORS. The key check in the controller is
// the real security gate — CORS here is intentionally open (same as
// /website-webhook above). The POST itself continues to the route at line
// `app.use('/', googleWebhookRoute)` further down.
app.use('/google-webhook', openCors);

// ── CORS must be first ────────────────────────────────────────────────────────
app.use((req, res, next) => (req._publicCors ? next() : cors(corsOptions)(req, res, next)));
app.options(/(.*)/, (req, res, next) => (req._publicCors ? next() : cors(corsOptions)(req, res, next)));

// ── Body parsers ──────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  express.json({
    limit: '1mb',
    verify: (req, res, buf) => { req.rawBody = buf; },
  })(req, res, next);
});
app.use(express.urlencoded({ extended: true }));
app.use(express.text({ type: "text/plain", limit: "5mb" }));

// ── Strip Mongo operator/dotted keys from body & params (OWASP A03 · A.8.28) ──
// Mounted AFTER parsers (so req.body exists) and BEFORE routes. Express-5 safe:
// it mutates in place and never reassigns the read-only req.query getter.
app.use(nosqlSanitize());

// Request timing: logs slow requests + a 5-minute "where did the time go" summary (see middlewares/requestTiming.js)
app.use(require('./middlewares/requestTiming'));

app.use(generalLimiter);

// ── Static file serving ───────────────────────────────────────────────────────
app.use('/recordings',    express.static(path.join(__dirname, 'uploads/recordings')));
// FIX: was path.join(__dirname, 'public/uploads/logos') — that folder doesn't exist.
// Local uploads land in uploads/logos/; Cloudinary URLs are absolute and don't hit this.
app.use('/uploads/logos', express.static(path.join(__dirname, 'uploads/logos')));

const SERVE_FRONTEND = process.env.SERVE_FRONTEND === 'true';
if (SERVE_FRONTEND) {
  const distPath = path.join(__dirname, 'dist');
  app.use(express.static(distPath));
  console.log(`🌐 Serving React frontend from: ${distPath}`);
}

app.get('/', (req, res) => {
  if (SERVE_FRONTEND) return res.sendFile(path.join(__dirname, 'dist', 'index.html'));
  res.send('Server is running');
});

app.get('/api/health', (req, res) =>
  res.json({ status: 'ok', timestamp: new Date().toISOString() })
);

// ── Webhook Routes (public — no auth) ────────────────────────────────────────
app.use('/meta',          metaWebhookRoute);
app.use('/linkedin',      linkedinWebhookRoute);
app.use('/msg91-webhook', msg91WebhookRoute);
app.use('/wa-webhook',    whatsappRoutes);

// NOTE: /website-webhook is registered EARLIER (before the global CORS) so its
// permissive cross-origin headers and preflight response are not overridden or
// rejected by the origin allowlist. See the block above `app.use(cors(...))`.

// ── API Routes ────────────────────────────────────────────────────────────────
// ── One-time migration: marketing-only admins → role:marketing_user ───────────
// Runs once after DB connects. Safe to run on every deploy (no-op when done).
const runMarketingRoleMigration = async () => {
  try {
    const Admin = require("./models/Admin");
    const result = await Admin.updateMany(
      { marketingAccess: true, role: { $in: ["admin", "sub_admin"] } },
      { $set: { role: "marketing_user" } }
    );
    if (result.modifiedCount > 0) {
      console.log("[Migration] marketing_user role: updated " + result.modifiedCount + " admin(s) → marketing_user");
    }
  } catch (e) {
    console.warn("[Migration] marketing_user role migration failed (non-fatal):", e.message);
  }
};

app.use('/api/marketing-panel',     require('./routes/marketingPanel'));
app.use('/api/meta-config',         metaConfigRoute);
app.use('/api/linkedin-config',     linkedinConfigRoute);
app.use('/api/meta-qualification',  require('./routes/metaQualification'));
app.use('/api/superadmin',          superAdminRoute);
app.use('/api/developer',           developerRoutes);
app.use('/api/admin',               adminRoute);
app.use('/api/auth',                authRoute);
app.use('/api/terms',               require('./routes/termsRoute'));
// ── Personal-data access auditing (A.8.15 / A.8.16) ──────────────────────────
// Mounted at the router level so every current and future lead/report endpoint
// is logged automatically — see middlewares/accessAudit.js.
app.use('/api/lead',                leadAIRoute);                                         // AI routes FIRST — avoids /:id catch-all in leadRoute swallowing /ai-report
app.use('/api/quotations', require('./routes/quotationRoutes'));   // Quotation maker (web app)
app.use('/api/lead',                auditAccess({ resourceType: 'Lead' }), leadRoute);
app.use('/api/project',             projectRoute);
app.use('/api/attendance',          attendanceRoute);
app.use('/api/razorpay',            razorpayRoute);
app.use('/api/trial',               trialRoute);
app.use('/api/google-ads-config',   googleAdsConfigRoute);
app.use('/api/google-analytics',    googleAnalyticsRoute);
app.use('/api/google-ads-api',      googleAdsApiRoute);
app.use('/',                        googleWebhookRoute);
app.use('/api/daily-report',                                   dailyReportRoute);
app.use('/api/developer/companies/:companyId/daily-report',    dailyReportRoute);
app.use('/api/finance',                                         require('./routes/financeRoute'));            // Finance — employee payment follow-ups only
app.use('/api/finance-panel',                                   require('./routes/financePanelAuth'));        // Finance Panel — sign-in (/login, /me)
app.use('/api/finance-panel',                                   require('./routes/financeInvoiceRoutes'));    // Finance Panel — invoices / payments / follow-ups
app.use('/api/developer/companies/:companyId/finance',          require('./routes/financeInvoiceRoutes'));
app.use('/api/finance-panel/hr',                                require('./routes/financeHrRoutes'));    // Finance HR: employees, salary, tools, notes
app.post('/api/finance-sheet-hook/:companyId', require('./controllers/financeVoucherSheetController').hook);   // Google Sheet → vouchers: instant sync (secret-checked)
app.use('/api/developer/companies/:companyId/finance/hr',       require('./routes/financeHrRoutes'));    // Finance HR (developer, per company)
app.use('/api/website-config',      websiteConfigRoute);
app.use('/api/chat',                chatRoutes);
app.use('/api/email-campaign',      emailCampaignRoute);
app.use('/api/email',               emailHistoryRoute);
app.use('/api/festival-campaigns',  festivalCampaignRoute);
app.use('/api/sms-campaign',          smsCampaignRoute);
app.use('/api/sms-campaign/employee', smsCampaignEmployeeRoute);
app.use('/api/sms',                 smsHistoryRoute);
app.use('/api/sms-config',          require('./routes/smsConfig'));
app.use('/api/privacy',             privacyRoute);
app.use('/api/subscription',        subscriptionRoute);
// NEW
app.use('/api/addons',              addonRoutes);
app.use('/api/benefits',            benefitRoutes);
app.use('/api/whatsapp',            whatsappRoutes);
app.use('/api/reports',             require('./routes/reportRoutes'));
app.use('/api/nurture',             require('./routes/nurtureRoute'));
app.use('/api/call-logs',           require('./routes/mobileCallLog'));
app.use('/api/agent-push',          require('./routes/agentPushRoutes'));   // /agent web app: closed-app notifications (web push)
app.use('/api/transcription',       require('./routes/transcription'));
// Per-company CRM customization (statuses, outcomes, modules, workflows, …)
// Team Lead hierarchy (admin team setup + Team Lead "My Team" APIs)
try {
  app.use('/api/team', require('./routes/teamRoute'));
} catch (e) {
  console.error('⚠️  /api/team not mounted:', e.message);
}
try {
  app.use('/api/customization', require('./routes/customizationRoute'));
} catch (e) {
  console.error('⚠️  /api/customization not mounted:', e.message);
}

// ── BullMQ queue progress & control routes ────────────────────────────────────
// Optional module — only mounted when routes/queueRoutes.js is present.
if (require('fs').existsSync(path.join(__dirname, 'routes', 'queueRoutes.js'))) {
  try {
    app.use('/api/queue', require('./routes/queueRoutes'));
  } catch (e) {
    console.warn('⚠️  /api/queue disabled —', e.message);
  }
}

// ── APK Download Routes ───────────────────────────────────────────────────────
// Always serves the NEWEST .apk in /public (by upload time), whatever its file
// name — e.g. SkyUpCRM-v1.1.0.apk or skyupcrm.apk. Previously only the fixed
// name skyupcrm.apk was served, so a newly uploaded build with a different
// name was ignored and phones kept getting the old app. Responses are never
// cached and the link carries a version stamp, so browsers can't reuse an old
// download either.
function latestApk() {
  const fs = require('fs');
  const dir = path.join(__dirname, 'public');
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.apk'))
      .map((f) => {
        const st = fs.statSync(path.join(dir, f));
        return { file: f, full: path.join(dir, f), mtime: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtime - a.mtime);
    if (!files.length) return null;
    const top = files[0];
    const m = /v?(\d+\.\d+(?:\.\d+)?)/i.exec(top.file);
    top.version = m ? m[1] : null;
    return top;
  } catch { return null; }
}

app.get('/download', (req, res) => {
  const apk = latestApk();
  if (!apk) return res.status(404).json({ message: 'APK not found' });
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    Pragma: 'no-cache',
    Expires: '0',
    'Content-Type': 'application/vnd.android.package-archive',
  });
  const name = apk.version ? `SkyUpCRM-v${apk.version}.apk` : 'SkyUpCRM.apk';
  res.download(apk.full, name, { cacheControl: false, lastModified: false, etag: false }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ message: 'APK not found' });
  });
});

app.get('/install', (req, res) => {
  const apk = latestApk();
  const ver = apk ? (apk.version ? `Version ${apk.version}` : 'Latest version') : 'Not available yet';
  const when = apk ? new Date(apk.mtime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const sizeMb = apk ? (apk.size / 1048576).toFixed(1) + ' MB' : '';
  const href = apk ? `/download?v=${Math.round(apk.mtime)}` : '#';
  res.set({ 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', Pragma: 'no-cache', Expires: '0' });
  res.send(`
    <!DOCTYPE html>
    <html>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Cache-Control" content="no-store" />
        <title>Install SkyUp CRM</title>
        <style>
          * { margin: 0; padding: 0; box-sizing: border-box; }
          body { font-family: Arial, sans-serif; background: #f0f4ff; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
          .card { background: white; padding: 35px 30px; border-radius: 20px; max-width: 400px; width: 100%; box-shadow: 0 8px 30px rgba(0,0,0,0.12); text-align: center; }
          .logo { font-size: 48px; margin-bottom: 10px; }
          h1 { color: #1a1a2e; font-size: 24px; margin-bottom: 5px; }
          .version { color: #555; font-size: 14px; font-weight: bold; }
          .meta { color: #999; font-size: 12px; margin: 4px 0 25px; }
          .btn { background: #4f46e5; color: white; padding: 16px 40px; border-radius: 12px; text-decoration: none; font-size: 18px; font-weight: bold; display: inline-block; margin-bottom: 25px; }
          .btn.off { background: #9ca3af; pointer-events: none; }
          .steps { text-align: left; background: #f8f9ff; padding: 20px; border-radius: 12px; }
          .steps p { font-weight: bold; margin-bottom: 10px; color: #333; }
          .step { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; color: #555; font-size: 15px; }
          .note { margin-top: 14px; font-size: 12px; color: #b45309; background: #fffbeb; padding: 10px; border-radius: 10px; text-align: left; }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="logo">📱</div>
          <h1>SkyUp CRM</h1>
          <p class="version">${ver} • Android</p>
          <p class="meta">${apk ? `Updated ${when} • ${sizeMb}` : ''}</p>
          <a class="btn ${apk ? '' : 'off'}" href="${href}">⬇️ Download App</a>
          <div class="steps">
            <p>📋 How to Install:</p>
            <div class="step">1️⃣ Tap Download App above</div>
            <div class="step">2️⃣ Open the downloaded APK file</div>
            <div class="step">3️⃣ Allow unknown sources if asked</div>
            <div class="step">4️⃣ Tap Install ✅</div>
          </div>
          <div class="note">If Android says <b>"App not installed"</b>, uninstall the old SkyUp CRM first, then install this one.</div>
        </div>
      </body>
    </html>
  `);
});

if (SERVE_FRONTEND) {
  app.get('/{*splat}', (req, res) => {
    res.sendFile(path.join(__dirname, 'dist', 'index.html'));
  });
}

// /agent web app: employee-room alerts also go out as web push (services/agentPushService.js)
require("./services/agentPushService").attachToSocket(io);
app.set("io", io);
global._io = io;

initSocket(io);

connectDB().then(() => {
  // Migrate any marketing-only admins that still have role:admin → marketing_user
  runMarketingRoleMigration();

  // ── Backfill createdBy on campaign configs ──────────────────────────────────
  // Assigns all unowned Meta/Google/Website configs to the first-created admin
  // in their company. Safe to run on every deploy — skips already-owned configs.
  (async function backfillConfigOwnership() {
    try {
      const MetaConfig      = require("./models/MetaConfig");
      const GoogleAdsConfig = require("./models/GoogleAdsConfig");
      const WebsiteConfig   = require("./models/WebsiteConfig");
      const Admin           = require("./models/Admin");
      const Company         = require("./models/Company");

      const companies = await Company.find({ isActive: true }).select("_id").lean();
      let totalUpdated = 0;

      for (const company of companies) {
        // Oldest admin (by createdAt) in this company — most likely the original owner.
        const firstAdmin = await Admin.findOne({ company: company._id, role: "admin" })
          .sort({ createdAt: 1 })
          .select("_id name")
          .lean();

        if (!firstAdmin) continue; // no plain admin yet — skip

        for (const Model of [MetaConfig, GoogleAdsConfig, WebsiteConfig]) {
          const result = await Model.updateMany(
            { company: company._id, $or: [{ createdBy: null }, { createdBy: { $exists: false } }] },
            { $set: { createdBy: firstAdmin._id } }
          );
          totalUpdated += result.modifiedCount;
        }
      }

      if (totalUpdated > 0) {
        console.log("🔧 Backfilled createdBy on " + totalUpdated + " campaign config(s) to first-created admin.");
      }
    } catch (e) {
      console.warn("⚠️  backfillConfigOwnership:", e.message);
    }
  })();

  const PORT = process.env.PORT || 5000;
  server.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log(`🛡️  Trust proxy:       enabled (1 hop)`);
    console.log(`🎙️  Recordings served at: /recordings/`);
    console.log(`🔐 BIP39 zero-knowledge encryption: enabled`);
    console.log(`📋 Privacy API:       /api/privacy`);
    console.log(`💳 Subscription API:  /api/subscription`);
    console.log(`📦 Addon API:         /api/addons`);
    console.log(`🎁 Benefit API:       /api/benefits`);
    console.log(`🌐 Frontend served:   ${SERVE_FRONTEND ? 'YES (from dist/)' : 'NO (separate Render service)'}`);
    console.log(`🔒 CORS origins:      ${staticAllowedOrigins.length} static + *.skyupcrm.com / *.skyupdigitalsolutions.com + registered websites`);
    // ── STAND-BY / MIGRATION SWITCH ─────────────────────────────────────────────
    // DISABLE_BACKGROUND_JOBS=true starts the API WITHOUT any scheduled job (reminders, Meta sync, automatic
    // WhatsApp/e-mail, AI analysis, daily reports …). Use it to boot a second copy of the backend for testing
    // (e.g. while moving servers) without it duplicating what the live server sends. Leave it unset on the live server.
    const JOBS_DISABLED = String(process.env.DISABLE_BACKGROUND_JOBS || '').toLowerCase() === 'true';
    if (JOBS_DISABLED) {
      console.log('⏸️  DISABLE_BACKGROUND_JOBS=true — API is up, but NO scheduled jobs run on this server.');
    } else {
    startSubscriptionExpiryJob();
    startTrialExpiryJob();   // NEW — emails customers when their 7-day trial lapses
    startIdleJob();
    startLeadAlertsJob();
    startUsageResetJob();   // NEW
    startLimitOverrideExpiryJob();  // NEW — reverts expired priced limit overrides
    startAddonExpiryJob();          // NEW — marks expired add-ons (incl. 30-day credit packs) as expired
    startMeetingReminderJob();      // NEW — day-before + meeting-day WhatsApp/email reminders
    startFollowUpReminderJob();     // NEW — WhatsApp/email reminders to leads with due follow-ups (9:30 AM & 8:30 PM IST)

    // ── Lead Nurture Sequence ─────────────────────────────────────────────────
    // Cron fires at 11:00 AM IST daily. Immediate trigger fires on every lead
    // status change via triggerNurtureForLead() in leadController.js.
    // Gated to company 6a22662b7aea6e4034f44aae + leadNurtureSequence feature
    // toggle. Enable the toggle from Developer > Company Details panel.
    startNurtureSequenceJob();   // 11:00 AM IST daily
    startMetaAutoSyncJob();
    startTemplateSyncJob();      // hourly — keeps WhatsApp template cache fresh from MSG91
    startDailyReportJob();         // Sends daily Telegram performance report at each company's configured time
    startFollowUpPingJob();        // 9 AM: follow-up list · 4 PM: called vs not-called
    startLeadAIAnalysisJob();     // AI Lead Outcome Intelligence — processes pending analyses every 2 min
    startFestivalCampaignJob();   // Festival Campaigns — checks every 15 min (IST) for scheduled festive blasts due today
    startToolRenewalJob();        // Finance Dashboard — subscription renewal reminders
    startRecurringBillingJob();   // Finance Dashboard — recurring client charges due (reminder only)
    startVoucherSheetJob();       // Finance Dashboard — Google Sheet → payment vouchers (live sync)
    startPmSyncJob();             // Skyup: CRM ↔ project management sync (nightly 2:30 AM IST)
    startFinanceFollowUpJob();    // Finance Dashboard — payment follow-up reminders (every 15 min, from 9:30 AM IST)
    startScreenshotAutoJob();     // Auto WhatsApp Screenshot AI — sweeps for unread screenshots (every 5 min)
    startLeadAutoAnalysisJob();   // Auto AI Intelligence — queues analyses for new / changed leads (every 5 min)
    startScreenshotRetentionJob();// Screenshot images deleted after 7 days (hourly)
    }
    // MSG91 inbound: webhook-only mode — no polling needed
    const { checkFCMHealth } = require('./services/fcmService');
    checkFCMHealth();
  });
});

// ── Keep-alive ping (prevents Render free tier cold starts) ──────────────────
// Pings /api/health every 10 minutes so the server never sleeps.
if (process.env.RENDER_EXTERNAL_URL) {
  const PING_URL = `${process.env.RENDER_EXTERNAL_URL}/api/health`;
  setInterval(() => {
    fetch(PING_URL)
      .then(() => console.log('🏓 Keep-alive ping sent'))
      .catch((err) => console.warn('⚠️  Keep-alive ping failed:', err.message));
  }, 10 * 60 * 1000); // every 10 minutes
  console.log(`🏓 Keep-alive enabled → ${PING_URL}`);
}

// ── Global error handler ────────────────────────────────────────────────────
// Must be after all routes. Returns safe responses, never stack traces.
app.use(errorHandler);

// ── Start BullMQ workers ──────────────────────────────────────────────────────
// Workers resume any pending jobs from before a server restart automatically.
// Optional module — only started when ./queues (file or folder) is present.
{
  const fs_ = require('fs');
  const hasQueues = fs_.existsSync(path.join(__dirname, 'queues.js')) || fs_.existsSync(path.join(__dirname, 'queues'));
  if (hasQueues) {
    try {
      const { initQueues } = require('./queues');
      initQueues();
    } catch (e) {
      console.error('BullMQ init error:', e.message);
    }
  }
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────
const { redisClient } = require('./middlewares/rateLimiter');

async function gracefulShutdown(signal) {
  console.log(`\n${signal} received — shutting down gracefully...`);
  try {
    if (redisClient.isReady) {
      await redisClient.quit();
      console.log('✅ Redis connection closed.');
    }
  } catch (err) {
    console.error('Redis quit error:', err.message);
  }
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

// ── Process-level safety net ──────────────────────────────────────────────────
// Previously there was no handler for unhandled promise rejections or uncaught
// exceptions. A single stray rejection (e.g. a background job or fire-and-forget
// .catch() that was missed) could crash the entire Render process and take down
// the whole API. These handlers log the error with a full stack so it's visible
// in Render logs, without killing the server for a recoverable rejection.
process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ UNHANDLED PROMISE REJECTION:', reason);
  // Intentionally NOT exiting — log and keep serving. Investigate via the stack.
});

process.on('uncaughtException', (err) => {
  console.error('❌ UNCAUGHT EXCEPTION:', err && err.stack ? err.stack : err);
  // An uncaught synchronous exception can leave the process in an undefined
  // state. Log it; let Render's own restart policy handle a hard crash if the
  // process actually becomes unstable. Do not silently swallow.
});
