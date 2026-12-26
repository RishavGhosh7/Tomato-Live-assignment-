const rateLimit = require('@fastify/rate-limit');
const { config } = require('../config');
const { redis } = require('../redis/client');
const { formatErrorResponse } = require('../utils/errors');

async function registerRateLimit(app) {
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitMax,
    timeWindow: config.rateLimitTimeWindowMs,
    redis,
    nameSpace: 'tomato:rl:',
    keyGenerator: (req) => {
      const auth = req.headers.authorization;
      return auth ? `auth:${auth.slice(-24)}` : `ip:${req.ip}`;
    },
    allowList: (req) => {
      const url = req.url;
      return (
        url === '/' ||
        url.startsWith('/health') ||
        url.startsWith('/docs') ||
        url.startsWith('/api/eval/') ||
        (url.startsWith('/api/riders/') && url.endsWith('/location'))
      );
    },
    errorResponseBuilder: (_req, context) => ({
      statusCode: 429,
      ...formatErrorResponse('RATE_LIMITED', `Rate limit exceeded. Retry in ${context.after}.`),
    }),
  });
}

module.exports = { registerRateLimit };
