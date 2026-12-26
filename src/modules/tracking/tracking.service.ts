import type { Response } from 'express';
import type { AppConfig } from '../../shared/config.js';
import type { PgPool } from '../../shared/db.js';
import { ApiError } from '../../shared/errors.js';
import { EtaCalculator } from '../../shared/geo.js';
import type { MetricsRegistry } from '../../shared/metrics.js';
import type { InMemoryStore } from '../../shared/store.js';
import { OrderStatus, UserRole, type AuthenticatedUser, type OrderEntity, type TrackingEventPayload } from '../../shared/types.js';

interface SseClient {
  orderId: string;
  res: Response;
  closed: boolean;
}

export class TrackingService {
  private readonly clientsByOrderId = new Map<string, Set<SseClient>>();
  private totalClients = 0;
  private readonly etaCalculator: EtaCalculator;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: InMemoryStore,
    private readonly config: AppConfig,
    private readonly metrics: MetricsRegistry,
    private readonly pool: PgPool | null
  ) {
    this.etaCalculator = new EtaCalculator(
      config.eta.averageSpeedKmph,
      config.eta.prepBufferMinutes
    );
  }

  public startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const clients of this.clientsByOrderId.values()) {
        for (const client of clients) {
          if (client.closed) continue;
          try {
            client.res.write(': heartbeat\n\n');
          } catch {
            this.removeClient(client);
          }
        }
      }
    }, this.config.tracking.heartbeatMs);
    this.heartbeatTimer.unref();
  }

  public stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const clients of this.clientsByOrderId.values()) {
      for (const client of clients) {
        client.closed = true;
        try {
          client.res.end();
        } catch {
          // ignore close errors during shutdown
        }
      }
    }
    this.clientsByOrderId.clear();
    this.totalClients = 0;
  }

  public getActiveEmitterCount(): number {
    return this.totalClients;
  }

  public async subscribe(orderId: string, actor: AuthenticatedUser, res: Response): Promise<void> {
    const order = await this.loadOrder(orderId);
    if (!order) {
      throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');
    }
    if (actor.role !== UserRole.ADMIN && order.customerId !== actor.actorId) {
      throw new ApiError('FORBIDDEN', 'Only the order customer or an admin can track this order');
    }
    if (this.totalClients >= this.config.tracking.maxEmitters) {
      this.metrics.sseRejectedLimit++;
      throw new ApiError('SERVICE_UNAVAILABLE', 'Live tracking stream capacity reached');
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const client: SseClient = { orderId, res, closed: false };
    let bucket = this.clientsByOrderId.get(orderId);
    if (!bucket) {
      bucket = new Set();
      this.clientsByOrderId.set(orderId, bucket);
    }
    bucket.add(client);
    this.totalClients++;

    const cleanup = () => this.removeClient(client);
    res.on('close', cleanup);
    res.on('error', cleanup);

    const initialPayload = await this.buildPayload(order, 'SNAPSHOT');
    this.writeEvent(client, initialPayload);
  }

  public async publishOrderStatusUpdate(orderId: string, eventType: string): Promise<void> {
    const clients = this.clientsByOrderId.get(orderId);
    if (!clients || clients.size === 0) return;
    const order = await this.loadOrder(orderId);
    if (!order) return;
    const payload = await this.buildPayload(order, eventType);
    this.broadcast(orderId, payload);
  }

  public async publishRiderLocationForActiveOrders(riderId: string): Promise<void> {
    if (this.totalClients === 0) return;
    if (this.pool) {
      const { rows } = await this.pool.query<Record<string, unknown>>(
        `SELECT * FROM orders
          WHERE assigned_rider_id = $1
            AND status NOT IN ('DELIVERED', 'CANCELLED')`,
        [riderId]
      );
      for (const row of rows) {
        const order = mapOrderRow(row);
        if (!this.clientsByOrderId.has(order.id)) continue;
        const payload = await this.buildPayload(order, 'RIDER_LOCATION');
        this.broadcast(order.id, payload);
      }
      return;
    }

    for (const order of this.store.orders.values()) {
      if (
        order.assignedRiderId === riderId &&
        order.status !== OrderStatus.DELIVERED &&
        order.status !== OrderStatus.CANCELLED &&
        this.clientsByOrderId.has(order.id)
      ) {
        const payload = await this.buildPayload(order, 'RIDER_LOCATION');
        this.broadcast(order.id, payload);
      }
    }
  }

  public async buildPayload(order: OrderEntity, eventType: string): Promise<TrackingEventPayload> {
    const nowIso = new Date().toISOString();
    const riderId = order.assignedRiderId;
    let loc = riderId ? this.store.riderLocations.get(riderId) : undefined;

    if (riderId && !loc && this.pool) {
      const { rows } = await this.pool.query<{
        last_known_lat: number | null;
        last_known_lng: number | null;
        last_seen_at: Date | null;
      }>('SELECT last_known_lat, last_known_lng, last_seen_at FROM riders WHERE id = $1', [riderId]);
      const r = rows[0];
      if (r && r.last_known_lat !== null && r.last_known_lng !== null && r.last_seen_at) {
        loc = {
          riderId,
          lat: r.last_known_lat,
          lng: r.last_known_lng,
          recordedAt: new Date(r.last_seen_at).toISOString(),
          recordedAtMs: new Date(r.last_seen_at).getTime(),
        };
      }
    }

    let restaurantLat: number | null = null;
    let restaurantLng: number | null = null;
    const localRest = this.store.restaurants.get(order.restaurantId);
    if (localRest) {
      restaurantLat = localRest.latitude;
      restaurantLng = localRest.longitude;
    } else if (this.pool) {
      const { rows } = await this.pool.query<{ latitude: number; longitude: number }>(
        'SELECT latitude, longitude FROM restaurants WHERE id = $1',
        [order.restaurantId]
      );
      if (rows[0]) {
        restaurantLat = rows[0].latitude;
        restaurantLng = rows[0].longitude;
      }
    }

    if (!riderId || !loc) {
      return {
        event_type: eventType,
        order_id: order.id,
        status: order.status,
        rider_id: riderId,
        rider_lat: null,
        rider_lng: null,
        rider_to_restaurant_km: null,
        restaurant_to_customer_km: null,
        distance_km: null,
        eta_minutes: null,
        eta_note: riderId ? 'Rider location unavailable' : 'No rider assigned yet',
        timestamp: nowIso,
      };
    }

    const isPrePickup =
      order.status === OrderStatus.PLACED ||
      order.status === OrderStatus.ACCEPTED ||
      order.status === OrderStatus.READY;

    if (isPrePickup && restaurantLat !== null && restaurantLng !== null) {
      const includePrepBuffer = order.status !== OrderStatus.READY;
      const estimate = this.etaCalculator.estimateTwoLegMinutes(
        loc.lat,
        loc.lng,
        restaurantLat,
        restaurantLng,
        order.deliveryLat,
        order.deliveryLng,
        includePrepBuffer
      );
      return {
        event_type: eventType,
        order_id: order.id,
        status: order.status,
        rider_id: riderId,
        rider_lat: loc.lat,
        rider_lng: loc.lng,
        rider_to_restaurant_km: estimate.riderToRestaurantKm,
        restaurant_to_customer_km: estimate.restaurantToCustomerKm,
        distance_km: estimate.totalDistanceKm,
        eta_minutes: estimate.etaMinutes,
        eta_note: estimate.note,
        timestamp: nowIso,
      };
    }

    const estimate = this.etaCalculator.estimateMinutes(
      loc.lat,
      loc.lng,
      order.deliveryLat,
      order.deliveryLng,
      false
    );
    return {
      event_type: eventType,
      order_id: order.id,
      status: order.status,
      rider_id: riderId,
      rider_lat: loc.lat,
      rider_lng: loc.lng,
      rider_to_restaurant_km: null,
      restaurant_to_customer_km: null,
      distance_km: estimate.distanceKm,
      eta_minutes: order.status === OrderStatus.DELIVERED ? 0 : estimate.etaMinutes,
      eta_note: order.status === OrderStatus.DELIVERED ? 'Order delivered' : estimate.note,
      timestamp: nowIso,
    };
  }

  private async loadOrder(orderId: string): Promise<OrderEntity | null> {
    if (this.pool) {
      const { rows } = await this.pool.query<Record<string, unknown>>(
        'SELECT * FROM orders WHERE id = $1',
        [orderId]
      );
      return rows[0] ? mapOrderRow(rows[0]) : null;
    }
    return this.store.orders.get(orderId) ?? null;
  }

  private broadcast(orderId: string, payload: TrackingEventPayload): void {
    const clients = this.clientsByOrderId.get(orderId);
    if (!clients || clients.size === 0) return;
    for (const client of clients) {
      this.writeEvent(client, payload);
    }
  }

  private writeEvent(client: SseClient, payload: TrackingEventPayload): void {
    if (client.closed) return;
    try {
      client.res.write(`event: ${payload.event_type}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      this.removeClient(client);
    }
  }

  private removeClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    const bucket = this.clientsByOrderId.get(client.orderId);
    if (bucket && bucket.delete(client)) {
      this.totalClients = Math.max(0, this.totalClients - 1);
      if (bucket.size === 0) {
        this.clientsByOrderId.delete(client.orderId);
      }
    }
  }
}

export function mapOrderRow(row: Record<string, unknown>): OrderEntity {
  const iso = (v: unknown): string | null =>
    v ? (v instanceof Date ? v.toISOString() : String(v)) : null;
  return {
    id: String(row.id),
    customerId: String(row.customer_id),
    restaurantId: String(row.restaurant_id),
    assignedRiderId: row.assigned_rider_id ? String(row.assigned_rider_id) : null,
    status: String(row.status) as OrderEntity['status'],
    paymentStatus: String(row.payment_status) as OrderEntity['paymentStatus'],
    totalAmount: Number(row.total_amount),
    currency: String(row.currency),
    deliveryLat: Number(row.delivery_lat),
    deliveryLng: Number(row.delivery_lng),
    deliveryAddress: row.delivery_address ? String(row.delivery_address) : null,
    notes: row.notes ? String(row.notes) : null,
    placedAt: iso(row.placed_at)!,
    acceptedAt: iso(row.accepted_at),
    readyAt: iso(row.ready_at),
    pickedUpAt: iso(row.picked_up_at),
    deliveredAt: iso(row.delivered_at),
    cancelledAt: iso(row.cancelled_at),
    estimatedReadyAt: iso(row.estimated_ready_at)!,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}
