import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'path';
import rateLimit from 'express-rate-limit';
import authRoutes from './routes/auth';
import userSettingsRoutes from './routes/userSettings';
import shoppingRoutes from './routes/shopping';
import pantryRoutes from './routes/pantry';
import tasksRoutes from './routes/tasks';
import appointmentsRoutes from './routes/appointments';
import recipesRoutes from './routes/recipes';
import mealPlansRoutes from './routes/mealPlans';
import budgetRoutes from './routes/budget';
import budgetAccountsRoutes from './routes/budgetAccounts';
import familyRoutes from './routes/family';
import dashboardRoutes from './routes/dashboard';
import planningRoutes from './routes/planning';
import dataTransferRoutes from './routes/dataTransfer';
import notificationsRoutes from './routes/notifications';
import familyInvitesRoutes from './routes/familyInvites';
import calendarRoutes from './routes/calendar';
import calendarSourcesRoutes from './routes/calendarSources';
import integrationsRoutes from './routes/integrations';
import rewardsRoutes from './routes/rewards';
import notesRoutes from './routes/notes';
import aiRoutes from './routes/ai';
import categoriesRoutes from './routes/categories';
import kakeiboRoutes from './routes/kakeibo';
import postsRoutes from './routes/posts';
import oidcRoutes from './routes/oidc';
import displayLinksRoutes, { displayPageRouter } from './routes/displayLinks';
import apiTokensRoutes from './routes/apiTokens';
import webhooksRoutes from './routes/webhooks';
import { startWebhookDispatcher } from './lib/webhooks';
import { startGoogleCalendarPush } from './lib/integrationSync';
import { buildOpenApiDocument } from './lib/openapi';
import { loadEnv } from './config/loadEnv';
import logger, { redactPath } from './lib/logger';

loadEnv();

const app = express();
app.set('trust proxy', 1);
const authRateLimitWindowMs = Number.parseInt(process.env.AUTH_RATE_LIMIT_WINDOW_MS || '900000', 10);
const authRateLimitMax = Number.parseInt(process.env.AUTH_RATE_LIMIT_MAX || '10', 10);

const authRateLimiter = rateLimit({
    windowMs: Number.isNaN(authRateLimitWindowMs) ? 900000 : authRateLimitWindowMs,
    max: Number.isNaN(authRateLimitMax) ? 10 : authRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: {
        success: false,
        error: 'Too many authentication attempts. Please try again later.'
    }
});

// Separate, looser limiter for endpoints that trigger OUTBOUND requests (AI
// providers, recipe import, integration test/sync). These can each fan out to a
// user-supplied host, so they get rate-limited to blunt abuse / SSRF probing,
// but the cap stays high enough that normal family use and the CI smoke test
// (which does not hammer these routes) are unaffected. Keyed by IP (default).
const outboundRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    // Reading the list of the family's integrations asks nobody outside, and
    // several pages read it to know what to offer: it does not count.
    skip: (req) => req.method === 'GET' && req.baseUrl === '/api/integrations' && req.path === '/',
    message: {
        success: false,
        error: 'Too many requests. Please try again later.'
    }
});

// A display link is opened without a session, by whoever holds its address.
// Its token cannot be guessed (256 random bits); this only keeps one client
// from hammering the page, which reads the family's whole day each time. A
// screen that reloads every 30 seconds, the fastest allowed, uses 30 of these.
const displayRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Too many requests. Please try again later.',
});

// Middleware
// When the Express server also serves the built client (native Windows install),
// apply an explicit CSP tailored to the SPA instead of helmet's default (which is
// too strict for it) — the Vite build has no inline scripts, but Radix/Recharts
// inject inline styles, recipe images come from arbitrary https URLs (and data
// URLs for avatars), and the app talks to its own origin via fetch + WebSocket.
const spaContentSecurityPolicy = {
    useDefaults: false,
    directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:', 'https:'],
        // 'self' + WebSocket for the app's own API; the two Open-Meteo hosts are
        // the Kiosk weather widget's direct browser fetches (no broad https:).
        'connect-src': ["'self'", 'ws:', 'wss:', 'https://api.open-meteo.com', 'https://geocoding-api.open-meteo.com'],
        'font-src': ["'self'", 'data:'],
        'worker-src': ["'self'"],
        'manifest-src': ["'self'"],
        'object-src': ["'none'"],
        'frame-ancestors': ["'self'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
    },
};

app.use(helmet({
    contentSecurityPolicy: process.env.SERVE_CLIENT_DIR ? spaContentSecurityPolicy : undefined,
}));
// The native (Capacitor) app loads from a fixed local shell origin and
// authenticates with a Bearer token (no cookies), so these are always allowed in
// addition to the configured web origins — the mobile app can then reach any
// server without the user having to touch CORS_ORIGINS.
const APP_SHELL_ORIGINS = ['http://localhost', 'https://localhost', 'capacitor://localhost'];
const corsOrigins = [
    ...(process.env.CORS_ORIGINS?.split(',').map((o) => o.trim()).filter(Boolean)
        || ['http://localhost:5173', 'http://localhost:3000']),
    ...APP_SHELL_ORIGINS,
];
app.use(cors({
    origin: corsOrigins,
    credentials: true,
}));

// Family posts carry a resized photo inline (up to 2 MB as a data URI), so
// that router gets a wider body limit than the rest of the API.
app.use('/api/posts', express.json({ limit: '3mb' }));
// The data import parses a whole family export with its own, much larger limit
// inside its router, after the login and parent checks. It must not be parsed
// here: this runs before authentication, so any anonymous request could make
// the server buffer and parse a body of that size.
const defaultJsonParser = express.json({ limit: '1mb' });
app.use((req, res, next) => (
    req.path.replace(/\/+$/, '').toLowerCase() === '/api/data/import'
        ? next()
        : defaultJsonParser(req, res, next)
));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Request logging
app.use((req, res, next) => {
    const startedAt = Date.now();

    res.on('finish', () => {
        logger.info('http.request', {
            method: req.method,
            // The whole path, not req.path: by now that one is relative to the
            // router that answered, so it read "/" for half the API and held a
            // display link's token on its own, where nothing could recognise it.
            path: redactPath(req.originalUrl.split('?')[0]),
            statusCode: res.statusCode,
            durationMs: Date.now() - startedAt,
            ip: req.ip,
        });
    });

    next();
});

// Health check
app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Android App Links verification: lets https://<your-domain>/join?invite=... open
// the installed app directly instead of the browser. Served only when the operator
// provides the signing certificate's SHA-256 fingerprint(s) (comma-separated,
// colon-hex form) for their own build of the app. Unset = 404, and the links keep
// working normally in the browser.
app.get('/.well-known/assetlinks.json', (req, res) => {
    const fingerprints = (process.env.ANDROID_CERT_SHA256 || '')
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean);
    if (fingerprints.length === 0) {
        return res.status(404).json({ success: false, error: 'Not configured' });
    }

    return res.json([
        {
            // handle_all_urls: App Links (https://<domain>/join... opens the app).
            // get_login_creds: the Play Console "credential sharing" association,
            // so password managers can offer the site's credentials in the app.
            relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
            target: {
                namespace: 'android_app',
                package_name: process.env.ANDROID_PACKAGE_NAME || 'fr.nexaflow.openfamily',
                sha256_cert_fingerprints: fingerprints,
            },
        },
    ]);
});

// API Routes
// Outgoing webhooks follow what is broadcast to the apps (lib/webhooks).
startWebhookDispatcher();
startGoogleCalendarPush();

app.use('/api/auth/login', authRateLimiter);
app.use('/api/auth/register', authRateLimiter);
app.use('/api/auth/logout-all', authRateLimiter);
app.use('/api/auth/oidc/start', authRateLimiter);
app.use('/api/auth/oidc/exchange', authRateLimiter);
app.use('/api/auth/oidc/link', authRateLimiter);
// Outbound-triggering routes: looser limiter applied to the whole path prefix.
app.use('/api/ai', outboundRateLimiter);
app.use('/api/recipes/import-url', outboundRateLimiter);
// A barcode lookup asks Open Food Facts.
app.use('/api/pantry/lookup', outboundRateLimiter);
app.use('/api/integrations', outboundRateLimiter);
// Only the test call is sent on demand; the others are merged by the dispatcher.
app.use('/api/webhooks/:id/test', outboundRateLimiter);
app.use('/api/auth/oidc', oidcRoutes);
// The page behind a display link, and the links' management (parents).
// The description of the API for other programs (lib/openapi, API.md): public,
// like the documentation it is, and free of anything about this server's data.
app.get('/api/openapi.json', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(buildOpenApiDocument());
});
app.use('/api/display', displayRateLimiter, displayPageRouter);
app.use('/api/display-links', displayLinksRoutes);
app.use('/api/api-tokens', apiTokensRoutes);
app.use('/api/webhooks', webhooksRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/auth', userSettingsRoutes);
app.use('/api/shopping', shoppingRoutes);
app.use('/api/pantry', pantryRoutes);
app.use('/api/tasks', tasksRoutes);
app.use('/api/appointments', appointmentsRoutes);
app.use('/api/recipes', recipesRoutes);
app.use('/api/meal-plans', mealPlansRoutes);
app.use('/api/budget', budgetRoutes);
app.use('/api/budget', budgetAccountsRoutes);
app.use('/api/family', familyRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/planning', planningRoutes);
app.use('/api/data', dataTransferRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/invites', familyInvitesRoutes);
// Outside calendars (.ics import, followed addresses) before the public feed routes.
app.use('/api/calendar', calendarSourcesRoutes);
app.use('/api/calendar', calendarRoutes);
app.use('/api/integrations', integrationsRoutes);
app.use('/api/rewards', rewardsRoutes);
app.use('/api/notes', notesRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/categories', categoriesRoutes);
app.use('/api/kakeibo', kakeiboRoutes);

app.use('/api/posts', postsRoutes);
// Static client (all-in-one image, native Windows install): serve the built SPA
// from the same origin as the API, so the app is reachable from any device on
// the LAN via http://<ip>:3000.
if (process.env.SERVE_CLIENT_DIR) {
    const clientDir = path.resolve(process.env.SERVE_CLIENT_DIR);
    const builtFiles = path.join(clientDir, 'assets') + path.sep;
    app.use(express.static(clientDir, {
        setHeaders: (res, filePath) => {
            // The build names each file under assets/ after its content: a new
            // version is a new name, so the browser may keep these for good.
            // Everything else (the page, the service worker, the manifest)
            // keeps its name from one version to the next and is checked again
            // at every visit, or an update would not be seen.
            res.setHeader('Cache-Control', filePath.startsWith(builtFiles)
                ? 'public, max-age=31536000, immutable'
                : 'no-cache');
        },
    }));
    // SPA fallback: any non-API GET returns index.html (client-side routing).
    app.get(/^(?!\/api\/|\/health|\/ws).*/, (req, res, next) => {
        if (req.method !== 'GET') return next();
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(path.join(clientDir, 'index.html'));
    });
}

// 404 handler
app.use((req, res) => {
    res.status(404).json({ success: false, error: 'Route not found' });
});

// Error handler
app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logger.error('http.unhandled_error', {
        method: req.method,
        path: req.path,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error && process.env.NODE_ENV !== 'production' ? err.stack : undefined,
    });

    // body-parser rejections (oversized or malformed body) carry their own
    // 4xx status; everything else is a genuine server failure.
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 500
        ? err.status
        : 500;
    res.status(status).json({
        success: false,
        error: status === 413 ? 'Request entity too large'
            : status === 400 ? 'Malformed request body'
            : 'Internal server error',
    });
});

export default app;
