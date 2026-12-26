const dotenv = require('dotenv');
dotenv.config();

const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET || 'dev-jwt-secret-change-in-production',
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  enableEvalHooks: process.env.ENABLE_EVAL_HOOKS !== 'false',
  runWorker: process.env.RUN_WORKER !== 'false',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX || '2000', 10),
  rateLimitTimeWindowMs: parseInt(process.env.RATE_LIMIT_TIME_WINDOW_MS || '60000', 10),
  dispatchOfferTtlMs: parseInt(process.env.DISPATCH_OFFER_TTL_MS || '30000', 10),
  dispatchRadiusKm: parseFloat(process.env.DISPATCH_RADIUS_KM || '10'),
  riderOfflineThresholdMs: parseInt(process.env.RIDER_OFFLINE_THRESHOLD_MS || '60000', 10),
};

module.exports = { config };
