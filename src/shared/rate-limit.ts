import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from './config.js';
import { buildErrorResponse } from './errors.js';
import type { RedisClientWrapper } from './redis.js';

interface WindowEntry {
  count: number;
  expiresAtMs: number;
}

const MAX_MEMORY_BUCKETS = 10_000;

export function createRateLimiter(config: AppConfig, redis: RedisClientWrapper) {
  const memoryBuckets = new Map<string, WindowEntry>();

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!config.rateLimit.enabled) {
      next();
      return;
    }

    // Never throttle health checks or Swagger UI assets.
    if (
      req.path === '/actuator/health' ||
      req.path.startsWith('/docs') ||
      req.path === '/v3/api-docs'
    ) {
      next();
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const windowSec = config.rateLimit.windowSeconds;
    const windowBucket = Math.floor(Date.now() / (windowSec * 1000));
    const bucketKey = `${clientIp}:${windowBucket}`;

    let count = await redis.checkRateLimit(bucketKey, windowSec);
    if (count === null) {
      const nowMs = Date.now();
      let entry = memoryBuckets.get(bucketKey);
      if (!entry || entry.expiresAtMs <= nowMs) {
        if (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
          for (const [k, v] of memoryBuckets.entries()) {
            if (v.expiresAtMs <= nowMs) memoryBuckets.delete(k);
          }
          if (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
            const firstKey = memoryBuckets.keys().next().value;
            if (firstKey) memoryBuckets.delete(firstKey);
          }
        }
        entry = { count: 0, expiresAtMs: nowMs + windowSec * 1000 };
        memoryBuckets.set(bucketKey, entry);
      }
      entry.count++;
      count = entry.count;
    }

    res.setHeader('X-RateLimit-Limit', String(config.rateLimit.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, config.rateLimit.maxRequests - count)));

    if (count > config.rateLimit.maxRequests) {
      res
        .status(429)
        .json(buildErrorResponse('CONFLICT', 'Rate limit exceeded. Please retry shortly.', req.originalUrl));
      return;
    }

    next();
  };
}
