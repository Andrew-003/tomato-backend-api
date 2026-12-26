import express, { type NextFunction, type Request, type Response } from 'express';
import swaggerUi from 'swagger-ui-express';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { AuthService } from './modules/auth/auth.service.js';
import { DispatchService } from './modules/dispatch/dispatch.service.js';
import { createOrderRouter } from './modules/order/order.routes.js';
import { OrderService } from './modules/order/order.service.js';
import { createPaymentRouter } from './modules/payment/payment.routes.js';
import { PaymentWebhookService } from './modules/payment/payment.service.js';
import { createRiderRouter } from './modules/rider/rider.routes.js';
import { RiderLocationService } from './modules/rider/rider.service.js';
import { createSupportRouter } from './modules/support/support.routes.js';
import { SupportService } from './modules/support/support.service.js';
import { TrackingService } from './modules/tracking/tracking.service.js';
import { openApiSpec } from './openapi.js';
import type { AppConfig } from './shared/config.js';
import { checkPostgresHealth, createPostgresPool, type PgPool } from './shared/db.js';
import { ApiError, buildErrorResponse } from './shared/errors.js';
import { MetricsRegistry } from './shared/metrics.js';
import { createRateLimiter } from './shared/rate-limit.js';
import { RedisClientWrapper } from './shared/redis.js';
import { JwtService, WebhookSignatureVerifier, type AuthedRequest } from './shared/security.js';
import { InMemoryStore } from './shared/store.js';

export interface AppContext {
  app: express.Express;
  config: AppConfig;
  store: InMemoryStore;
  pool: PgPool | null;
  redis: RedisClientWrapper;
  metrics: MetricsRegistry;
  authService: AuthService;
  trackingService: TrackingService;
  riderLocationService: RiderLocationService;
  dispatchService: DispatchService;
  supportService: SupportService;
  jwtService: JwtService;
  webhookVerifier: WebhookSignatureVerifier;
  startSchedulers: () => Promise<void>;
  stopSchedulers: () => Promise<void>;
}

export function createApp(config: AppConfig, injectedPool?: PgPool | null): AppContext {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const store = new InMemoryStore();
  const pool = injectedPool !== undefined ? injectedPool : createPostgresPool(config);
  const redis = new RedisClientWrapper(config);
  const metrics = new MetricsRegistry();
  const jwtService = new JwtService(config.jwt.secret, config.jwt.expirationSeconds, config.jwt.issuer);
  const webhookVerifier = new WebhookSignatureVerifier(
    config.payment.webhookSecret,
    config.payment.webhookToleranceSeconds
  );

  const trackingService = new TrackingService(store, config, metrics, pool);
  const riderLocationService = new RiderLocationService(store, config, trackingService, redis, pool);
  const authService = new AuthService(store, jwtService, config, riderLocationService, pool);
  const orderService = new OrderService(store, trackingService, metrics, redis, pool);
  const paymentWebhookService = new PaymentWebhookService(
    store,
    webhookVerifier,
    trackingService,
    metrics,
    pool
  );
  const dispatchService = new DispatchService(
    store,
    riderLocationService,
    trackingService,
    config,
    metrics,
    redis,
    pool
  );
  const supportService = new SupportService(store, config, redis, pool);

  // Security headers (keep /docs frameable inside preview iframes)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!req.path.startsWith('/docs')) {
      res.setHeader('X-Frame-Options', 'DENY');
    }
    next();
  });

  // Explicit CORS (no wildcard with credentials)
  const allowedOrigins = new Set(config.corsAllowedOrigins);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, Idempotency-Key, X-Signature'
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Structured request logging (method, path, status, duration — no PII/secrets)
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    metrics.requestsTotal++;
    res.on('finish', () => {
      if (res.statusCode >= 500) metrics.requests5xx++;
      if (config.nodeEnv !== 'test') {
        const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
        console.info(
          JSON.stringify({
            method: req.method,
            path: req.path,
            status: res.statusCode,
            duration_ms: Math.round(durationMs * 100) / 100,
          })
        );
      }
    });
    next();
  });

  // Optional rate limiting (Redis Lua when available, bounded memory fallback)
  app.use(createRateLimiter(config, redis));

  // Preserve exact raw bytes for HMAC webhook signature verification with bounded payload size.
  app.use(
    '/api/payments/webhook',
    express.raw({ type: '*/*', limit: '256kb' }),
    (req: AuthedRequest, _res, next) => {
      if (Buffer.isBuffer(req.body)) {
        req.rawBody = req.body;
      }
      next();
    }
  );

  // Bounded JSON parsing for all other endpoints.
  app.use(express.json({ limit: '512kb' }));

  // Public entry & interactive Swagger UI (served locally from node_modules, zero CDN)
  app.get('/', (_req, res) => {
    res.redirect(302, '/docs');
  });
  app.get('/v3/api-docs', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      customSiteTitle: 'Tomato Live API — Swagger UI',
      swaggerOptions: {
        persistAuthorization: true,
        tryItOutEnabled: true,
        displayRequestDuration: true,
        docExpansion: 'list',
        filter: true,
        url: '/v3/api-docs',
      },
    })
  );

  // Actuator-compatible operational endpoints reporting REAL db + redis status
  const startedAt = new Date().toISOString();
  app.get('/actuator/health', async (_req, res) => {
    const [dbHealth, redisHealth, onlineRiders, redisQueueSize] = await Promise.all([
      checkPostgresHealth(pool),
      redis.healthCheck(),
      riderLocationService.countOnlineRiders().catch(() => 0),
      redis.queueLength().catch(() => null),
    ]);

    const dbDown = dbHealth.status === 'DOWN';
    const overallStatus = dbDown ? 'DOWN' : redisHealth.status === 'DOWN' ? 'DEGRADED' : 'UP';

    res.status(dbDown ? 503 : 200).json({
      status: overallStatus,
      components: {
        db: dbHealth,
        redis: redisHealth,
        dispatch: {
          status: 'UP',
          queueSize: redisQueueSize ?? store.dispatchQueue.length,
          onlineRiders,
        },
        tracking: {
          status: 'UP',
          activeStreams: trackingService.getActiveEmitterCount(),
          maxStreams: config.tracking.maxEmitters,
        },
      },
    });
  });

  app.get('/actuator/info', (_req, res) => {
    res.json({
      app: {
        name: 'tomato-live',
        runtime: 'node-typescript',
        persistence: pool ? 'postgresql' : 'in-memory',
        geoStore: redis.isConfigured() ? (redis.isAvailable() ? 'redis' : 'redis-degraded') : 'fallback',
        startedAt,
      },
      evalEnabled: config.eval.enabled,
      rateLimitEnabled: config.rateLimit.enabled,
    });
  });

  app.get('/actuator/metrics', (_req, res) => {
    res.json({
      ...metrics.snapshot(),
      active_sse_streams: trackingService.getActiveEmitterCount(),
      memory_rss_mb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      uptime_seconds: Math.floor(process.uptime()),
    });
  });

  // API routers
  app.use(createAuthRouter(authService, jwtService));
  app.use(createOrderRouter(orderService, trackingService, jwtService));
  app.use(createPaymentRouter(paymentWebhookService));
  app.use(createRiderRouter(riderLocationService, dispatchService, jwtService));
  app.use(createSupportRouter(supportService, jwtService));

  // 404 handler
  app.use((req, res) => {
    res.status(404).json(buildErrorResponse('RESOURCE_NOT_FOUND', 'Endpoint not found', req.originalUrl));
  });

  // Global error handler — never leaks stack traces
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res
        .status(err.meta.status)
        .json(buildErrorResponse(err.codeKey, err.message, req.originalUrl));
      return;
    }

    const bodyErr = err as { type?: string; status?: number; code?: string };
    if (bodyErr?.type === 'entity.too.large' || bodyErr?.status === 413) {
      res
        .status(413)
        .json(buildErrorResponse('PAYLOAD_TOO_LARGE', undefined, req.originalUrl));
      return;
    }
    if (bodyErr?.type === 'entity.parse.failed' || bodyErr?.status === 400) {
      res
        .status(400)
        .json(buildErrorResponse('MALFORMED_REQUEST', 'Invalid JSON body', req.originalUrl));
      return;
    }
    if (bodyErr?.code === 'ECONNREFUSED' || bodyErr?.code === '57P01' || bodyErr?.code === '57014') {
      res
        .status(503)
        .json(buildErrorResponse('SERVICE_UNAVAILABLE', 'Database temporarily unavailable, please retry', req.originalUrl));
      return;
    }

    console.error('[tomato-live] Unhandled request error:', err instanceof Error ? err.message : 'unknown');
    res
      .status(500)
      .json(buildErrorResponse('INTERNAL_ERROR', undefined, req.originalUrl));
  });

  // Background schedulers with overlap guards
  const timers: NodeJS.Timeout[] = [];
  let runningDispatch = false;
  let runningExpiry = false;
  let runningEviction = false;
  let runningDelayScan = false;

  const startSchedulers = async () => {
    if (timers.length > 0) return;

    try {
      const recovered = await dispatchService.recoverOnStartup();
      if (recovered > 0) {
        console.info(`[tomato-live] Recovered ${recovered} pending dispatch job(s) on startup`);
      }
    } catch (err) {
      console.warn('[tomato-live] startup dispatch recovery skipped:', err instanceof Error ? err.message : 'unknown');
    }

    trackingService.startHeartbeat();

    const dispatchTimer = setInterval(() => {
      if (runningDispatch) return;
      runningDispatch = true;
      dispatchService
        .processPendingJobs()
        .catch((err) => console.warn('[tomato-live] dispatch tick failed:', err instanceof Error ? err.message : 'unknown'))
        .finally(() => {
          runningDispatch = false;
        });
    }, config.dispatch.jobPollMs);
    dispatchTimer.unref();

    const expiryTimer = setInterval(() => {
      if (runningExpiry) return;
      runningExpiry = true;
      dispatchService
        .expireDueOffers()
        .catch((err) => console.warn('[tomato-live] expiry tick failed:', err instanceof Error ? err.message : 'unknown'))
        .finally(() => {
          runningExpiry = false;
        });
    }, config.dispatch.offerExpiryPollMs);
    expiryTimer.unref();

    const evictionTimer = setInterval(() => {
      if (runningEviction) return;
      runningEviction = true;
      riderLocationService
        .evictStaleRiders()
        .catch((err) => console.warn('[tomato-live] stale eviction failed:', err instanceof Error ? err.message : 'unknown'))
        .finally(() => {
          runningEviction = false;
        });
    }, config.dispatch.staleEvictionMs);
    evictionTimer.unref();

    const delayTimer = setInterval(() => {
      if (runningDelayScan) return;
      runningDelayScan = true;
      supportService
        .scanDelays()
        .catch((err) => console.warn('[tomato-live] delay scan failed:', err instanceof Error ? err.message : 'unknown'))
        .finally(() => {
          runningDelayScan = false;
        });
    }, config.dispatch.delayScanMs);
    delayTimer.unref();

    timers.push(dispatchTimer, expiryTimer, evictionTimer, delayTimer);
  };

  const stopSchedulers = async () => {
    while (timers.length > 0) {
      const t = timers.pop();
      if (t) clearInterval(t);
    }
    trackingService.stop();
    await redis.close();
    if (pool) {
      await pool.end().catch(() => {});
    }
  };

  return {
    app,
    config,
    store,
    pool,
    redis,
    metrics,
    authService,
    trackingService,
    riderLocationService,
    dispatchService,
    supportService,
    jwtService,
    webhookVerifier,
    startSchedulers,
    stopSchedulers,
  };
}
