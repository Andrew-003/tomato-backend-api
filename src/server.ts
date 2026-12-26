import { createApp } from './app.js';
import { loadConfig } from './shared/config.js';
import { initPostgres } from './shared/db.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const ctx = createApp(config);

  if (ctx.pool) {
    await initPostgres(ctx.pool);
  } else {
    console.info('[tomato-live] DATABASE_URL not set — running in lightweight in-memory mode');
  }

  if (ctx.redis.isConfigured()) {
    await ctx.redis.connect();
  }

  await ctx.authService.bootstrapAdmin();
  await ctx.startSchedulers();

  const server = ctx.app.listen(config.port, config.host, () => {
    console.info(
      `[tomato-live] listening on http://${config.host}:${config.port} (db=${ctx.pool ? 'postgres' : 'memory'}, redis=${ctx.redis.isAvailable() ? 'up' : ctx.redis.isConfigured() ? 'degraded' : 'off'}, eval=${config.eval.enabled})`
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[tomato-live] received ${signal}, shutting down gracefully`);
    server.close(async () => {
      await ctx.stopSchedulers();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

main().catch((err) => {
  console.error('[tomato-live] fatal startup error:', err);
  process.exit(1);
});
