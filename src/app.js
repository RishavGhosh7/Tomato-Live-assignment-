const fs = require('fs');
const path = require('path');
const Fastify = require('fastify');
const cors = require('@fastify/cors');
const { AppError, formatErrorResponse } = require('./utils/errors');
const { registerSwagger } = require('./plugins/swagger');
const { registerRateLimit } = require('./plugins/rateLimit');
const { orderRoutes } = require('./modules/orders/orders.routes');
const { riderRoutes } = require('./modules/riders/riders.routes');
const { paymentRoutes } = require('./modules/payments/payments.routes');
const { trackingRoutes } = require('./modules/tracking/tracking.routes');
const { supportRoutes } = require('./modules/support/support.routes');
const { evalRoutes } = require('./modules/eval/eval.routes');
const { pool } = require('./db/pool');
const { redis } = require('./redis/client');

async function buildApp() {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || 'info',
    },
  });

  await app.register(cors, { origin: true });
  await registerSwagger(app);
  await registerRateLimit(app);

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send(formatErrorResponse(err.code, err.message, err.details));
    }

    const statusCode = err.statusCode ?? 500;
    const code = statusCode === 429 ? 'RATE_LIMITED' : err.code || 'INTERNAL_ERROR';
    const message =
      statusCode === 429
        ? err.message || 'Rate limit exceeded'
        : err.message || 'Internal Server Error';
    if (statusCode >= 500) {
      app.log.error(err);
    }
    return reply.status(statusCode).send(formatErrorResponse(code, message));
  });

  app.get('/', { schema: { hide: true } }, async (_request, reply) => {
    const htmlPath = path.resolve(process.cwd(), 'public/index.html');
    const html = fs.readFileSync(htmlPath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/health', { schema: { tags: ['System'] } }, async () => {
    await pool.query('SELECT 1');
    await redis.ping();
    return { status: 'ok', timestamp: new Date().toISOString() };
  });

  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(paymentRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(evalRoutes);

  return app;
}

module.exports = { buildApp };
