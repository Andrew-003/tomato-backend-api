import type { AppConfig } from '../../shared/config.js';
import type { PgPool } from '../../shared/db.js';
import { ApiError } from '../../shared/errors.js';
import { haversineKm, isValidCoordinate } from '../../shared/geo.js';
import type { RedisClientWrapper } from '../../shared/redis.js';
import type { InMemoryStore } from '../../shared/store.js';
import { UserRole, type AuthenticatedUser } from '../../shared/types.js';
import type { TrackingService } from '../tracking/tracking.service.js';

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
  lastSeenAtMs: number;
}

export class RiderLocationService {
  constructor(
    private readonly store: InMemoryStore,
    private readonly config: AppConfig,
    private readonly trackingService: TrackingService,
    private readonly redis: RedisClientWrapper,
    private readonly pool: PgPool | null
  ) {}

  public async recordPing(
    riderId: string,
    lat: number,
    lng: number,
    actor: AuthenticatedUser
  ) {
    if (actor.role !== UserRole.ADMIN && (actor.role !== UserRole.RIDER || actor.actorId !== riderId)) {
      throw new ApiError('FORBIDDEN', 'Riders can only update their own location');
    }
    if (!isValidCoordinate(lat, lng)) {
      throw new ApiError('INVALID_COORDINATES');
    }

    const nowMs = Date.now();
    const recordedAt = new Date(nowMs).toISOString();

    if (this.pool) {
      const result = await this.pool.query(
        `UPDATE riders
           SET last_known_lat = $2, last_known_lng = $3, last_seen_at = $4
         WHERE id = $1
         RETURNING id`,
        [riderId, lat, lng, recordedAt]
      );
      if (result.rowCount === 0) {
        throw new ApiError('RESOURCE_NOT_FOUND', 'Rider not found');
      }
    } else {
      const rider = this.store.riders.get(riderId);
      if (!rider) {
        throw new ApiError('RESOURCE_NOT_FOUND', 'Rider not found');
      }
      rider.lastKnownLat = lat;
      rider.lastKnownLng = lng;
      rider.lastSeenAt = recordedAt;
    }

    // Always keep local mirror updated so Redis outages degrade gracefully without dropping pings.
    this.store.riderLocations.set(riderId, {
      riderId,
      lat,
      lng,
      recordedAt,
      recordedAtMs: nowMs,
    });

    // Single pipeline (GEOADD + ZADD = 2 commands) on Upstash Redis.
    await this.redis.recordRiderLocation(riderId, lat, lng, nowMs);

    await this.trackingService.publishRiderLocationForActiveOrders(riderId);

    return {
      riderId,
      lat,
      lng,
      recordedAt,
      online: true,
    };
  }

  public async registerLocationSafe(riderId: string, lat: number, lng: number, nowMs: number): Promise<void> {
    const recordedAt = new Date(nowMs).toISOString();
    const rider = this.store.riders.get(riderId);
    if (rider) {
      rider.lastKnownLat = lat;
      rider.lastKnownLng = lng;
      rider.lastSeenAt = recordedAt;
    }
    this.store.riderLocations.set(riderId, {
      riderId,
      lat,
      lng,
      recordedAt,
      recordedAtMs: nowMs,
    });
    await this.redis.recordRiderLocation(riderId, lat, lng, nowMs);
  }

  public async registerLocationsBatchSafe(
    entries: Array<{ riderId: string; lat: number; lng: number }>,
    nowMs: number
  ): Promise<void> {
    if (entries.length === 0) return;
    const recordedAt = new Date(nowMs).toISOString();
    for (const e of entries) {
      const rider = this.store.riders.get(e.riderId);
      if (rider) {
        rider.lastKnownLat = e.lat;
        rider.lastKnownLng = e.lng;
        rider.lastSeenAt = recordedAt;
      }
      this.store.riderLocations.set(e.riderId, {
        riderId: e.riderId,
        lat: e.lat,
        lng: e.lng,
        recordedAt,
        recordedAtMs: nowMs,
      });
    }
    await this.redis.recordRiderLocationsBatch(entries, nowMs);
  }

  public async isOnline(riderId: string, nowMs: number): Promise<boolean> {
    const cutoff = nowMs - this.config.dispatch.riderStaleSeconds * 1000;
    const redisResult = await this.redis.isOnline(riderId, cutoff);
    if (redisResult !== null) return redisResult;

    const entry = this.store.riderLocations.get(riderId);
    if (entry && entry.recordedAtMs >= cutoff) return true;

    if (this.pool) {
      const { rows } = await this.pool.query<{ online: boolean }>(
        'SELECT (last_seen_at >= $2) AS online FROM riders WHERE id = $1',
        [riderId, new Date(cutoff).toISOString()]
      );
      return rows[0]?.online === true;
    }
    return false;
  }

  public async findNearbyOnlineRiders(
    centerLat: number,
    centerLng: number,
    radiusKm: number,
    nowMs: number
  ): Promise<NearbyRider[]> {
    const cutoff = nowMs - this.config.dispatch.riderStaleSeconds * 1000;

    // 1. Fast path: Redis GEOSEARCH + batched ZMSCORE (2 commands total on Upstash).
    const redisHits = await this.redis.findNearbyRiders(centerLat, centerLng, radiusKm, cutoff);
    if (redisHits !== null) {
      return redisHits.map((r) => {
        const local = this.store.riderLocations.get(r.riderId);
        return {
          riderId: r.riderId,
          distanceKm: r.distanceKm,
          lat: local?.lat ?? centerLat,
          lng: local?.lng ?? centerLng,
          lastSeenAtMs: r.lastSeenAtMs,
        };
      });
    }

    // 2. Fallback when Redis is unset or degraded: Postgres recent riders.
    if (this.pool) {
      const { rows } = await this.pool.query<{
        id: string;
        last_known_lat: number;
        last_known_lng: number;
        last_seen_at: Date;
      }>(
        `SELECT id, last_known_lat, last_known_lng, last_seen_at
           FROM riders
          WHERE available = TRUE
            AND last_known_lat IS NOT NULL
            AND last_known_lng IS NOT NULL
            AND last_seen_at >= $1`,
        [new Date(cutoff).toISOString()]
      );
      const matches: NearbyRider[] = [];
      for (const row of rows) {
        const distanceKm = haversineKm(centerLat, centerLng, row.last_known_lat, row.last_known_lng);
        if (distanceKm <= radiusKm) {
          matches.push({
            riderId: row.id,
            distanceKm,
            lat: row.last_known_lat,
            lng: row.last_known_lng,
            lastSeenAtMs: new Date(row.last_seen_at).getTime(),
          });
        }
      }
      matches.sort((a, b) => a.distanceKm - b.distanceKm);
      return matches;
    }

    // 3. Pure in-memory mode.
    const matches: NearbyRider[] = [];
    for (const loc of this.store.riderLocations.values()) {
      if (loc.recordedAtMs < cutoff) continue;
      const distanceKm = haversineKm(centerLat, centerLng, loc.lat, loc.lng);
      if (distanceKm <= radiusKm) {
        matches.push({
          riderId: loc.riderId,
          distanceKm,
          lat: loc.lat,
          lng: loc.lng,
          lastSeenAtMs: loc.recordedAtMs,
        });
      }
    }
    matches.sort((a, b) => a.distanceKm - b.distanceKm);
    return matches;
  }

  public async evictStaleRiders(nowMs = Date.now()): Promise<number> {
    const cutoff = nowMs - this.config.dispatch.riderStaleSeconds * 1000;
    let evicted = 0;

    const redisEvicted = await this.redis.evictStaleRiders(cutoff);
    if (redisEvicted !== null) {
      evicted += redisEvicted;
    }

    for (const [riderId, loc] of this.store.riderLocations.entries()) {
      if (loc.recordedAtMs < cutoff) {
        this.store.riderLocations.delete(riderId);
        if (redisEvicted === null) evicted++;
      }
    }
    return evicted;
  }

  public async countOnlineRiders(nowMs = Date.now()): Promise<number> {
    const cutoff = nowMs - this.config.dispatch.riderStaleSeconds * 1000;
    const redisCount = await this.redis.countOnlineRiders(cutoff);
    if (redisCount !== null) return redisCount;

    if (this.pool) {
      const { rows } = await this.pool.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM riders WHERE last_seen_at >= $1',
        [new Date(cutoff).toISOString()]
      );
      return Number(rows[0]?.count ?? 0);
    }

    return this.store.countOnlineRiders(nowMs, this.config.dispatch.riderStaleSeconds);
  }
}
