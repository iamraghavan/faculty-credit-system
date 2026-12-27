// server.js - Express app configuration

// Check settings before anything else (see config/env.js).
require('./config/env').checkEnvironment();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const mongoSanitize = require('express-mongo-sanitize');

const rateLimitMiddleware = require('./Middleware/rateLimitMiddleware');
const ipIntelligenceMiddleware = require('./Middleware/ipIntelligenceMiddleware');
const { errorHandler } = require('./Middleware/errorMiddleware');

// Routes
const authRoutes = require('./Routes/authRoutes');
const userRoutes = require('./Routes/userRoutes');
const creditRoutes = require('./Routes/creditRoutes');
const adminRoutes = require('./Routes/adminRoutes');
const conversationRoutes = require('./Routes/conversations');
const notificationRoutes = require('./Routes/notificationRoutes');
const searchRoutes = require('./Routes/searchRoutes');
const reportRoutes = require('./Routes/reportRoutes');
const exportVerificationRoutes = require('./Routes/exportVerificationRoutes');
const healthRouter = require('./Routes/health');
const analyticsRouter = require('./Routes/analyticsRoutes');
const policyRoutes = require('./Routes/policyRoutes');

const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('./swagger.json');

const app = express();

// 👇 Trust proxy for Vercel / other serverless providers
app.set('trust proxy', 1);

// Body parsers
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Security & sanitization
app.use(
  helmet({
    contentSecurityPolicy: false, // Disable CSP so Swagger UI CDNs can load on Vercel
  }),
);
app.use(
  cors({
    origin: process.env.CORS_ORIGIN || '*',
    // Downloads read their filename and verification IDs from these headers.
    exposedHeaders: ['Content-Disposition', 'X-FCS-Document-ID', 'X-FCS-Content-SHA256'],
  }),
);
// app.use(mongoSanitize());

// Logging
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// IP Intelligence (Geo-blocking is at Edge, VPN/Datacenter here)
app.use(ipIntelligenceMiddleware);

// Rate limiting
app.use(rateLimitMiddleware);

// Health routes: /health/live, /health/ready, /api/health (after the rate limiter)
app.use(healthRouter);

// Serve static files from 'public' directory
app.use(express.static('public'));

// Dynamic Service Worker to avoid exposing hardcoded keys
app.get('/firebase-messaging-sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.send(`
    importScripts('https://www.gstatic.com/firebasejs/9.0.0/firebase-app-compat.js');
    importScripts('https://www.gstatic.com/firebasejs/9.0.0/firebase-messaging-compat.js');

    firebase.initializeApp({
      apiKey: "${process.env.GCP_API_KEY}",
      authDomain: "${process.env.FIREBASE_AUTH_DOMAIN}",
      projectId: "${process.env.FIREBASE_PROJECT_ID}",
      storageBucket: "${process.env.FIREBASE_STORAGE_BUCKET}",
      messagingSenderId: "${process.env.FIREBASE_MESSAGING_SENDER_ID}",
      appId: "${process.env.FIREBASE_APP_ID}"
    });

    const messaging = firebase.messaging();

    messaging.onBackgroundMessage((payload) => {
      console.log('[firebase-messaging-sw.js] Received background message ', payload);
      
      const notificationTitle = payload.notification?.title || 'New Notification';
      const notificationOptions = {
        body: payload.notification?.body || 'You have a new message from FCS.',
        icon: payload.notification?.icon || '/favicon.ico',
        badge: payload.notification?.icon || '/favicon.ico',
        data: payload.data || {}
      };

      return self.registration.showNotification(notificationTitle, notificationOptions);
    });
  `);
});

// Redirect root and /login routes
app.get(['/', '/login'], (req, res) => {
  res.redirect(`${process.env.FRONTEND_URL || 'https://fcs.egspgroup.in'}/u/portal/auth?faculty_login`);
});

// API routes
// Shortener Redirect at root
const cdnController = require('./Controllers/cdnController');
app.get('/s/:id', cdnController.getShortUrl);

// API routes
app.get('/health', (req, res) => res.status(200).json({ status: 'ok', uptime: process.uptime() }));

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/settings', require('./Routes/applicationSettingsRoutes'));
app.use('/api/v1/credits', creditRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/conversations', conversationRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/analytics', analyticsRouter);
app.use('/api/v1/search', searchRoutes);
app.use('/api/v1/reports', reportRoutes);
app.use('/api/v1/exports', exportVerificationRoutes);
app.use('/api/v1/policies', policyRoutes);

const swaggerOptions = {
  customCssUrl: 'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.15.5/swagger-ui.min.css',
  customJs: [
    'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.15.5/swagger-ui-bundle.js',
    'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.15.5/swagger-ui-standalone-preset.js',
  ],
};

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument, swaggerOptions));

// CDN & Shortener Routes
const cdnRoutes = require('./Routes/cdnRoutes');
app.use('/cdn', cdnRoutes);
app.use('/api/v1/url', cdnRoutes);

// Catch-all 404 for debugging
app.use((req, res) => {
  console.log(`Unmatched route: ${req.method} ${req.url}`);
  res.status(404).json({
    success: false,
    message: `Route not found on Backend: ${req.method} ${req.url}`,
    hint: "If you are seeing this, the request REACHED the backend but didn't match any route.",
  });
});

// Error handling middleware
// Report unexpected errors to Sentry (only when SENTRY_DSN is set), then answer the client.
const { Sentry, enabled: sentryEnabled } = require('./instrument');
if (sentryEnabled) Sentry.setupExpressErrorHandler(app);
app.use(errorHandler);

module.exports = app;
