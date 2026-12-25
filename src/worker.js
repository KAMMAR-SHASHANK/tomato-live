'use strict';

// Standalone dispatch worker: `npm run worker`.
// (src/server.js also starts an in-process worker by default, so a plain
// `npm start` does everything; BullMQ ensures each job runs only once
// even if both the server and this process are running.)

const { migrate, closePool } = require('./common/db');
const { closeRedis } = require('./common/redis');
const { startDispatchWorker, stopDispatchWorker } = require('./modules/dispatch/worker');

async function main() {
  await migrate();
  startDispatchWorker();
  console.log('Tomato Live dispatch worker running');

  const shutdown = async () => {
    await stopDispatchWorker();
    await closeRedis();
    await closePool();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Worker failed to start:', err);
    process.exit(1);
  });
}

module.exports = main;
