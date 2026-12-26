const { verifyToken } = require('../../plugins/auth');
const { createRedisSubscriber, REDIS_KEYS } = require('../../redis/client');
const { AppError } = require('../../utils/errors');
const { getOrderById } = require('../orders/orders.service');

async function trackingRoutes(app) {
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to real-time order status, rider location, and ETA updates via SSE',
      },
    },
    async (request, reply) => {
      let user;
      const authHeader = request.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        user = verifyToken(authHeader.slice(7).trim());
      } else if (request.query.token) {
        user = verifyToken(request.query.token);
      } else {
        throw new AppError(401, 'UNAUTHORIZED', 'Missing JWT token in Authorization header or token query');
      }

      const order = await getOrderById(request.params.id, user.sub, user.role);

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const sendEvent = (eventName, data) => {
        reply.raw.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      sendEvent('snapshot', {
        type: 'snapshot',
        order_id: order.id,
        status: order.status,
        rider_id: order.rider_id,
        location: order.rider_location ?? null,
        eta_seconds: order.eta_seconds ?? null,
        timestamp: new Date().toISOString(),
      });

      const sub = createRedisSubscriber();
      const channel = REDIS_KEYS.orderTrackChannel(order.id);
      await sub.subscribe(channel);

      sub.on('message', (_chan, message) => {
        try {
          const parsed = JSON.parse(message);
          sendEvent(parsed.type || 'update', parsed);
        } catch {
          sendEvent('update', { raw: message });
        }
      });

      const keepAlive = setInterval(() => {
        reply.raw.write(': keepalive\n\n');
      }, 15000);

      request.raw.on('close', () => {
        clearInterval(keepAlive);
        sub.unsubscribe(channel).catch(() => {});
        sub.quit().catch(() => {});
      });

      return reply;
    }
  );
}

module.exports = { trackingRoutes };
