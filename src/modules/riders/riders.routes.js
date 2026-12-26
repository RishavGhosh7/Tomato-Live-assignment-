const { z } = require('zod');
const { requireRoles } = require('../../plugins/auth');
const { AppError } = require('../../utils/errors');
const {
  acceptDispatchOffer,
  getRiderPendingOffers,
  updateRiderLocation,
} = require('./riders.service');

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed: z.number().nonnegative().optional(),
  heading: z.number().min(0).max(360).optional(),
});

async function riderRoutes(app) {
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [requireRoles('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'Ingest high-frequency rider GPS location ping into Redis GEO',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const riderId = request.params.id;
      if (request.user.role === 'rider' && request.user.sub !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
      }

      const parsed = locationBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid location payload', parsed.error.flatten());
      }

      await updateRiderLocation(riderId, parsed.data);
      return reply.send({ ok: true, rider_id: riderId });
    }
  );

  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [requireRoles('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const riderId = request.params.id;
      if (request.user.role === 'rider' && request.user.sub !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
      }

      const offers = await getRiderPendingOffers(riderId);
      return reply.send({ offers });
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [requireRoles('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'Atomically accept a dispatch offer within its 30s window',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id: riderId, offerId } = request.params;
      if (request.user.role === 'rider' && request.user.sub !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
      }

      const result = await acceptDispatchOffer(riderId, offerId);
      return reply.send(result);
    }
  );
}

module.exports = { riderRoutes };
