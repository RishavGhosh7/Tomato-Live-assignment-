const { z } = require('zod');
const { authenticate, requireRoles } = require('../../plugins/auth');
const { AppError } = require('../../utils/errors');
const { createOrder, getOrderById, transitionOrderStatus } = require('./orders.service');

const createOrderBodySchema = z.object({
  customer_id: z.string().uuid().optional(),
  restaurant_id: z.string().uuid(),
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        quantity: z.number().int().positive(),
        price: z.number().nonnegative(),
      })
    )
    .default([]),
  total: z.number().nonnegative().optional(),
  pickup: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
  dropoff: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
});

const statusBodySchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

async function orderRoutes(app) {
  app.post(
    '/api/orders',
    {
      preHandler: [requireRoles('customer', 'admin')],
      schema: {
        tags: ['Orders'],
        summary: 'Create a new order (idempotent via Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const idempotencyKey = request.headers['idempotency-key'];
      if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
        throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
      }

      const parsed = createOrderBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order payload', parsed.error.flatten());
      }

      const customerId =
        request.user.role === 'admin' && parsed.data.customer_id
          ? parsed.data.customer_id
          : request.user.sub;

      const { order, created } = await createOrder({
        customerId,
        restaurantId: parsed.data.restaurant_id,
        items: parsed.data.items,
        total: parsed.data.total,
        pickup: parsed.data.pickup,
        dropoff: parsed.data.dropoff,
        idempotencyKey: idempotencyKey.trim(),
      });

      return reply.status(created ? 201 : 200).send(order);
    }
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition order status according to the state machine',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = statusBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid status payload', parsed.error.flatten());
      }

      const order = await transitionOrderStatus(
        request.params.id,
        parsed.data.status,
        request.user.sub,
        request.user.role
      );

      return reply.send(order);
    }
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get order details including live rider location and ETA',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const order = await getOrderById(request.params.id, request.user.sub, request.user.role);
      return reply.send(order);
    }
  );
}

module.exports = { orderRoutes };
