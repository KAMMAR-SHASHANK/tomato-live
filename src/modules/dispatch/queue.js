'use strict';

const { Queue } = require('bullmq');
const config = require('../../common/config');
const { createRedisClient } = require('../../common/redis');

// BullMQ queue named "dispatch". HTTP handlers ONLY enqueue jobs here;
// all matching work happens in the worker (src/modules/dispatch/worker.js).
let queue = null;
let queueClient = null;

function getQueue() {
  if (!queue) {
    // BullMQ does not quit a Redis client handed to it ("shared"
    // connection), so we keep the reference and quit it ourselves.
    queueClient = createRedisClient();
    queue = new Queue(config.dispatchQueueName, {
      connection: queueClient,
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 100 },
    });
    queue.on('error', (err) => console.error('Dispatch queue error:', err.message));
  }
  return queue;
}

// One waiting/active job per order: repeat enqueues (retries, scans)
// coalesce instead of piling up duplicate work.
async function enqueueDispatch(orderId) {
  return getQueue().add('dispatch-order', { orderId: String(orderId) }, {
    jobId: `dispatch-${orderId}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
  });
}

async function enqueueExpireOffer(offerId, delayMs) {
  return getQueue().add('expire-offer', { offerId: String(offerId) }, {
    jobId: `expire-${offerId}`,
    delay: Math.max(0, Math.floor(delayMs)),
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
  });
}

async function closeQueue() {
  if (queue) { await queue.close(); queue = null; }
  if (queueClient) {
    try { queueClient.disconnect(); } catch (_) { /* ignore */ }
    queueClient = null;
  }
}

module.exports = { getQueue, enqueueDispatch, enqueueExpireOffer, closeQueue };
