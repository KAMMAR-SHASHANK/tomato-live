'use strict';

const { Worker } = require('bullmq');
const config = require('../../common/config');
const { createRedisClient } = require('../../common/redis');
const service = require('./service');
const { enqueueDispatch, enqueueExpireOffer, closeQueue } = require('./queue');

// The dispatch worker. All matching happens HERE, never inside an HTTP
// request: requests only enqueue jobs on the "dispatch" queue.
//
// Jobs:
//   dispatch-order {orderId}   offer a READY order to the nearest rider
//   expire-offer   {offerId}   after the TTL, expire + try the next rider
// Plus a periodic scan (below) that re-enqueues any READY order still
// waiting for a rider, so full/offline fleets recover automatically.

let worker = null;
let workerClient = null;
let scanTimer = null;

async function handleJob(job) {
  if (job.name === 'dispatch-order') {
    const { offer, delayMs } = (await service.createOfferForOrder(job.data.orderId)) || {};
    if (offer) {
      await enqueueExpireOffer(offer.id, delayMs === undefined ? config.offerTtlSeconds * 1000 : delayMs);
    }
    return;
  }
  if (job.name === 'expire-offer') {
    const outcome = await service.expireOfferById(job.data.offerId);
    if (outcome.notYet) {
      await enqueueExpireOffer(job.data.offerId, outcome.delayMs);
    } else if (outcome.expired && outcome.orderId) {
      await enqueueDispatch(outcome.orderId);
    }
  }
}

async function scanOnce() {
  try {
    const ids = await service.findUnassignedReadyOrderIds(200);
    await Promise.all(ids.map((id) => enqueueDispatch(id).catch(() => {})));
  } catch (err) {
    console.error('Dispatch retry scan failed:', err.message);
  }
}

function startDispatchWorker() {
  if (worker) return worker;
  workerClient = createRedisClient(); // handed client is "shared": we quit it on stop
  worker = new Worker(config.dispatchQueueName, handleJob, {
    connection: workerClient,
    concurrency: 20,
  });
  worker.on('failed', (job, err) => {
    console.error(`Dispatch job ${job ? job.name : '?'} failed:`, err && err.message);
  });
  worker.on('error', (err) => console.error('Dispatch worker error:', err.message));

  // Retry scan: every 5 seconds, re-enqueue READY orders with no live
  // offer (e.g. everyone was full/offline when they first became READY).
  scanTimer = setInterval(() => { scanOnce(); }, 5000);
  if (scanTimer.unref) scanTimer.unref();
  // Run one scan shortly after boot to catch anything queued while down.
  setTimeout(() => { scanOnce(); }, 1000).unref();

  console.log('Dispatch worker started');
  return worker;
}

async function stopDispatchWorker() {
  if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
  if (worker) { await worker.close(); worker = null; }
  if (workerClient) {
    try { workerClient.disconnect(); } catch (_) { /* ignore */ }
    workerClient = null;
  }
  await closeQueue();
}

module.exports = { startDispatchWorker, stopDispatchWorker, handleJob, scanOnce };
