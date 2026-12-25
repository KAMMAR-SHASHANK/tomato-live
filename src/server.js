'use strict';

const createApp = require('./app');
const config = require('./common/config');
const { migrate, closePool } = require('./common/db');
const { closeRedis } = require('./common/redis');

async function main() {
  await migrate();
  // Dispatch worker runs in-process by default so a single `npm start`
  // does everything. Set DISABLE_WORKER=true when running the dedicated
  // `npm run worker` process instead. BullMQ guarantees each job is
  // processed once even if both are running.
  if (!config.workerDisabled) {
    try {
      require('./modules/dispatch/worker').startDispatchWorker();
    } catch (err) {
      console.error('Could not start in-process dispatch worker:', err.message);
    }
  }
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`Tomato Live listening on port ${config.port}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      try { await require('./modules/dispatch/worker').stopDispatchWorker(); } catch (_) { /* ignore */ }
      await closeRedis();
      await closePool();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
}

module.exports = main;
