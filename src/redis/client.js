const Redis = require('ioredis');
const { config } = require('../config');

const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

function createRedisSubscriber() {
  return new Redis(config.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}

const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:last_seen',
  riderMeta: (riderId) => `rider:meta:${riderId}`,
  riderActiveOrders: (riderId) => `rider:active_orders:${riderId}`,
  orderTrackChannel: (orderId) => `order:track:${orderId}`,
};

module.exports = { redis, createRedisSubscriber, REDIS_KEYS };
