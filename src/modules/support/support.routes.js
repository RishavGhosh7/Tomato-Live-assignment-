const { z } = require('zod');
const { authenticate } = require('../../plugins/auth');
const { AppError } = require('../../utils/errors');
const { askSupport } = require('./support.service');

const supportAskSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

async function supportRoutes(app) {
  app.post(
    '/api/support/ask',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Support'],
        summary: 'Grounded AI support answering order status and delay questions from live tool calls',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = supportAskSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid support request', parsed.error.flatten());
      }

      const result = await askSupport(
        parsed.data.order_id,
        parsed.data.question,
        request.user.sub,
        request.user.role
      );

      return reply.send(result);
    }
  );
}

module.exports = { supportRoutes };
