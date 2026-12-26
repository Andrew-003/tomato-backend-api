import crypto from 'node:crypto';
import { withTx, type PgPool } from '../../shared/db.js';
import { ApiError } from '../../shared/errors.js';
import { round2 } from '../../shared/geo.js';
import type { MetricsRegistry } from '../../shared/metrics.js';
import type { RedisClientWrapper } from '../../shared/redis.js';
import { sha256Hex } from '../../shared/security.js';
import type { InMemoryStore } from '../../shared/store.js';
import {
  AssignmentStatus,
  DispatchJobStatus,
  OfferStatus,
  OrderStatus,
  PaymentStatus,
  UserRole,
  type AuthenticatedUser,
  type OrderEntity,
  type OrderItemEntity,
  type OrderResponse,
} from '../../shared/types.js';
import { mapOrderRow, type TrackingService } from '../tracking/tracking.service.js';
import { validateOrderTransition } from './order-state-machine.js';

export interface CreateOrderInput {
  restaurant_id: string;
  items: Array<{
    item_name: string;
    quantity: number;
    unit_price: number;
  }>;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address?: string;
  notes?: string;
  currency?: string;
}

export interface UpdateOrderStatusInput {
  status: OrderStatus;
  reason?: string;
}

export function toOrderResponse(order: OrderEntity, items: OrderItemEntity[]): OrderResponse {
  return {
    id: order.id,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    assigned_rider_id: order.assignedRiderId,
    status: order.status,
    payment_status: order.paymentStatus,
    total: order.totalAmount,
    total_amount: order.totalAmount,
    currency: order.currency,
    delivery_lat: order.deliveryLat,
    delivery_lng: order.deliveryLng,
    delivery_address: order.deliveryAddress,
    notes: order.notes,
    items: items.map((item) => ({
      id: item.id,
      item_name: item.itemName,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      line_total: item.lineTotal,
    })),
    placed_at: order.placedAt,
    accepted_at: order.acceptedAt,
    ready_at: order.readyAt,
    picked_up_at: order.pickedUpAt,
    delivered_at: order.deliveredAt,
    cancelled_at: order.cancelledAt,
    estimated_ready_at: order.estimatedReadyAt,
    updated_at: order.updatedAt,
  };
}

export class OrderService {
  constructor(
    private readonly store: InMemoryStore,
    private readonly trackingService: TrackingService,
    private readonly metrics: MetricsRegistry,
    private readonly redis: RedisClientWrapper,
    private readonly pool: PgPool | null
  ) {}

  public async createOrder(
    input: CreateOrderInput,
    idempotencyKeyRaw: string | undefined,
    actor: AuthenticatedUser
  ): Promise<{ response: OrderResponse; replayed: boolean }> {
    if (actor.role !== UserRole.CUSTOMER && actor.role !== UserRole.ADMIN) {
      throw new ApiError('FORBIDDEN', 'Only customers can place orders');
    }
    const idempotencyKey = idempotencyKeyRaw?.trim();
    if (!idempotencyKey) {
      throw new ApiError('IDEMPOTENCY_KEY_MISSING');
    }

    const requestHash = sha256Hex(JSON.stringify(input));

    if (this.pool) {
      const existing = await this.findPgIdempotency(actor.actorId, idempotencyKey, requestHash);
      if (existing) return existing;

      try {
        const created = await withTx(this.pool, async (client) => {
          const restRes = await client.query<{ id: string; avg_prep_mins: number }>(
            'SELECT id, avg_prep_mins FROM restaurants WHERE id = $1',
            [input.restaurant_id]
          );
          const restaurant = restRes.rows[0];
          if (!restaurant) throw new ApiError('RESOURCE_NOT_FOUND', 'Restaurant not found');

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const orderId = crypto.randomUUID();
          const currency = input.currency?.trim().toUpperCase() || 'INR';

          let total = 0;
          const items: OrderItemEntity[] = input.items.map((itemReq) => {
            const unitPrice = round2(itemReq.unit_price);
            const lineTotal = round2(unitPrice * itemReq.quantity);
            total = round2(total + lineTotal);
            return {
              id: crypto.randomUUID(),
              orderId,
              itemName: itemReq.item_name.trim(),
              quantity: itemReq.quantity,
              unitPrice,
              lineTotal,
            };
          });

          const estReadyIso = new Date(nowMs + restaurant.avg_prep_mins * 60_000).toISOString();
          const order: OrderEntity = {
            id: orderId,
            customerId: actor.actorId,
            restaurantId: restaurant.id,
            assignedRiderId: null,
            status: OrderStatus.PLACED,
            paymentStatus: PaymentStatus.PENDING,
            totalAmount: total,
            currency,
            deliveryLat: input.delivery_lat,
            deliveryLng: input.delivery_lng,
            deliveryAddress: input.delivery_address ?? null,
            notes: input.notes ?? null,
            placedAt: nowIso,
            acceptedAt: null,
            readyAt: null,
            pickedUpAt: null,
            deliveredAt: null,
            cancelledAt: null,
            estimatedReadyAt: estReadyIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          await client.query(
            `INSERT INTO orders (
               id, customer_id, restaurant_id, status, payment_status, total_amount, currency,
               delivery_lat, delivery_lng, delivery_address, notes, placed_at, estimated_ready_at, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)`,
            [
              order.id,
              order.customerId,
              order.restaurantId,
              order.status,
              order.paymentStatus,
              order.totalAmount,
              order.currency,
              order.deliveryLat,
              order.deliveryLng,
              order.deliveryAddress,
              order.notes,
              order.placedAt,
              order.estimatedReadyAt,
              order.createdAt,
            ]
          );

          for (const item of items) {
            await client.query(
              `INSERT INTO order_items (id, order_id, item_name, quantity, unit_price, line_total)
               VALUES ($1,$2,$3,$4,$5,$6)`,
              [item.id, item.orderId, item.itemName, item.quantity, item.unitPrice, item.lineTotal]
            );
          }

          await client.query(
            `INSERT INTO payments (id, order_id, amount, currency, status, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$6)`,
            [crypto.randomUUID(), orderId, total, currency, PaymentStatus.PENDING, nowIso]
          );

          await client.query(
            `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by_user_id, changed_by_role, reason, created_at)
             VALUES ($1,$2,NULL,$3,$4,$5,'Order placed',$6)`,
            [crypto.randomUUID(), orderId, OrderStatus.PLACED, actor.userId, actor.role, nowIso]
          );

          const response = toOrderResponse(order, items);
          await client.query(
            `INSERT INTO idempotency_records (customer_id, idempotency_key, request_hash, order_id, response_status, response_body, created_at)
             VALUES ($1,$2,$3,$4,201,$5::jsonb,$6)`,
            [actor.actorId, idempotencyKey, requestHash, orderId, JSON.stringify(response), nowIso]
          );

          return response;
        });

        this.metrics.ordersCreated++;
        return { response: created, replayed: false };
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          const raceWinner = await this.findPgIdempotency(actor.actorId, idempotencyKey, requestHash);
          if (raceWinner) return raceWinner;
        }
        throw err;
      }
    }

    const storeKey = this.store.idempotencyKey(actor.actorId, idempotencyKey);
    const existing = this.store.idempotencyRecords.get(storeKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ApiError('IDEMPOTENCY_KEY_REUSED');
      }
      return {
        response: JSON.parse(existing.responseBody) as OrderResponse,
        replayed: true,
      };
    }

    const restaurant = this.store.restaurants.get(input.restaurant_id);
    if (!restaurant) {
      throw new ApiError('RESOURCE_NOT_FOUND', 'Restaurant not found');
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const orderId = crypto.randomUUID();
    const currency = input.currency?.trim().toUpperCase() || 'INR';

    let total = 0;
    const items: OrderItemEntity[] = input.items.map((itemReq) => {
      const unitPrice = round2(itemReq.unit_price);
      const lineTotal = round2(unitPrice * itemReq.quantity);
      total = round2(total + lineTotal);
      return {
        id: crypto.randomUUID(),
        orderId,
        itemName: itemReq.item_name.trim(),
        quantity: itemReq.quantity,
        unitPrice,
        lineTotal,
      };
    });

    const order: OrderEntity = {
      id: orderId,
      customerId: actor.actorId,
      restaurantId: restaurant.id,
      assignedRiderId: null,
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.PENDING,
      totalAmount: total,
      currency,
      deliveryLat: input.delivery_lat,
      deliveryLng: input.delivery_lng,
      deliveryAddress: input.delivery_address ?? null,
      notes: input.notes ?? null,
      placedAt: nowIso,
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
      estimatedReadyAt: new Date(nowMs + restaurant.avgPrepMins * 60_000).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.store.orders.set(orderId, order);
    this.store.orderItems.set(orderId, items);
    this.store.paymentsByOrderId.set(orderId, {
      id: crypto.randomUUID(),
      orderId,
      amount: total,
      currency,
      status: PaymentStatus.PENDING,
      externalEventId: null,
      paidAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    this.store.orderHistory.set(orderId, [
      {
        id: crypto.randomUUID(),
        orderId,
        fromStatus: null,
        toStatus: OrderStatus.PLACED,
        changedByUserId: actor.userId,
        changedByRole: actor.role,
        reason: 'Order placed',
        createdAt: nowIso,
      },
    ]);

    const response = toOrderResponse(order, items);
    this.store.idempotencyRecords.set(storeKey, {
      customerId: actor.actorId,
      idempotencyKey,
      requestHash,
      orderId,
      responseStatus: 201,
      responseBody: JSON.stringify(response),
      createdAt: nowIso,
    });

    this.metrics.ordersCreated++;
    return { response, replayed: false };
  }

  public async transitionStatus(
    orderId: string,
    input: UpdateOrderStatusInput,
    actor: AuthenticatedUser
  ): Promise<OrderResponse> {
    if (this.pool) {
      let shouldEnqueue = false;
      const response = await withTx(this.pool, async (client) => {
        const orderRes = await client.query<Record<string, unknown>>(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
          [orderId]
        );
        if (!orderRes.rows[0]) {
          throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');
        }
        const order = mapOrderRow(orderRes.rows[0]);
        this.verifyOwnership(order, actor, 'You cannot modify an order that does not belong to you');

        const previous = order.status;
        const target = input.status;
        validateOrderTransition(previous, target, actor.role, order.paymentStatus);

        const nowIso = new Date().toISOString();
        order.status = target;
        order.updatedAt = nowIso;

        if (target === OrderStatus.ACCEPTED) order.acceptedAt = nowIso;
        if (target === OrderStatus.READY) {
          order.readyAt = nowIso;
          shouldEnqueue = true;
          await client.query(
            `INSERT INTO dispatch_jobs (id, order_id, status, attempt_count, next_run_at, created_at, updated_at)
             VALUES ($1,$2,$3,0,$4,$4,$4)
             ON CONFLICT (order_id) DO NOTHING`,
            [crypto.randomUUID(), orderId, DispatchJobStatus.PENDING, nowIso]
          );
        }
        if (target === OrderStatus.PICKED_UP) order.pickedUpAt = nowIso;
        if (target === OrderStatus.DELIVERED) {
          order.deliveredAt = nowIso;
          await client.query(
            `UPDATE rider_assignments SET status = 'COMPLETED', completed_at = $2
              WHERE order_id = $1 AND status = 'ACTIVE'`,
            [orderId, nowIso]
          );
        }
        if (target === OrderStatus.CANCELLED) {
          order.cancelledAt = nowIso;
          await client.query(
            `UPDATE rider_offers SET status = 'CANCELLED', updated_at = $2
              WHERE order_id = $1 AND status = 'PENDING'`,
            [orderId, nowIso]
          );
          await client.query(
            `UPDATE rider_assignments SET status = 'CANCELLED', cancelled_at = $2
              WHERE order_id = $1 AND status = 'ACTIVE'`,
            [orderId, nowIso]
          );
          await client.query(
            `UPDATE dispatch_jobs SET status = 'CANCELLED', updated_at = $2 WHERE order_id = $1`,
            [orderId, nowIso]
          );
        }

        await client.query(
          `UPDATE orders
              SET status = $2,
                  accepted_at = $3,
                  ready_at = $4,
                  picked_up_at = $5,
                  delivered_at = $6,
                  cancelled_at = $7,
                  updated_at = $8
            WHERE id = $1`,
          [
            orderId,
            order.status,
            order.acceptedAt,
            order.readyAt,
            order.pickedUpAt,
            order.deliveredAt,
            order.cancelledAt,
            order.updatedAt,
          ]
        );

        await client.query(
          `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by_user_id, changed_by_role, reason, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [crypto.randomUUID(), orderId, previous, target, actor.userId, actor.role, input.reason ?? null, nowIso]
        );

        const items = await this.loadPgOrderItems(client, orderId);
        return toOrderResponse(order, items);
      });

      if (shouldEnqueue) {
        const pushed = await this.redis.enqueueDispatch(orderId);
        if (!pushed) this.store.enqueueDispatch(orderId);
      }
      await this.trackingService.publishOrderStatusUpdate(orderId, `ORDER_${input.status}`);
      return response;
    }

    const order = this.store.orders.get(orderId);
    if (!order) {
      throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');
    }

    this.verifyOwnership(order, actor, 'You cannot modify an order that does not belong to you');

    const previous = order.status;
    const target = input.status;
    validateOrderTransition(previous, target, actor.role, order.paymentStatus);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    order.status = target;
    order.updatedAt = nowIso;

    if (target === OrderStatus.ACCEPTED) {
      order.acceptedAt = nowIso;
    } else if (target === OrderStatus.READY) {
      order.readyAt = nowIso;
      if (!this.store.dispatchJobsByOrderId.has(orderId)) {
        this.store.dispatchJobsByOrderId.set(orderId, {
          id: crypto.randomUUID(),
          orderId,
          status: DispatchJobStatus.PENDING,
          attemptCount: 0,
          nextRunAtMs: nowMs,
          lastError: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
      const pushed = await this.redis.enqueueDispatch(orderId);
      if (!pushed) this.store.enqueueDispatch(orderId);
    } else if (target === OrderStatus.PICKED_UP) {
      order.pickedUpAt = nowIso;
    } else if (target === OrderStatus.DELIVERED) {
      order.deliveredAt = nowIso;
      const active = this.store.findActiveAssignmentForOrder(orderId);
      if (active) {
        active.status = AssignmentStatus.COMPLETED;
        active.completedAt = nowIso;
      }
    } else if (target === OrderStatus.CANCELLED) {
      order.cancelledAt = nowIso;
      for (const offer of this.store.riderOffers.values()) {
        if (offer.orderId === orderId && offer.status === OfferStatus.PENDING) {
          offer.status = OfferStatus.CANCELLED;
          offer.updatedAt = nowIso;
        }
      }
      const active = this.store.findActiveAssignmentForOrder(orderId);
      if (active) {
        active.status = AssignmentStatus.CANCELLED;
        active.cancelledAt = nowIso;
      }
      const job = this.store.dispatchJobsByOrderId.get(orderId);
      if (job) {
        job.status = DispatchJobStatus.CANCELLED;
        job.updatedAt = nowIso;
      }
    }

    const history = this.store.orderHistory.get(orderId) ?? [];
    history.push({
      id: crypto.randomUUID(),
      orderId,
      fromStatus: previous,
      toStatus: target,
      changedByUserId: actor.userId,
      changedByRole: actor.role,
      reason: input.reason ?? null,
      createdAt: nowIso,
    });
    this.store.orderHistory.set(orderId, history);

    await this.trackingService.publishOrderStatusUpdate(orderId, `ORDER_${target}`);
    return toOrderResponse(order, this.store.orderItems.get(orderId) ?? []);
  }

  public async getOrder(orderId: string, actor: AuthenticatedUser): Promise<OrderResponse> {
    if (this.pool) {
      const { rows } = await this.pool.query<Record<string, unknown>>(
        'SELECT * FROM orders WHERE id = $1',
        [orderId]
      );
      if (!rows[0]) throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');
      const order = mapOrderRow(rows[0]);
      this.verifyOwnership(order, actor, 'You do not have access to this order');
      const items = await this.loadPgOrderItems(this.pool, orderId);
      return toOrderResponse(order, items);
    }

    const order = this.store.orders.get(orderId);
    if (!order) throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');
    this.verifyOwnership(order, actor, 'You do not have access to this order');
    return toOrderResponse(order, this.store.orderItems.get(orderId) ?? []);
  }

  public async listMyOrders(actor: AuthenticatedUser): Promise<OrderResponse[]> {
    if (this.pool) {
      let query = 'SELECT * FROM orders ORDER BY created_at DESC LIMIT 200';
      let params: unknown[] = [];
      if (actor.role === UserRole.CUSTOMER) {
        query = 'SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 200';
        params = [actor.actorId];
      } else if (actor.role === UserRole.RESTAURANT) {
        query = 'SELECT * FROM orders WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT 200';
        params = [actor.actorId];
      } else if (actor.role === UserRole.RIDER) {
        query = `SELECT * FROM orders
                  WHERE assigned_rider_id = $1 AND status IN ('READY','PICKED_UP','DELIVERED')
                  ORDER BY created_at DESC LIMIT 200`;
        params = [actor.actorId];
      }
      const { rows } = await this.pool.query<Record<string, unknown>>(query, params);
      if (rows.length === 0) return [];
      const orderIds = rows.map((r) => String(r.id));
      const itemsRes = await this.pool.query<Record<string, unknown>>(
        'SELECT * FROM order_items WHERE order_id = ANY($1::uuid[])',
        [orderIds]
      );
      const itemsByOrder = new Map<string, OrderItemEntity[]>();
      for (const itemRow of itemsRes.rows) {
        const oid = String(itemRow.order_id);
        const list = itemsByOrder.get(oid) ?? [];
        list.push({
          id: String(itemRow.id),
          orderId: oid,
          itemName: String(itemRow.item_name),
          quantity: Number(itemRow.quantity),
          unitPrice: Number(itemRow.unit_price),
          lineTotal: Number(itemRow.line_total),
        });
        itemsByOrder.set(oid, list);
      }
      return rows.map((r) => {
        const order = mapOrderRow(r);
        return toOrderResponse(order, itemsByOrder.get(order.id) ?? []);
      });
    }

    const results: OrderEntity[] = [];
    for (const order of this.store.orders.values()) {
      if (actor.role === UserRole.ADMIN) {
        results.push(order);
      } else if (actor.role === UserRole.CUSTOMER && order.customerId === actor.actorId) {
        results.push(order);
      } else if (actor.role === UserRole.RESTAURANT && order.restaurantId === actor.actorId) {
        results.push(order);
      } else if (
        actor.role === UserRole.RIDER &&
        order.assignedRiderId === actor.actorId &&
        (order.status === OrderStatus.READY ||
          order.status === OrderStatus.PICKED_UP ||
          order.status === OrderStatus.DELIVERED)
      ) {
        results.push(order);
      }
    }
    results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return results.slice(0, 200).map((o) => toOrderResponse(o, this.store.orderItems.get(o.id) ?? []));
  }

  private async findPgIdempotency(
    customerId: string,
    key: string,
    requestHash: string
  ): Promise<{ response: OrderResponse; replayed: boolean } | null> {
    const { rows } = await this.pool!.query<{
      request_hash: string;
      response_body: OrderResponse;
    }>(
      'SELECT request_hash, response_body FROM idempotency_records WHERE customer_id = $1 AND idempotency_key = $2',
      [customerId, key]
    );
    const rec = rows[0];
    if (!rec) return null;
    if (rec.request_hash !== requestHash) {
      throw new ApiError('IDEMPOTENCY_KEY_REUSED');
    }
    return { response: rec.response_body, replayed: true };
  }

  private async loadPgOrderItems(
    queryable: { query: PgPool['query'] },
    orderId: string
  ): Promise<OrderItemEntity[]> {
    const { rows } = await queryable.query<Record<string, unknown>>(
      'SELECT * FROM order_items WHERE order_id = $1',
      [orderId]
    );
    return rows.map((r) => ({
      id: String(r.id),
      orderId: String(r.order_id),
      itemName: String(r.item_name),
      quantity: Number(r.quantity),
      unitPrice: Number(r.unit_price),
      lineTotal: Number(r.line_total),
    }));
  }

  private verifyOwnership(order: OrderEntity, actor: AuthenticatedUser, message: string): void {
    if (actor.role === UserRole.ADMIN) return;
    const allowed =
      (actor.role === UserRole.CUSTOMER && order.customerId === actor.actorId) ||
      (actor.role === UserRole.RESTAURANT && order.restaurantId === actor.actorId) ||
      (actor.role === UserRole.RIDER && order.assignedRiderId === actor.actorId);
    if (!allowed) {
      throw new ApiError('FORBIDDEN', message);
    }
  }
}
