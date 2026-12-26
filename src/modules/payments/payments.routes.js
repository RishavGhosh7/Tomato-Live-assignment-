const crypto = require('crypto');
const { z } = require('zod');
const { config } = require('../../config');
const { withTransaction } = require('../../db/pool');
const { AppError } = require('../../utils/errors');

const webhookBodySchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative().optional(),
  }),
});

function parseSignatureHeader(header) {
  const parts = header.split(',').map((p) => p.trim());
  let tStr;
  let v1;
  for (const part of parts) {
    if (part.startsWith('t=')) tStr = part.slice(2);
    else if (part.startsWith('v1=')) v1 = part.slice(3);
  }
  if (!tStr || !v1) return null;
  const timestamp = Number(tStr);
  if (!Number.isFinite(timestamp)) return null;
  return { timestamp, v1 };
}

async function paymentRoutes(app) {
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body;
    try {
      const json = JSON.parse(body.toString('utf-8'));
      done(null, json);
    } catch (err) {
      done(err, undefined);
    }
  });

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Signed payment provider webhook (HMAC-SHA256)',
      },
    },
    async (request, reply) => {
      const sigHeader = request.headers['x-signature'];
      if (!sigHeader || typeof sigHeader !== 'string') {
        throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
      }

      const parsedSig = parseSignatureHeader(sigHeader);
      if (!parsedSig) {
        throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
      }

      const nowSeconds = Math.floor(Date.now() / 1000);
      if (Math.abs(nowSeconds - parsedSig.timestamp) > 300) {
        throw new AppError(401, 'SIGNATURE_EXPIRED', 'Webhook timestamp outside tolerance window');
      }

      const rawBodyStr = request.rawBody
        ? request.rawBody.toString('utf-8')
        : JSON.stringify(request.body);
      const signedPayload = `${parsedSig.timestamp}.${rawBodyStr}`;
      const expectedHex = crypto
        .createHmac('sha256', config.paymentWebhookSecret)
        .update(signedPayload)
        .digest('hex');

      const expectedBuf = Buffer.from(expectedHex, 'hex');
      const actualBuf = Buffer.from(parsedSig.v1, 'hex');
      if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
        throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
      }

      const parsedBody = webhookBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook payload', parsedBody.error.flatten());
      }

      const { id: eventId, type, data } = parsedBody.data;

      const result = await withTransaction(async (client) => {
        const orderRes = await client.query(`SELECT id, payment_status FROM orders WHERE id = $1 FOR UPDATE`, [
          data.order_id,
        ]);
        if (orderRes.rows.length === 0) {
          throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced by webhook not found');
        }

        const insertEvent = await client.query(
          `INSERT INTO payment_events (event_id, order_id, event_type, amount)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [eventId, data.order_id, type, data.amount ?? null]
        );

        if (insertEvent.rows.length === 0) {
          return { duplicate: true };
        }

        if (type === 'payment.succeeded') {
          await client.query(`UPDATE orders SET payment_status = 'SUCCEEDED' WHERE id = $1`, [data.order_id]);
        } else if (type === 'payment.failed') {
          await client.query(`UPDATE orders SET payment_status = 'FAILED' WHERE id = $1`, [data.order_id]);
        }

        return { duplicate: false };
      });

      return reply.send({ received: true, duplicate: result.duplicate });
    }
  );
}

module.exports = { paymentRoutes };
