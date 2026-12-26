const { Queue } = require('bullmq');
const { config } = require('../../config');

const DISPATCH_QUEUE_NAME = 'dispatch-queue';

const dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
  connection: { url: config.redisUrl },
  defaultJobOptions: {
    removeOnComplete: 500,
    removeOnFail: 500,
  },
});

async function enqueueDispatchOrder(orderId, delayMs = 0, attempt = 1) {
  await dispatchQueue.add(
    'dispatch-order',
    { type: 'dispatch-order', orderId, attempt },
    {
      delay: delayMs,
      jobId: `dispatch-${orderId}-${attempt}-${Date.now()}`,
    }
  );
}

async function enqueueOfferTimeout(offerId, orderId, delayMs) {
  await dispatchQueue.add(
    'offer-timeout',
    { type: 'offer-timeout', offerId, orderId },
    {
      delay: delayMs,
      jobId: `timeout-${offerId}`,
    }
  );
}

module.exports = {
  DISPATCH_QUEUE_NAME,
  dispatchQueue,
  enqueueDispatchOrder,
  enqueueOfferTimeout,
};
