import { Redis } from 'ioredis';
import type { AppConfig } from './config.js';

const EVICT_STALE_LUA = `
local seenKey = KEYS[1]
local geoKey = KEYS[2]
local cutoff = ARGV[1]
local stale = redis.call('ZRANGEBYSCORE', seenKey, '-inf', cutoff, 'LIMIT', 0, 200)
if #stale > 0 then
  redis.call('ZREM', seenKey, unpack(stale))
  redis.call('ZREM', geoKey, unpack(stale))
end
return #stale
`;

const RATE_LIMIT_LUA = `
local key = KEYS[1]
local window = tonumber(ARGV[1])
local count = redis.call('INCR', key)
if count == 1 then
  redis.call('EXPIRE', key, window)
end
return count
`;

export interface RedisNearbyEntry {
  riderId: string;
  distanceKm: number;
  lastSeenAtMs: number;
}

/**
 * Upstash-friendly Redis client:
 * - TLS auto-enabled for rediss://
 * - Fail-fast (enableOfflineQueue: false) so outages never leak RAM or wedge requests
 * - Minimizes command count per operation via single pipelines and Lua scripts (no KEYS scans)
 */
export class RedisClientWrapper {
  private readonly client: Redis | null;
  private readonly geoKey: string;
  private readonly seenKey: string;
  private readonly queueKey: string;
  private readonly prefix: string;
  private available = false;
  private lastError: string | null = null;

  constructor(private readonly config: AppConfig) {
    this.prefix = config.redis.keyPrefix;
    this.geoKey = `${this.prefix}riders:geo`;
    this.seenKey = `${this.prefix}riders:seen`;
    this.queueKey = `${this.prefix}dispatch:queue`;

    if (!config.redis.url) {
      this.client = null;
      return;
    }

    const useTls = config.redis.url.startsWith('rediss://');
    this.client = new Redis(config.redis.url, {
      tls: useTls ? {} : undefined,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: config.redis.commandTimeoutMs,
      commandTimeout: config.redis.commandTimeoutMs,
      retryStrategy: (times) => Math.min(times * 500, 10_000),
    });

    this.client.on('ready', () => {
      this.available = true;
      this.lastError = null;
      console.info('[tomato-live][redis] connected');
    });

    this.client.on('error', (err) => {
      this.available = false;
      this.lastError = err.message;
    });

    this.client.on('close', () => {
      this.available = false;
    });
  }

  public isConfigured(): boolean {
    return this.client !== null;
  }

  public isAvailable(): boolean {
    return this.client !== null && this.available;
  }

  public async connect(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.connect();
      this.available = true;
      this.lastError = null;
    } catch (err) {
      this.available = false;
      this.lastError = err instanceof Error ? err.message : 'connect failed';
      console.warn(
        '[tomato-live][redis] unavailable at startup, running with graceful degradation:',
        this.lastError
      );
    }
  }

  public async close(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }

  public async healthCheck(): Promise<{ status: 'UP' | 'DOWN' | 'DISABLED'; latencyMs?: number; error?: string }> {
    if (!this.client) return { status: 'DISABLED' };
    const start = Date.now();
    try {
      await this.client.ping();
      this.available = true;
      this.lastError = null;
      return { status: 'UP', latencyMs: Date.now() - start };
    } catch (err) {
      this.available = false;
      this.lastError = err instanceof Error ? err.message : 'ping failed';
      return { status: 'DOWN', latencyMs: Date.now() - start, error: this.lastError };
    }
  }

  // Single pipeline (2 commands total) per rider GPS ping.
  public async recordRiderLocation(riderId: string, lat: number, lng: number, nowMs: number): Promise<boolean> {
    if (!this.client || !this.available) return false;
    try {
      const pipeline = this.client.pipeline();
      pipeline.geoadd(this.geoKey, lng, lat, riderId);
      pipeline.zadd(this.seenKey, nowMs, riderId);
      await pipeline.exec();
      return true;
    } catch (err) {
      this.markDegraded(err);
      return false;
    }
  }

  // Single pipeline for bulk rider seeding (e.g. /api/eval/actors) — 1 round-trip on Upstash.
  public async recordRiderLocationsBatch(
    entries: Array<{ riderId: string; lat: number; lng: number }>,
    nowMs: number
  ): Promise<boolean> {
    if (!this.client || !this.available || entries.length === 0) return false;
    try {
      const pipeline = this.client.pipeline();
      const geoArgs: Array<string | number> = [];
      const seenArgs: Array<string | number> = [];
      for (const e of entries) {
        geoArgs.push(e.lng, e.lat, e.riderId);
        seenArgs.push(nowMs, e.riderId);
      }
      pipeline.geoadd(this.geoKey, ...geoArgs);
      pipeline.zadd(this.seenKey, ...seenArgs);
      await pipeline.exec();
      return true;
    } catch (err) {
      this.markDegraded(err);
      return false;
    }
  }

  // Two commands total: GEOSEARCH + batched ZMSCORE.
  public async findNearbyRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    cutoffMs: number
  ): Promise<RedisNearbyEntry[] | null> {
    if (!this.client || !this.available) return null;
    try {
      const raw = (await this.client.geosearch(
        this.geoKey,
        'FROMLONLAT',
        lng,
        lat,
        'BYRADIUS',
        radiusKm,
        'km',
        'ASC',
        'WITHDIST'
      )) as Array<[string, string]>;

      if (!raw || raw.length === 0) return [];
      const ids = raw.map(([id]) => id);
      const scores = await this.client.zmscore(this.seenKey, ...ids);
      const results: RedisNearbyEntry[] = [];
      for (let i = 0; i < raw.length; i++) {
        const lastSeen = scores[i] ? Number(scores[i]) : 0;
        if (lastSeen >= cutoffMs) {
          results.push({
            riderId: raw[i][0],
            distanceKm: Number.parseFloat(raw[i][1]),
            lastSeenAtMs: lastSeen,
          });
        }
      }
      return results;
    } catch (err) {
      this.markDegraded(err);
      return null;
    }
  }

  public async isOnline(riderId: string, cutoffMs: number): Promise<boolean | null> {
    if (!this.client || !this.available) return null;
    try {
      const score = await this.client.zscore(this.seenKey, riderId);
      return score !== null && Number(score) >= cutoffMs;
    } catch (err) {
      this.markDegraded(err);
      return null;
    }
  }

  // Single Lua script (1 command total) to evict stale riders from both structures.
  public async evictStaleRiders(cutoffMs: number): Promise<number | null> {
    if (!this.client || !this.available) return null;
    try {
      const evicted = await this.client.eval(EVICT_STALE_LUA, 2, this.seenKey, this.geoKey, String(cutoffMs));
      return Number(evicted);
    } catch (err) {
      this.markDegraded(err);
      return null;
    }
  }

  public async enqueueDispatch(orderId: string): Promise<boolean> {
    if (!this.client || !this.available) return false;
    try {
      await this.client.lpush(this.queueKey, orderId);
      return true;
    } catch (err) {
      this.markDegraded(err);
      return false;
    }
  }

  public async dequeueDispatch(): Promise<string | null> {
    if (!this.client || !this.available) return null;
    try {
      return await this.client.rpop(this.queueKey);
    } catch (err) {
      this.markDegraded(err);
      return null;
    }
  }

  public async queueLength(): Promise<number | null> {
    if (!this.client || !this.available) return null;
    try {
      return await this.client.llen(this.queueKey);
    } catch (err) {
      this.markDegraded(err);
      return null;
    }
  }

  public async countOnlineRiders(cutoffMs: number): Promise<number | null> {
    if (!this.client || !this.available) return null;
    try {
      return await this.client.zcount(this.seenKey, cutoffMs, '+inf');
    } catch (err) {
      this.markDegraded(err);
      return null;
    }
  }

  // Single Lua script (1 command total) for fixed-window rate limiting.
  public async checkRateLimit(bucket: string, windowSeconds: number): Promise<number | null> {
    if (!this.client || !this.available) return null;
    try {
      const count = await this.client.eval(
        RATE_LIMIT_LUA,
        1,
        `${this.prefix}rl:${bucket}`,
        String(windowSeconds)
      );
      return Number(count);
    } catch (err) {
      this.markDegraded(err);
      return null;
    }
  }

  private markDegraded(err: unknown): void {
    this.available = false;
    this.lastError = err instanceof Error ? err.message : 'redis error';
  }
}
