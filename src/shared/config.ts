import crypto from 'node:crypto';

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  jwt: {
    secret: string;
    expirationSeconds: number;
    issuer: string;
  };
  admin: {
    email: string;
    password: string;
  };
  payment: {
    webhookSecret: string;
    webhookToleranceSeconds: number;
  };
  eval: {
    enabled: boolean;
  };
  db: {
    url: string;
    poolMax: number;
    idleTimeoutMs: number;
    connectionTimeoutMs: number;
    statementTimeoutMs: number;
    sslRejectUnauthorized: boolean;
  };
  redis: {
    url: string;
    commandTimeoutMs: number;
    keyPrefix: string;
  };
  rateLimit: {
    enabled: boolean;
    windowSeconds: number;
    maxRequests: number;
  };
  corsAllowedOrigins: string[];
  dispatch: {
    searchRadiusKm: number;
    maxSearchRadiusKm: number;
    offerTtlSeconds: number;
    riderStaleSeconds: number;
    retryBaseSeconds: number;
    retryMaxSeconds: number;
    jobPollMs: number;
    offerExpiryPollMs: number;
    staleEvictionMs: number;
    delayScanMs: number;
  };
  eta: {
    averageSpeedKmph: number;
    prepBufferMinutes: number;
  };
  tracking: {
    heartbeatMs: number;
    maxEmitters: number;
  };
  ai: {
    geminiApiKey: string;
    geminiModel: string;
    geminiBaseUrl: string;
    timeoutMs: number;
  };
}

function intEnv(name: string, fallback: number, min?: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return min !== undefined ? Math.max(min, parsed) : parsed;
}

function numEnv(name: string, fallback: number, min?: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return min !== undefined ? Math.max(min, parsed) : parsed;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  let jwtSecret = process.env.JWT_SECRET?.trim() || '';
  if (!jwtSecret) {
    if (isProd) {
      throw new Error('JWT_SECRET must be set in production');
    }
    jwtSecret = crypto.randomBytes(32).toString('hex');
    console.warn('[tomato-live] JWT_SECRET not set — using ephemeral dev secret');
  }

  let webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET?.trim() || '';
  if (!webhookSecret) {
    if (isProd) {
      throw new Error('PAYMENT_WEBHOOK_SECRET must be set in production');
    }
    webhookSecret = 'dev-webhook-secret';
    console.warn('[tomato-live] PAYMENT_WEBHOOK_SECRET not set — using dev webhook secret');
  }

  const corsAllowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    port: intEnv('PORT', 3000, 1),
    host: process.env.HOST || '0.0.0.0',
    nodeEnv,
    jwt: {
      secret: jwtSecret,
      expirationSeconds: intEnv('JWT_EXPIRATION_SECONDS', 86400, 60),
      issuer: 'tomato-live',
    },
    admin: {
      email: process.env.ADMIN_EMAIL?.trim() || '',
      password: process.env.ADMIN_PASSWORD || '',
    },
    payment: {
      webhookSecret,
      webhookToleranceSeconds: intEnv('PAYMENT_WEBHOOK_TOLERANCE_SECONDS', 300, 1),
    },
    eval: {
      enabled: boolEnv('EVAL_ENABLED', !isProd),
    },
    db: {
      url: process.env.DATABASE_URL?.trim() || '',
      poolMax: intEnv('PG_POOL_MAX', 5, 1),
      idleTimeoutMs: intEnv('PG_IDLE_TIMEOUT_MS', 30_000, 1000),
      connectionTimeoutMs: intEnv('PG_CONNECTION_TIMEOUT_MS', 10_000, 1000),
      statementTimeoutMs: intEnv('PG_STATEMENT_TIMEOUT_MS', 5_000, 500),
      sslRejectUnauthorized: boolEnv('PG_SSL_REJECT_UNAUTHORIZED', true),
    },
    redis: {
      url: process.env.REDIS_URL?.trim() || '',
      commandTimeoutMs: intEnv('REDIS_COMMAND_TIMEOUT_MS', 2_500, 200),
      keyPrefix: process.env.REDIS_KEY_PREFIX?.trim() || 'tomato:',
    },
    rateLimit: {
      enabled: boolEnv('RATE_LIMIT_ENABLED', false),
      windowSeconds: intEnv('RATE_LIMIT_WINDOW_SECONDS', 60, 1),
      maxRequests: intEnv('RATE_LIMIT_MAX_REQUESTS', 300, 1),
    },
    corsAllowedOrigins,
    dispatch: {
      searchRadiusKm: numEnv('DISPATCH_SEARCH_RADIUS_KM', 5, 1),
      maxSearchRadiusKm: numEnv('DISPATCH_MAX_SEARCH_RADIUS_KM', 25, 1),
      offerTtlSeconds: intEnv('DISPATCH_OFFER_TTL_SECONDS', 30, 1),
      riderStaleSeconds: intEnv('DISPATCH_RIDER_STALE_SECONDS', 60, 5),
      retryBaseSeconds: intEnv('DISPATCH_RETRY_BASE_SECONDS', 2, 1),
      retryMaxSeconds: intEnv('DISPATCH_RETRY_MAX_SECONDS', 15, 1),
      jobPollMs: intEnv('DISPATCH_JOB_POLL_MS', 1000, 100),
      offerExpiryPollMs: intEnv('DISPATCH_OFFER_EXPIRY_POLL_MS', 1000, 100),
      staleEvictionMs: intEnv('DISPATCH_STALE_EVICTION_MS', 15_000, 1000),
      delayScanMs: intEnv('DISPATCH_DELAY_SCAN_MS', 30_000, 1000),
    },
    eta: {
      averageSpeedKmph: numEnv('ETA_AVERAGE_SPEED_KMPH', 24, 5),
      prepBufferMinutes: intEnv('ETA_PREP_BUFFER_MINUTES', 4, 0),
    },
    tracking: {
      heartbeatMs: intEnv('TRACKING_HEARTBEAT_MS', 15_000, 1000),
      maxEmitters: intEnv('TRACKING_MAX_EMITTERS', 200, 1),
    },
    ai: {
      geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
      geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
      geminiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      timeoutMs: intEnv('GEMINI_TIMEOUT_MS', 12_000, 1000),
    },
  };
}
