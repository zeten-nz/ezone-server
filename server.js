/**
 * ============================================================
 * EZONE WARRANTY MANAGEMENT SYSTEM — Production Entry Point
 * ============================================================
 *
 * Production improvements applied in this file:
 *
 *  1. ENV VALIDATION      — validateEnv() runs before anything else so the
 *                           server refuses to start with missing config.
 *
 *  2. HELMET              — Sets ~14 security-oriented HTTP response headers
 *                           (X-Frame-Options, X-XSS-Protection, HSTS, etc.)
 *                           to harden the app against common web attacks.
 *
 *  3. CORS FROM ENV       — Allowed origins are read from ALLOWED_ORIGINS in
 *                           .env instead of accepting every origin. Prevents
 *                           cross-site request forgery from unknown domains.
 *
 *  4. COMPRESSION         — Gzip-compresses all responses. Reduces payload
 *                           size by 60–70%, which matters for the Excel exports.
 *
 *  5. MORGAN LOGGING      — Logs every HTTP request. Uses 'combined' format
 *                           (Apache-style) in production for audit trails, and
 *                           'dev' format locally for readability.
 *
 *  6. RATE LIMITING       — Two limiters:
 *                             • Global:  100 req / 15 min per IP (all /api routes)
 *                             • Auth:     10 req / 15 min per IP (login endpoint)
 *                           Protects against brute-force and credential-stuffing.
 *
 *  7. BODY SIZE LIMIT     — express.json / urlencoded capped at 10 MB to
 *                           prevent JSON-bomb denial-of-service attacks.
 *
 *  8. TRUST PROXY         — Required when running behind Nginx. Without it,
 *                           req.ip always shows 127.0.0.1, breaking rate limiting.
 *
 *  9. /health ENDPOINT    — Standard health-check route used by Nginx, PM2,
 *                           load balancers, and uptime monitors.
 *
 * 10. 404 HANDLER         — Explicit "not found" response for unknown routes
 *                           instead of silent hangs or empty responses.
 *
 * 11. CENTRALIZED ERRORS  — errorHandler middleware receives all next(err) calls
 *                           from controllers and returns a consistent JSON shape.
 *                           Suppresses stack traces in production.
 *
 * 12. GRACEFUL SHUTDOWN   — On SIGTERM / SIGINT (sent by PM2, systemd, or
 *                           Ctrl+C), the server stops accepting new connections
 *                           and waits for in-flight requests to finish before
 *                           exiting. Prevents lost requests during deploys.
 *                           Hard-kills after 10 s in case of a hang.
 *
 * 13. UNHANDLED REJECTIONS — process.on('unhandledRejection') catches async
 *                           errors that escaped every try/catch block, logs them,
 *                           and exits cleanly (PM2 will restart).
 *
 * 14. UNCAUGHT EXCEPTIONS — Synchronous errors that bypass all handlers are
 *                           caught, logged, and cause a controlled exit.
 * ============================================================
 */

// Load .env FIRST — every other module reads process.env
require('dotenv').config();

// Validate required env vars immediately — fail fast before binding anything
const { validateEnv } = require('./middleware/validateEnv');
validateEnv();

const express  = require('express');
const cors     = require('cors');
const helmet   = require('helmet');
const compression = require('compression');
const morgan   = require('morgan');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const jwt = require('jsonwebtoken');

const { initializeDatabase, pool }    = require('./config/database');
const authRoutes                      = require('./routes/authRoutes');
const userRoutes                      = require('./routes/userRoutes');
const warrantyRoutes                  = require('./routes/warrantyRoutes');
const registrationRequestRoutes       = require('./routes/registrationRequestRoutes');
const branchRoutes                    = require('./routes/branchRoutes');
const productRoutes                   = require('./routes/productRoutes');
const brandRoutes                     = require('./routes/brandRoutes');
const reportsRoutes                   = require('./routes/reportsRoutes');
const carRoutes                       = require('./routes/carRoutes');
const catalogSyncRoutes               = require('./routes/catalogSyncRoutes');
const inventoryRoutes                 = require('./routes/inventoryRoutes');
const pointsRoutes                    = require('./routes/pointsRoutes');
const exportCsvRoutes                 = require('./routes/exportCsvRoutes');
const { exportWarrantyForms, exportByBranch, exportEmployeeData } =
  require('./controllers/excelController');
const { verifyToken, authorizeRole }  = require('./middleware/auth');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');

const app = express();

// ── [1] TRUST PROXY ──────────────────────────────────────────────────────────
// When Nginx sits in front of Node, the real client IP arrives in
// X-Forwarded-For. Without trust proxy, req.ip is always 127.0.0.1,
// which breaks rate limiting (all clients share one bucket).
// '1' means trust exactly one hop (the Nginx instance).
app.set('trust proxy', 1);

// ── [2] SECURITY HEADERS (Helmet) ────────────────────────────────────────────
// Helmet applies a suite of HTTP headers in a single call:
//   Content-Security-Policy, X-Frame-Options, Strict-Transport-Security,
//   X-Content-Type-Options, X-XSS-Protection, Referrer-Policy, and more.
app.use(helmet());

// ── [3] CORS — restrict to known origins ─────────────────────────────────────
// ALLOWED_ORIGINS in .env is a comma-separated list:
//   ALLOWED_ORIGINS=http://localhost:5173,https://yourdomain.com
//
// Requests with no Origin header (curl, Postman, mobile apps hitting the API
// directly) are still allowed — origin: null means it's not a browser request,
// so CORS does not apply.
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : [];
const isProduction = process.env.NODE_ENV === 'production';

app.use(
  cors({
    origin: (origin, callback) => {
      // No origin = non-browser client (Postman, mobile app, server-to-server)
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      // "No ALLOWED_ORIGINS configured = allow anything" is a development-only
      // convenience. It never applies in production: validateEnv() (see
      // middleware/validateEnv.js) already refuses to start in production
      // with an empty ALLOWED_ORIGINS, and this check is a second, explicit
      // guard against ever silently falling open — no wildcard fallback.
      if (!isProduction && allowedOrigins.length === 0) return callback(null, true);
      callback(new Error(`CORS: origin '${origin}' not allowed`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Language']
  })
);

// ── [4] RESPONSE COMPRESSION ─────────────────────────────────────────────────
// Compresses responses with gzip/deflate before they leave Node.
// Especially valuable for the Excel export endpoints and large JSON lists.
app.use(compression());

// ── [5] HTTP REQUEST LOGGING (Morgan) ────────────────────────────────────────
// 'combined' = Apache-style log (includes IP, user-agent, referrer) — ideal
//              for production log aggregators (ELK, CloudWatch, Papertrail).
// 'dev'      = concise colored output — only for local development.
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// ── [6a] GLOBAL RATE LIMITER ──────────────────────────────────────────────────
// 100 requests per 15 minutes per IP across all /api routes.
// Returns 429 Too Many Requests when exceeded.
//
// /api/reports is exempted here and given its own, more generous limiter
// below: the reports dashboard legitimately fires ~10 concurrent GET
// requests per render (one per report/statistic section — dashboard totals,
// points leaderboard, top warehouses, recent activity, etc.) and again on
// every period change, all from an already-authenticated, ADMIN-only route.
// A single admin exploring a few time periods can exceed 100 requests in
// well under 15 minutes on completely legitimate traffic — that's the
// reported "reports page randomly returns 429," not abuse. req.originalUrl
// is used (not req.path) since this middleware is mounted at '/api' and
// req.path would already have that prefix stripped.
//
// Keying (Dec 2026, ~100 installers): Uzbek mobile carriers put many
// subscribers behind one CGNAT IP, so a pure per-IP bucket of 100 let a
// handful of installers filling forms (brand lists, product/car search per
// keystroke) exhaust it for EVERYONE on that carrier. Requests carrying a
// VALID JWT are now bucketed per user; only anonymous traffic (and forged /
// expired tokens, which fail verification) falls back to the per-IP bucket.
// jwt.verify is a cheap HMAC check — it cannot be bypassed by sending random
// tokens, since an invalid token is keyed by IP like any anonymous request.
const RATE_WINDOW_MS = 15 * 60 * 1000;
const userOrIpKey = (req) => {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    try {
      const { id } = jwt.verify(header.slice(7), process.env.JWT_SECRET);
      if (id) return `user:${id}`;
    } catch {
      // invalid/expired token → treated as anonymous below
    }
  }
  return `ip:${ipKeyGenerator(req.ip)}`;
};
const globalLimiter = rateLimit({
  windowMs: RATE_WINDOW_MS,
  // Per authenticated user: ~1 request/second sustained is far above any
  // human form-filling pace, still a hard cap on a runaway client.
  // Anonymous per-IP traffic gets a lower (but CGNAT-tolerant) ceiling.
  limit: (req) => (userOrIpKey(req).startsWith('user:') ? 1000 : 300),
  keyGenerator: userOrIpKey,
  standardHeaders: true,      // Sends RateLimit-* response headers (RFC 6585)
  legacyHeaders: false,       // Omits deprecated X-RateLimit-* headers
  skip: (req) => req.originalUrl.startsWith('/api/reports'),
  message: { success: false, message: 'Too many requests, please try again in 15 minutes.', errorCode: 'TOO_MANY_REQUESTS' }
});
app.use('/api', globalLimiter);

// Reports-specific limiter — still a real, enforced cap (protects against a
// genuine runaway loop or bug), just sized for this route's actual usage
// pattern instead of the public-facing default. Every /api/reports endpoint
// already requires verifyToken + authorizeRole('ADMIN'), so this is not a
// wider-open door than the rest of the API, just a correctly-sized one.
const reportsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests, please try again in 15 minutes.' }
});
app.use('/api/reports', reportsLimiter);

// ── [6b] AUTH-SPECIFIC RATE LIMITER ──────────────────────────────────────────
// The login endpoint is the primary target for credential-stuffing attacks.
// Applied ONLY to the credential endpoints (login/register) — it used to wrap
// all of /api/auth, so every page's profile/avatar fetch (/auth/profile,
// /auth/profile/photo) burned the 10-per-IP login budget and a shared
// carrier IP locked everyone out of logging in.
// Only FAILED attempts count (skipSuccessfulRequests), and the bucket is
// per IP + username, so brute-forcing one account is still capped at 10
// failures / 15 min while many installers behind one IP can all sign in.
const authLimiter = rateLimit({
  windowMs: RATE_WINDOW_MS,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${String(req.body?.username || '').trim().toLowerCase()}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts, please try again in 15 minutes.', errorCode: 'TOO_MANY_REQUESTS' }
});

// ── [7] BODY PARSERS ─────────────────────────────────────────────────────────
// 10 MB limit prevents JSON-bomb / large-payload DoS attacks.
// urlencoded is added for completeness (form POST support).
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ── [9] HEALTH CHECK ─────────────────────────────────────────────────────────
// Used by:
//   • Nginx upstream checks      → upstream ezone { server 127.0.0.1:5000; }
//   • PM2 health checks          → ecosystem.config.js listen_timeout
//   • Uptime monitors            → UptimeRobot, Better Uptime, etc.
//   • Container orchestrators    → Docker HEALTHCHECK, Kubernetes liveness probe
//
// Returns 200 with uptime and environment — enough for a monitor to confirm
// the Node process is alive and serving without hitting the database.
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development'
  });
});

// ── API ROUTES ────────────────────────────────────────────────────────────────
// Login/register get the stricter authLimiter (10 FAILED attempts/15 min per IP+username) in addition to
// the global limiter already applied above.
app.post(['/api/auth/login', '/api/auth/register'], authLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/warranty', warrantyRoutes);
app.use('/api/registration-requests', registrationRequestRoutes);
app.use('/api/branches', branchRoutes);
app.use('/api/products', productRoutes);
app.use('/api/brands', brandRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/cars', carRoutes);
app.use('/api/catalog-sync', catalogSyncRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/points', pointsRoutes);
app.use('/api/export-csv', exportCsvRoutes);
// The unauthenticated POST /api/public/customer/warranties phone lookup was
// RETIRED (Beta-1 security decision): phone-based access to customer +
// vehicle + installed-equipment data now requires authentication — see
// GET /api/warranty/lookup in routes/warrantyRoutes.js.
app.get('/api/export/client-warranty.xlsx', verifyToken, authorizeRole('ADMIN'), require('./controllers/clientWarrantyExportController').exportClientWarranty);
app.get('/api/export/warranty', verifyToken, authorizeRole('ADMIN'), exportWarrantyForms);
app.get('/api/export/branch',   verifyToken, authorizeRole('ADMIN'), exportByBranch);
app.get('/api/export/employee', verifyToken, exportEmployeeData);

// Dashboard is defined inline here (no separate controller/route file).
// Pass errors to next(error) so the centralized errorHandler handles them.
//
// NOTE on additive fields (forms_last_14_days / fuel_type_breakdown /
// top_organizations): these were added to give the dashboard real charts
// instead of fabricated numbers. They are pure read-only aggregates over
// existing tables — nothing existing above was renamed, removed, or
// restructured, so no existing consumer of this endpoint breaks.
app.get('/api/dashboard', verifyToken, authorizeRole('ADMIN'), async (req, res, next) => {
  let connection;
  try {
    const { pool } = require('./config/database');
    connection = await pool.getConnection();

    const [employeeCount] = await connection.execute(
      'SELECT COUNT(*) as count FROM users WHERE role = ? AND is_active = ?',
      ['EMPLOYEE', true]
    );

    const [formCount] = await connection.execute(
      'SELECT COUNT(*) as count FROM warranty_forms'
    );

    // reducer_fuel_type_resolved: a warranty has one fuel type for the whole
    // installation (wf.fuel_type) — falls back to the REDUCER equipment
    // row's fuel type, then the oldest legacy flat column, for historical
    // rows that predate whichever redesign last touched fuel type.
    const [recentForms] = await connection.execute(
      `SELECT wf.*, u.full_name as employee_name,
              COALESCE(wf.fuel_type, we.fuel_type, wf.reducer_fuel_type) AS reducer_fuel_type_resolved
       FROM warranty_forms wf
       JOIN users u ON wf.employee_id = u.id
       LEFT JOIN warranty_equipment we ON we.warranty_form_id = wf.id AND we.equipment_type = 'REDUCER'
       ORDER BY wf.created_at DESC
       LIMIT 5`
    );

    const [dailyCounts] = await connection.execute(
      `SELECT DATE(created_at) as date, COUNT(*) as count
       FROM warranty_forms
       WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
       GROUP BY DATE(created_at)`
    );

    // One fuel type per warranty (wf.fuel_type) — falls back to the REDUCER
    // equipment row, then the oldest legacy flat column, so historical rows
    // from either prior redesign still count toward the chart.
    const [fuelTypeRows] = await connection.execute(
      `SELECT COALESCE(wf.fuel_type, we.fuel_type, wf.reducer_fuel_type) AS type, COUNT(*) AS count
       FROM warranty_forms wf
       LEFT JOIN warranty_equipment we ON we.warranty_form_id = wf.id AND we.equipment_type = 'REDUCER'
       WHERE COALESCE(wf.fuel_type, we.fuel_type, wf.reducer_fuel_type) IS NOT NULL
       GROUP BY COALESCE(wf.fuel_type, we.fuel_type, wf.reducer_fuel_type)`
    );

    const [topOrganizationRows] = await connection.execute(
      `SELECT installer_branch as name, COUNT(*) as count
       FROM warranty_forms
       GROUP BY installer_branch
       ORDER BY count DESC
       LIMIT 5`
    );

    // Fill in the full 14-day window with zero-count days so the frontend
    // gets a continuous series (MySQL only returns rows that have data).
    const countsByDate = new Map(
      dailyCounts.map((row) => [
        row.date instanceof Date ? row.date.toISOString().split('T')[0] : row.date,
        row.count,
      ])
    );
    const formsLast14Days = Array.from({ length: 14 }, (_, i) => {
      const date = new Date();
      date.setDate(date.getDate() - (13 - i));
      const isoDate = date.toISOString().split('T')[0];
      return { date: isoDate, count: countsByDate.get(isoDate) || 0 };
    });

    res.json({
      total_employees: employeeCount[0].count,
      total_forms: formCount[0].count,
      recent_forms: recentForms,
      forms_last_14_days: formsLast14Days,
      fuel_type_breakdown: fuelTypeRows,
      top_organizations: topOrganizationRows,
    });
  } catch (error) {
    next(error); // Forward to centralized errorHandler
  } finally {
    // Release in finally, not inline after the queries — a query failure
    // above would otherwise leak this connection permanently (the pool
    // counts it as in-use forever; DB_POOL_SIZE of these and every request
    // hangs on getConnection). Same guarantee productController's mutating
    // handlers already use.
    if (connection) connection.release();
  }
});

// ── [10] 404 HANDLER ─────────────────────────────────────────────────────────
// Must be registered AFTER all routes so it only catches unmatched paths.
// Returns { message: "Route GET /api/foo not found" } instead of a silent hang.
app.use(notFoundHandler);

// ── [11] CENTRALIZED ERROR HANDLER ───────────────────────────────────────────
// Must be registered LAST — Express identifies error middleware by its 4-arg
// signature (err, req, res, next). Handles every next(error) call from all routes.
app.use(errorHandler);

// ── SERVER STARTUP ────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT, 10) || 5000;
// In production the API is only ever reached through nginx (proxy_pass
// http://127.0.0.1:5000), so it binds to loopback. Binding to all
// interfaces left :5000 open to the internet, bypassing HTTPS and letting a
// direct client forge X-Forwarded-For (trust proxy) to dodge rate limits.
// Override with HOST=0.0.0.0 only if a deployment genuinely needs it.
const HOST = process.env.HOST || (isProduction ? '127.0.0.1' : undefined);

const startServer = async () => {
  try {
    // Initialize DB tables and optionally seed mock data before binding the port.
    // This ensures the server is never reachable before the schema is ready.
    //
    // LOAD_MOCK_DATA defaults to false (opt-in, not opt-out) and is hard-disabled
    // in production regardless of its value — a fresh/empty production database
    // must never receive demo accounts with well-known passwords. Development
    // is unaffected: set LOAD_MOCK_DATA=true locally to seed a fresh dev DB.
    const loadMockData = !isProduction && process.env.LOAD_MOCK_DATA === 'true';
    await initializeDatabase(loadMockData);

    // Manual Verification workflow — removes photo uploads that were never
    // attached to a warranty (abandoned form, or replaced before saving).
    // Crash-safe: a bug here must never take down the whole process. A 24h
    // grace period means nothing mid-form-fill is ever at risk.
    const { startManualVerificationUploadCleanupSweep } = require('./services/manualVerificationUploadCleanupSweep');
    startManualVerificationUploadCleanupSweep(pool);

    // Starts the EasyGas catalog sync (brands/products/cars) — same
    // crash-safety contract, safe to start pre-go-live (every cycle just
    // no-ops as a network-error retry until real credentials arrive).
    const { startEasyGasCatalogSyncSweep } = require('./services/easyGasCatalogSyncSweep');
    startEasyGasCatalogSyncSweep(pool);

    const server = app.listen(PORT, HOST, () => {
      console.log(
        `[${new Date().toISOString()}] Server running on ${HOST || '*'}:${PORT} ` +
        `[${process.env.NODE_ENV || 'development'}]`
      );
    });

    // ── [12] GRACEFUL SHUTDOWN ────────────────────────────────────────────────
    // PM2 sends SIGINT on `pm2 reload` / `pm2 stop`.
    // systemd sends SIGTERM on `systemctl stop`.
    // Ctrl+C in development sends SIGINT.
    //
    // server.close() stops accepting new TCP connections and calls back once all
    // existing connections have finished. This prevents in-flight requests from
    // being cut off mid-response during a rolling deploy.
    const shutdown = (signal) => {
      console.log(
        `[${new Date().toISOString()}] ${signal} received — starting graceful shutdown`
      );
      server.close(() => {
        console.log(`[${new Date().toISOString()}] HTTP server closed. Process exiting.`);
        process.exit(0);
      });

      // Safety net: force-kill after 10 s if in-flight requests never finish.
      // This prevents a stuck request from blocking a deploy indefinitely.
      setTimeout(() => {
        console.error('[SHUTDOWN] Forced exit after 10 s timeout');
        process.exit(1);
      }, 10_000);
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT',  () => shutdown('SIGINT'));

  } catch (error) {
    console.error('[STARTUP] Failed to start server:', error);
    process.exit(1);
  }
};

// ── [13] UNHANDLED PROMISE REJECTIONS ────────────────────────────────────────
// Catches async errors that escaped every try/catch (e.g., a controller that
// forgot to await and the promise threw asynchronously).
// In Node 15+, unhandled rejections crash the process by default — this hook
// gives us a log line and controlled exit instead of a silent crash.
process.on('unhandledRejection', (reason, promise) => {
  console.error('[UNHANDLED REJECTION] Promise:', promise, '\nReason:', reason);
  // Exit so PM2 can restart with a clean state rather than running in a
  // potentially corrupt state.
  process.exit(1);
});

// ── [14] UNCAUGHT EXCEPTIONS ─────────────────────────────────────────────────
// Catches synchronous throws that bypassed every try/catch. These are always
// fatal — the application may be in an undefined state. Exit immediately and
// let PM2 restart the process.
process.on('uncaughtException', (error) => {
  console.error('[UNCAUGHT EXCEPTION]', error);
  process.exit(1);
});

startServer();
