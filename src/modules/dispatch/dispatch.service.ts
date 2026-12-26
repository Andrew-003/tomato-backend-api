import crypto from 'node:crypto';
import type { AppConfig } from '../../shared/config.js';
import { withTx, type PgPool } from '../../shared/db.js';
import { ApiError } from '../../shared/errors.js';
import { haversineKm } from '../../shared/geo.js';
import type { MetricsRegistry } from '../../shared/metrics.js';
import type { RedisClientWrapper } from '../../shared/redis.js';
import type { InMemoryStore } from '../../shared/store.js';
import {
  AssignmentStatus,
  DispatchJobStatus,
  OfferStatus,
  OrderStatus,
  UserRole,
  type AuthenticatedUser,
  type DispatchJobEntity,
  type RestaurantEntity,
  type RiderOfferEntity,
} from '../../shared/types.js';
import type { RiderLocationService } from '../rider/rider.service.js';
import type { TrackingService } from '../tracking/tracking.service.js';

export interface RiderOffersResponse {
  offers: Array<{
    offer_id: string;
    order_id: string;
  }>;
}

export interface AcceptOfferResponse {
  assignment_id: string;
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: string;
  assigned_at: string;
}

export class DispatchService {
  constructor(
    private readonly store: InMemoryStore,
    private readonly riderLocationService: RiderLocationService,
    private readonly trackingService: TrackingService,
    private readonly config: AppConfig,
    private readonly metrics: MetricsRegistry,
    private readonly redis: RedisClientWrapper,
    private readonly pool: PgPool | null
  ) {}

  public async getValidOffersForRider(riderId: string, actor: AuthenticatedUser): Promise<RiderOffersResponse> {
    if (actor.role !== UserRole.ADMIN && (actor.role !== UserRole.RIDER || actor.actorId !== riderId)) {
      throw new ApiError('FORBIDDEN', 'Riders can only view their own offers');
    }

    if (this.pool) {
      const { rows } = await this.pool.query<{ id: string; order_id: string }>(
        `SELECT id, order_id
           FROM rider_offers
          WHERE rider_id = $1
            AND status = 'PENDING'
            AND expires_at > NOW()
          ORDER BY created_at ASC`,
        [riderId]
      );
      return {
        offers: rows.map((r) => ({ offer_id: r.id, order_id: r.order_id })),
      };
    }

    const nowMs = Date.now();
    const offers: RiderOffersResponse['offers'] = [];
    for (const o of this.store.riderOffers.values()) {
      if (o.riderId === riderId && o.status === OfferStatus.PENDING && o.expiresAtMs > nowMs) {
        offers.push({ offer_id: o.id, order_id: o.orderId });
      }
    }
    return { offers };
  }

  public async acceptOffer(riderId: string, offerId: string, actor: AuthenticatedUser): Promise<AcceptOfferResponse> {
    if (actor.role !== UserRole.ADMIN && (actor.role !== UserRole.RIDER || actor.actorId !== riderId)) {
      throw new ApiError('FORBIDDEN', 'Riders can only accept their own offers');
    }

    if (this.pool) {
      let notifyOrderId: string | null = null;
      const response = await withTx(this.pool, async (client) => {
        // Preview without lock only to discover orderId for global lock ordering.
        const previewRes = await client.query<{ order_id: string; rider_id: string }>(
          'SELECT order_id, rider_id FROM rider_offers WHERE id = $1',
          [offerId]
        );
        const preview = previewRes.rows[0];
        if (!preview) throw new ApiError('RESOURCE_NOT_FOUND', 'Offer not found');
        if (preview.rider_id !== riderId) {
          throw new ApiError('FORBIDDEN', 'This offer does not belong to you');
        }

        // Strict global lock order: orders -> riders -> rider_offers
        const orderRes = await client.query<{ id: string; status: OrderStatus }>(
          'SELECT id, status FROM orders WHERE id = $1 FOR UPDATE',
          [preview.order_id]
        );
        const order = orderRes.rows[0];
        if (!order) throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');

        const riderRes = await client.query<{ id: string; max_capacity: number }>(
          'SELECT id, max_capacity FROM riders WHERE id = $1 FOR UPDATE',
          [riderId]
        );
        const rider = riderRes.rows[0];
        if (!rider) throw new ApiError('RESOURCE_NOT_FOUND', 'Rider not found');

        const offerRes = await client.query<{
          id: string;
          order_id: string;
          rider_id: string;
          status: OfferStatus;
          expires_at: Date;
        }>('SELECT id, order_id, rider_id, status, expires_at FROM rider_offers WHERE id = $1 FOR UPDATE', [
          offerId,
        ]);
        const offer = offerRes.rows[0];
        if (!offer) throw new ApiError('RESOURCE_NOT_FOUND', 'Offer not found');
        if (offer.rider_id !== riderId) {
          throw new ApiError('FORBIDDEN', 'This offer does not belong to you');
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        if (offer.status === OfferStatus.ACCEPTED) {
          throw new ApiError('OFFER_ALREADY_ACCEPTED');
        }
        if (
          offer.status === OfferStatus.EXPIRED ||
          (offer.status === OfferStatus.PENDING && new Date(offer.expires_at).getTime() <= nowMs)
        ) {
          await client.query(
            `UPDATE rider_offers SET status = 'EXPIRED', updated_at = $2 WHERE id = $1 AND status = 'PENDING'`,
            [offerId, nowIso]
          );
          throw new ApiError('OFFER_EXPIRED');
        }
        if (offer.status !== OfferStatus.PENDING) {
          throw new ApiError('OFFER_NOT_AVAILABLE', `Offer status is ${offer.status}`);
        }
        if (order.status !== OrderStatus.READY) {
          throw new ApiError(
            'INVALID_STATE_TRANSITION',
            `Order is no longer READY for pickup (current: ${order.status})`
          );
        }

        const assignedRes = await client.query<{ exists: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM rider_assignments WHERE order_id = $1 AND status = 'ACTIVE') AS exists`,
          [order.id]
        );
        if (assignedRes.rows[0]?.exists) {
          throw new ApiError('ORDER_ALREADY_ASSIGNED');
        }

        const capRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM rider_assignments WHERE rider_id = $1 AND status = 'ACTIVE'`,
          [riderId]
        );
        if (Number(capRes.rows[0]?.count ?? 0) >= rider.max_capacity) {
          throw new ApiError('RIDER_CAPACITY_EXCEEDED');
        }

        await client.query(
          `UPDATE rider_offers SET status = 'ACCEPTED', responded_at = $2, updated_at = $2 WHERE id = $1`,
          [offer.id, nowIso]
        );
        await client.query(
          `UPDATE rider_offers SET status = 'CANCELLED', updated_at = $3
            WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
          [order.id, offer.id, nowIso]
        );

        const assignmentId = crypto.randomUUID();
        try {
          await client.query(
            `INSERT INTO rider_assignments (id, order_id, rider_id, offer_id, status, assigned_at)
             VALUES ($1,$2,$3,$4,'ACTIVE',$5)`,
            [assignmentId, order.id, riderId, offer.id, nowIso]
          );
        } catch (err) {
          if ((err as { code?: string }).code === '23505') {
            throw new ApiError('ORDER_ALREADY_ASSIGNED');
          }
          throw err;
        }

        await client.query(
          `UPDATE orders SET assigned_rider_id = $2, updated_at = $3 WHERE id = $1`,
          [order.id, riderId, nowIso]
        );
        await client.query(
          `UPDATE dispatch_jobs SET status = 'ASSIGNED', updated_at = $2 WHERE order_id = $1`,
          [order.id, nowIso]
        );

        this.metrics.offersAccepted++;
        notifyOrderId = order.id;

        return {
          assignment_id: assignmentId,
          offer_id: offer.id,
          order_id: order.id,
          rider_id: riderId,
          status: AssignmentStatus.ACTIVE,
          assigned_at: nowIso,
        };
      });

      if (notifyOrderId) {
        await this.trackingService.publishOrderStatusUpdate(notifyOrderId, 'RIDER_ASSIGNED');
      }
      return response;
    }

    // In-memory engine fallback.
    const offer = this.store.riderOffers.get(offerId);
    if (!offer) throw new ApiError('RESOURCE_NOT_FOUND', 'Offer not found');
    if (offer.riderId !== riderId) {
      throw new ApiError('FORBIDDEN', 'This offer does not belong to you');
    }
    const order = this.store.orders.get(offer.orderId);
    if (!order) throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');
    const rider = this.store.riders.get(riderId);
    if (!rider) throw new ApiError('RESOURCE_NOT_FOUND', 'Rider not found');

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (offer.status === OfferStatus.ACCEPTED) throw new ApiError('OFFER_ALREADY_ACCEPTED');
    if (
      offer.status === OfferStatus.EXPIRED ||
      (offer.status === OfferStatus.PENDING && offer.expiresAtMs <= nowMs)
    ) {
      offer.status = OfferStatus.EXPIRED;
      offer.updatedAt = nowIso;
      throw new ApiError('OFFER_EXPIRED');
    }
    if (offer.status !== OfferStatus.PENDING) {
      throw new ApiError('OFFER_NOT_AVAILABLE', `Offer status is ${offer.status}`);
    }
    if (order.status !== OrderStatus.READY) {
      throw new ApiError(
        'INVALID_STATE_TRANSITION',
        `Order is no longer READY for pickup (current: ${order.status})`
      );
    }
    if (this.store.hasActiveAssignmentForOrder(order.id)) {
      throw new ApiError('ORDER_ALREADY_ASSIGNED');
    }

    const activeAssignments = this.store.countActiveAssignmentsForRider(riderId);
    if (activeAssignments >= rider.maxCapacity) {
      throw new ApiError('RIDER_CAPACITY_EXCEEDED');
    }

    offer.status = OfferStatus.ACCEPTED;
    offer.respondedAt = nowIso;
    offer.updatedAt = nowIso;

    for (const other of this.store.riderOffers.values()) {
      if (other.orderId === order.id && other.id !== offer.id && other.status === OfferStatus.PENDING) {
        other.status = OfferStatus.CANCELLED;
        other.updatedAt = nowIso;
      }
    }

    const assignmentId = crypto.randomUUID();
    this.store.riderAssignments.set(assignmentId, {
      id: assignmentId,
      orderId: order.id,
      riderId,
      offerId: offer.id,
      status: AssignmentStatus.ACTIVE,
      assignedAt: nowIso,
      completedAt: null,
      cancelledAt: null,
    });

    order.assignedRiderId = riderId;
    order.updatedAt = nowIso;

    const job = this.store.dispatchJobsByOrderId.get(order.id);
    if (job) {
      job.status = DispatchJobStatus.ASSIGNED;
      job.updatedAt = nowIso;
    }

    this.metrics.offersAccepted++;
    await this.trackingService.publishOrderStatusUpdate(order.id, 'RIDER_ASSIGNED');

    return {
      assignment_id: assignmentId,
      offer_id: offer.id,
      order_id: order.id,
      rider_id: riderId,
      status: AssignmentStatus.ACTIVE,
      assigned_at: nowIso,
    };
  }

  public async dispatchOrder(orderId: string, nowMs = Date.now()): Promise<RiderOfferEntity | null> {
    if (this.pool) {
      return this.dispatchOrderPg(orderId, nowMs);
    }
    return this.dispatchOrderMemory(orderId, nowMs);
  }

  private async dispatchOrderPg(orderId: string, nowMs: number): Promise<RiderOfferEntity | null> {
    const nowIso = new Date(nowMs).toISOString();
    const baseRadius = Math.max(1, this.config.dispatch.searchRadiusKm);
    const maxRadius = Math.max(baseRadius, this.config.dispatch.maxSearchRadiusKm);

    return withTx(this.pool!, async (client) => {
      // 1. Lock order row first.
      const orderRes = await client.query<{
        id: string;
        restaurant_id: string;
        status: OrderStatus;
        delivery_lat: number;
        delivery_lng: number;
      }>('SELECT id, restaurant_id, status, delivery_lat, delivery_lng FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const order = orderRes.rows[0];
      if (!order) return null;

      if (order.status !== OrderStatus.READY) {
        const termStatus = order.status === OrderStatus.CANCELLED ? 'CANCELLED' : 'ASSIGNED';
        await client.query(
          `UPDATE dispatch_jobs SET status = $2, updated_at = $3 WHERE order_id = $1`,
          [orderId, termStatus, nowIso]
        );
        return null;
      }

      const assignedRes = await client.query<{ exists: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM rider_assignments WHERE order_id = $1 AND status = 'ACTIVE') AS exists`,
        [orderId]
      );
      if (assignedRes.rows[0]?.exists) {
        await client.query(
          `UPDATE dispatch_jobs SET status = 'ASSIGNED', updated_at = $2 WHERE order_id = $1`,
          [orderId, nowIso]
        );
        return null;
      }

      // Expire any stale pending offers for this order.
      const expiredRes = await client.query(
        `UPDATE rider_offers SET status = 'EXPIRED', updated_at = $2
          WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= $2`,
        [orderId, nowIso]
      );
      if (expiredRes.rowCount) this.metrics.offersExpired += expiredRes.rowCount;

      const activeOfferRes = await client.query<{ exists: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM rider_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > $2) AS exists`,
        [orderId, nowIso]
      );
      if (activeOfferRes.rows[0]?.exists) return null;

      const restRes = await client.query<{ latitude: number; longitude: number }>(
        'SELECT latitude, longitude FROM restaurants WHERE id = $1',
        [order.restaurant_id]
      );
      const restaurant = restRes.rows[0];
      if (!restaurant) {
        await this.schedulePgBackoff(client, orderId, 'Restaurant not found', nowMs, nowIso);
        return null;
      }

      const attemptedRes = await client.query<{ rider_id: string }>(
        'SELECT rider_id FROM rider_offers WHERE order_id = $1',
        [orderId]
      );
      const excluded = new Set(attemptedRes.rows.map((r) => r.rider_id));
      const existingCount = attemptedRes.rows.length;

      // Surge-aware initial radius when unassigned READY demand exceeds online supply.
      const pendingReadyRes = await client.query<{ ready_count: string }>(
        `SELECT COUNT(*)::text AS ready_count
           FROM orders o
          WHERE o.status = 'READY'
            AND NOT EXISTS (SELECT 1 FROM rider_assignments a WHERE a.order_id = o.id AND a.status = 'ACTIVE')`
      );
      const onlineCount = await this.riderLocationService.countOnlineRiders(nowMs);
      const startRadius = computeSurgeStartRadius(
        baseRadius,
        maxRadius,
        Number(pendingReadyRes.rows[0]?.ready_count ?? 0),
        onlineCount
      );

      const passes: Array<Set<string>> = [excluded];
      if (excluded.size > 0) passes.push(new Set());

      for (const passExcluded of passes) {
        let radius = startRadius;
        const evaluated = new Set<string>();

        while (true) {
          const nearby = await this.riderLocationService.findNearbyOnlineRiders(
            restaurant.latitude,
            restaurant.longitude,
            radius,
            nowMs
          );

          const unvisited = nearby.filter(
            (c) => !passExcluded.has(c.riderId) && !evaluated.has(c.riderId)
          );
          for (const c of unvisited) evaluated.add(c.riderId);

          if (unvisited.length > 0) {
            const candidateIds = unvisited.map((c) => c.riderId);
            const distById = new Map(unvisited.map((c) => [c.riderId, c.distanceKm]));

            // Single batched capacity + active-dropoff query to skip full riders without per-rider FOR UPDATE loops.
            const eligRes = await client.query<{
              id: string;
              active: string;
              pending: string;
              max_capacity: number;
              active_lat: number | null;
              active_lng: number | null;
            }>(
              `SELECT r.id,
                      r.max_capacity,
                      COALESCE(a.cnt, 0)::text AS active,
                      COALESCE(p.cnt, 0)::text AS pending,
                      d.delivery_lat AS active_lat,
                      d.delivery_lng AS active_lng
                 FROM riders r
                 LEFT JOIN (
                   SELECT rider_id, COUNT(*) AS cnt
                     FROM rider_assignments
                    WHERE status = 'ACTIVE' AND rider_id = ANY($1::uuid[])
                    GROUP BY rider_id
                 ) a ON a.rider_id = r.id
                 LEFT JOIN (
                   SELECT rider_id, COUNT(*) AS cnt
                     FROM rider_offers
                    WHERE status = 'PENDING' AND expires_at > $2 AND rider_id = ANY($1::uuid[])
                    GROUP BY rider_id
                 ) p ON p.rider_id = r.id
                 LEFT JOIN LATERAL (
                   SELECT o2.delivery_lat, o2.delivery_lng
                     FROM rider_assignments ra
                     JOIN orders o2 ON o2.id = ra.order_id
                    WHERE ra.rider_id = r.id AND ra.status = 'ACTIVE'
                    ORDER BY ra.assigned_at DESC
                    LIMIT 1
                 ) d ON TRUE
                WHERE r.id = ANY($1::uuid[])
                  AND r.available = TRUE`,
              [candidateIds, nowIso]
            );

            const ranked = eligRes.rows
              .filter((r) => Number(r.active) + Number(r.pending) < r.max_capacity)
              .map((r) => {
                const dist = distById.get(r.id) ?? Number.POSITIVE_INFINITY;
                let batchBoost = 0;
                if (r.active_lat !== null && r.active_lng !== null) {
                  const dropoffKm = haversineKm(
                    r.active_lat,
                    r.active_lng,
                    order.delivery_lat,
                    order.delivery_lng
                  );
                  if (dropoffKm <= 3) batchBoost = 0.75;
                }
                return { id: r.id, score: dist - batchBoost };
              })
              .sort((a, b) => a.score - b.score);

            for (const candidate of ranked) {
              // 2. Lock rider row (strict lock order: orders -> riders -> rider_offers) and re-verify capacity.
              const riderRes = await client.query<{
                id: string;
                available: boolean;
                max_capacity: number;
              }>('SELECT id, available, max_capacity FROM riders WHERE id = $1 FOR UPDATE', [
                candidate.id,
              ]);
              const rider = riderRes.rows[0];
              if (!rider || !rider.available) continue;

              const capRes = await client.query<{ active: string; pending: string }>(
                `SELECT
                   (SELECT COUNT(*) FROM rider_assignments WHERE rider_id = $1 AND status = 'ACTIVE')::text AS active,
                   (SELECT COUNT(*) FROM rider_offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > $2)::text AS pending`,
                [rider.id, nowIso]
              );
              const active = Number(capRes.rows[0]?.active ?? 0);
              const pending = Number(capRes.rows[0]?.pending ?? 0);
              if (active + pending >= rider.max_capacity) continue;

              const nextAttempt = existingCount + 1;
              const expiresAtMs = nowMs + this.config.dispatch.offerTtlSeconds * 1000;
              const expiresAtIso = new Date(expiresAtMs).toISOString();
              const offerId = crypto.randomUUID();

              try {
                await client.query(
                  `INSERT INTO rider_offers (id, order_id, rider_id, attempt_number, status, expires_at, created_at, updated_at)
                   VALUES ($1,$2,$3,$4,'PENDING',$5,$6,$6)`,
                  [offerId, orderId, rider.id, nextAttempt, expiresAtIso, nowIso]
                );
              } catch (err) {
                if ((err as { code?: string }).code === '23505') {
                  return null;
                }
                throw err;
              }

              await client.query(
                `INSERT INTO dispatch_jobs (id, order_id, status, attempt_count, next_run_at, last_error, created_at, updated_at)
                 VALUES ($1,$2,'OFFERED',$3,$4,NULL,$5,$5)
                 ON CONFLICT (order_id) DO UPDATE
                   SET status = 'OFFERED', attempt_count = EXCLUDED.attempt_count,
                       next_run_at = EXCLUDED.next_run_at, last_error = NULL, updated_at = EXCLUDED.updated_at`,
                [crypto.randomUUID(), orderId, nextAttempt, expiresAtIso, nowIso]
              );

              this.metrics.offersDispatched++;
              return {
                id: offerId,
                orderId,
                riderId: rider.id,
                attemptNumber: nextAttempt,
                status: OfferStatus.PENDING,
                expiresAtMs,
                expiresAt: expiresAtIso,
                respondedAt: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              };
            }
          }

          if (radius >= maxRadius) break;
          radius = Math.min(maxRadius, radius * 2);
        }
      }

      await this.schedulePgBackoff(
        client,
        orderId,
        'No eligible nearby rider with free capacity',
        nowMs,
        nowIso
      );
      return null;
    });
  }

  private async dispatchOrderMemory(orderId: string, nowMs: number): Promise<RiderOfferEntity | null> {
    const nowIso = new Date(nowMs).toISOString();
    const order = this.store.orders.get(orderId);
    if (!order) return null;

    if (order.status !== OrderStatus.READY) {
      this.markJobTerminal(
        orderId,
        order.status === OrderStatus.CANCELLED ? DispatchJobStatus.CANCELLED : DispatchJobStatus.ASSIGNED,
        nowIso
      );
      return null;
    }
    if (this.store.hasActiveAssignmentForOrder(orderId)) {
      this.markJobTerminal(orderId, DispatchJobStatus.ASSIGNED, nowIso);
      return null;
    }
    if (this.store.countActivePendingOffersForOrder(orderId, nowMs) > 0) {
      return null;
    }

    const existingOffers: RiderOfferEntity[] = [];
    const excluded = new Set<string>();
    for (const offer of this.store.riderOffers.values()) {
      if (offer.orderId !== orderId) continue;
      existingOffers.push(offer);
      excluded.add(offer.riderId);
      if (offer.status === OfferStatus.PENDING && offer.expiresAtMs <= nowMs) {
        offer.status = OfferStatus.EXPIRED;
        offer.updatedAt = nowIso;
        this.metrics.offersExpired++;
      }
    }

    const restaurant = this.store.restaurants.get(order.restaurantId);
    if (!restaurant) {
      this.scheduleBackoff(orderId, 'Restaurant not found', nowMs, nowIso);
      return null;
    }

    const baseRadius = Math.max(1, this.config.dispatch.searchRadiusKm);
    const maxRadius = Math.max(baseRadius, this.config.dispatch.maxSearchRadiusKm);

    let pendingReady = 0;
    for (const o of this.store.orders.values()) {
      if (o.status === OrderStatus.READY && !this.store.hasActiveAssignmentForOrder(o.id)) {
        pendingReady++;
      }
    }
    const onlineRiders = await this.riderLocationService.countOnlineRiders(nowMs);
    const startRadius = computeSurgeStartRadius(baseRadius, maxRadius, pendingReady, onlineRiders);

    const freshOffer = await this.searchAndOfferMemory(
      orderId,
      order.deliveryLat,
      order.deliveryLng,
      restaurant,
      existingOffers.length,
      excluded,
      startRadius,
      maxRadius,
      nowMs,
      nowIso
    );
    if (freshOffer) return freshOffer;

    if (excluded.size > 0) {
      const retryOffer = await this.searchAndOfferMemory(
        orderId,
        order.deliveryLat,
        order.deliveryLng,
        restaurant,
        existingOffers.length,
        new Set(),
        startRadius,
        maxRadius,
        nowMs,
        nowIso
      );
      if (retryOffer) return retryOffer;
    }

    this.scheduleBackoff(orderId, 'No eligible nearby rider with free capacity', nowMs, nowIso);
    return null;
  }

  public async expireDueOffers(nowMs = Date.now()): Promise<number> {
    const nowIso = new Date(nowMs).toISOString();

    if (this.pool) {
      const expiredRows = await withTx(this.pool, async (client) => {
        const res = await client.query<{ id: string; order_id: string }>(
          `UPDATE rider_offers
              SET status = 'EXPIRED', updated_at = $1
            WHERE status = 'PENDING' AND expires_at <= $1
            RETURNING id, order_id`,
          [nowIso]
        );
        if (res.rowCount && res.rowCount > 0) {
          const orderIds = Array.from(new Set(res.rows.map((r) => r.order_id)));
          await client.query(
            `UPDATE dispatch_jobs
                SET status = 'PENDING', next_run_at = $2, updated_at = $2
              WHERE order_id = ANY($1::uuid[])
                AND status NOT IN ('ASSIGNED', 'CANCELLED')`,
            [orderIds, nowIso]
          );
          return orderIds;
        }
        return [];
      });

      this.metrics.offersExpired += expiredRows.length;
      for (const orderId of expiredRows) {
        const pushed = await this.redis.enqueueDispatch(orderId);
        if (!pushed) this.store.enqueueDispatch(orderId);
      }
      return expiredRows.length;
    }

    let expiredCount = 0;
    for (const offer of this.store.riderOffers.values()) {
      if (offer.status === OfferStatus.PENDING && offer.expiresAtMs <= nowMs) {
        offer.status = OfferStatus.EXPIRED;
        offer.updatedAt = nowIso;
        expiredCount++;
        this.metrics.offersExpired++;

        const order = this.store.orders.get(offer.orderId);
        if (order && order.status === OrderStatus.READY && !this.store.hasActiveAssignmentForOrder(order.id)) {
          const job = this.store.dispatchJobsByOrderId.get(order.id);
          if (job && job.status !== DispatchJobStatus.ASSIGNED && job.status !== DispatchJobStatus.CANCELLED) {
            job.status = DispatchJobStatus.PENDING;
            job.nextRunAtMs = nowMs;
            job.updatedAt = nowIso;
          }
          const pushed = await this.redis.enqueueDispatch(order.id);
          if (!pushed) this.store.enqueueDispatch(order.id);
        }
      }
    }
    return expiredCount;
  }

  public async processPendingJobs(nowMs = Date.now()): Promise<number> {
    let processed = 0;

    // 1. Drain Redis dispatch queue (bounded per tick so Upstash command usage stays low).
    for (let i = 0; i < 25; i++) {
      const orderId = await this.redis.dequeueDispatch();
      if (!orderId) break;
      await this.dispatchOrder(orderId, nowMs);
      processed++;
    }

    // 2. Drain local fallback queue.
    while (this.store.dispatchQueue.length > 0 && processed < 50) {
      const orderId = this.store.dispatchQueue.shift();
      if (!orderId) break;
      await this.dispatchOrder(orderId, nowMs);
      processed++;
    }

    // 3. Sweep due durable dispatch_jobs (cold-start & retry safety net).
    if (this.pool) {
      const { rows } = await this.pool.query<{ order_id: string }>(
        `SELECT order_id
           FROM dispatch_jobs
          WHERE status = 'PENDING' AND next_run_at <= $1
          ORDER BY next_run_at ASC
          LIMIT 25`,
        [new Date(nowMs).toISOString()]
      );
      for (const row of rows) {
        await this.dispatchOrder(row.order_id, nowMs);
        processed++;
      }
      return processed;
    }

    for (const job of this.store.dispatchJobsByOrderId.values()) {
      if (job.status === DispatchJobStatus.PENDING && job.nextRunAtMs <= nowMs) {
        await this.dispatchOrder(job.orderId, nowMs);
        processed++;
      }
    }

    return processed;
  }

  public async recoverOnStartup(nowMs = Date.now()): Promise<number> {
    if (this.pool) {
      const nowIso = new Date(nowMs).toISOString();
      const { rows } = await this.pool.query<{ id: string }>(
        `SELECT o.id
           FROM orders o
          WHERE o.status = 'READY'
            AND NOT EXISTS (
              SELECT 1 FROM rider_assignments a WHERE a.order_id = o.id AND a.status = 'ACTIVE'
            )`
      );
      for (const row of rows) {
        await this.pool.query(
          `INSERT INTO dispatch_jobs (id, order_id, status, attempt_count, next_run_at, created_at, updated_at)
           VALUES ($1,$2,'PENDING',0,$3,$3,$3)
           ON CONFLICT (order_id) DO NOTHING`,
          [crypto.randomUUID(), row.id, nowIso]
        );
        const pushed = await this.redis.enqueueDispatch(row.id);
        if (!pushed) this.store.enqueueDispatch(row.id);
      }
      return rows.length;
    }

    let recovered = 0;
    for (const order of this.store.orders.values()) {
      if (order.status === OrderStatus.READY && !this.store.hasActiveAssignmentForOrder(order.id)) {
        if (!this.store.dispatchJobsByOrderId.has(order.id)) {
          this.store.dispatchJobsByOrderId.set(order.id, {
            id: crypto.randomUUID(),
            orderId: order.id,
            status: DispatchJobStatus.PENDING,
            attemptCount: 0,
            nextRunAtMs: nowMs,
            lastError: null,
            createdAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
          });
        }
        this.store.enqueueDispatch(order.id);
        recovered++;
      }
    }
    return recovered;
  }

  private async searchAndOfferMemory(
    orderId: string,
    deliveryLat: number,
    deliveryLng: number,
    restaurant: RestaurantEntity,
    existingOfferCount: number,
    excluded: Set<string>,
    baseRadius: number,
    maxRadius: number,
    nowMs: number,
    nowIso: string
  ): Promise<RiderOfferEntity | null> {
    let radius = baseRadius;
    const evaluated = new Set<string>();

    while (true) {
      const nearby = await this.riderLocationService.findNearbyOnlineRiders(
        restaurant.latitude,
        restaurant.longitude,
        radius,
        nowMs
      );

      // Score eligible riders with a small route-batching boost when carrying a nearby dropoff.
      const eligible: Array<{ riderId: string; score: number }> = [];
      for (const candidate of nearby) {
        if (excluded.has(candidate.riderId) || evaluated.has(candidate.riderId)) continue;
        evaluated.add(candidate.riderId);

        const rider = this.store.riders.get(candidate.riderId);
        if (!rider || !rider.available) continue;
        if (!(await this.riderLocationService.isOnline(rider.id, nowMs))) continue;

        const active = this.store.countActiveAssignmentsForRider(rider.id);
        const pending = this.store.countActivePendingOffersForRider(rider.id, nowMs);
        if (active + pending >= rider.maxCapacity) continue;

        let batchBoost = 0;
        if (active > 0) {
          for (const a of this.store.riderAssignments.values()) {
            if (a.riderId === rider.id && a.status === AssignmentStatus.ACTIVE) {
              const activeOrder = this.store.orders.get(a.orderId);
              if (activeOrder) {
                const dropoffKm = haversineKm(
                  activeOrder.deliveryLat,
                  activeOrder.deliveryLng,
                  deliveryLat,
                  deliveryLng
                );
                if (dropoffKm <= 3) {
                  batchBoost = 0.75;
                  break;
                }
              }
            }
          }
        }
        eligible.push({ riderId: rider.id, score: candidate.distanceKm - batchBoost });
      }

      if (eligible.length > 0) {
        eligible.sort((a, b) => a.score - b.score);
        const chosen = eligible[0]!;
        const nextAttempt = existingOfferCount + 1;
        const expiresAtMs = nowMs + this.config.dispatch.offerTtlSeconds * 1000;
        const offer: RiderOfferEntity = {
          id: crypto.randomUUID(),
          orderId,
          riderId: chosen.riderId,
          attemptNumber: nextAttempt,
          status: OfferStatus.PENDING,
          expiresAtMs,
          expiresAt: new Date(expiresAtMs).toISOString(),
          respondedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.store.riderOffers.set(offer.id, offer);

        const job = this.getOrCreateJob(orderId, nowMs, nowIso);
        job.status = DispatchJobStatus.OFFERED;
        job.attemptCount = nextAttempt;
        job.nextRunAtMs = expiresAtMs;
        job.lastError = null;
        job.updatedAt = nowIso;

        this.metrics.offersDispatched++;
        return offer;
      }

      if (radius >= maxRadius) break;
      radius = Math.min(maxRadius, radius * 2);
    }

    return null;
  }

  private async schedulePgBackoff(
    client: { query: PgPool['query'] },
    orderId: string,
    reason: string,
    nowMs: number,
    nowIso: string
  ): Promise<void> {
    const existing = await client.query<{ attempt_count: number }>(
      'SELECT attempt_count FROM dispatch_jobs WHERE order_id = $1',
      [orderId]
    );
    const attempts = (existing.rows[0]?.attempt_count ?? 0) + 1;
    const delaySec = Math.min(
      this.config.dispatch.retryMaxSeconds,
      this.config.dispatch.retryBaseSeconds * 2 ** Math.min(attempts - 1, 5)
    );
    const nextRunIso = new Date(nowMs + delaySec * 1000).toISOString();

    await client.query(
      `INSERT INTO dispatch_jobs (id, order_id, status, attempt_count, next_run_at, last_error, created_at, updated_at)
       VALUES ($1,$2,'PENDING',$3,$4,$5,$6,$6)
       ON CONFLICT (order_id) DO UPDATE
         SET status = 'PENDING', attempt_count = EXCLUDED.attempt_count,
             next_run_at = EXCLUDED.next_run_at, last_error = EXCLUDED.last_error, updated_at = EXCLUDED.updated_at`,
      [crypto.randomUUID(), orderId, attempts, nextRunIso, reason, nowIso]
    );
  }

  private scheduleBackoff(orderId: string, reason: string, nowMs: number, nowIso: string): void {
    const job = this.getOrCreateJob(orderId, nowMs, nowIso);
    const attempts = job.attemptCount + 1;
    const delaySec = Math.min(
      this.config.dispatch.retryMaxSeconds,
      this.config.dispatch.retryBaseSeconds * 2 ** Math.min(attempts - 1, 5)
    );
    job.attemptCount = attempts;
    job.status = DispatchJobStatus.PENDING;
    job.nextRunAtMs = nowMs + delaySec * 1000;
    job.lastError = reason;
    job.updatedAt = nowIso;
  }

  private markJobTerminal(orderId: string, status: DispatchJobStatus, nowIso: string): void {
    const job = this.store.dispatchJobsByOrderId.get(orderId);
    if (job) {
      job.status = status;
      job.updatedAt = nowIso;
    }
  }

  private getOrCreateJob(orderId: string, nowMs: number, nowIso: string): DispatchJobEntity {
    let job = this.store.dispatchJobsByOrderId.get(orderId);
    if (!job) {
      job = {
        id: crypto.randomUUID(),
        orderId,
        status: DispatchJobStatus.PENDING,
        attemptCount: 0,
        nextRunAtMs: nowMs,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.store.dispatchJobsByOrderId.set(orderId, job);
    }
    return job;
  }
}

function computeSurgeStartRadius(
  baseRadius: number,
  maxRadius: number,
  pendingReady: number,
  onlineRiders: number
): number {
  const ratio = pendingReady / Math.max(onlineRiders, 1);
  if (ratio >= 1.5) {
    return Math.min(maxRadius, baseRadius * 2);
  }
  return baseRadius;
}
