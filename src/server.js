const { config } = require('./config');
const { initDb, pool } = require('./db/pool');
const { redis } = require('./redis/client');
const { buildApp } = require('./app');
const { startDispatchWorker } = require('./modules/dispatch/dispatch.worker');
const { dispatchQueue } = require('./modules/dispatch/dispatch.queue');

async function main() {
  await initDb();
  const app = await buildApp();

  let workerHandle = null;
  if (config.runWorker) {
    workerHandle = startDispatchWorker();
    app.log.info('Async dispatch worker started');
  }

  const shutdown = async (signal) => {
    app.log.info({ signal }, 'Shutting down gracefully...');
    if (workerHandle) {
      await workerHandle.close();
    }
    await dispatchQueue.close();
    await app.close();
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
