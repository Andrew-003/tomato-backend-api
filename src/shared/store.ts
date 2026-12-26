import type {
  CustomerEntity,
  DelayRecordEntity,
  DispatchJobEntity,
  EvalSeedBatchEntity,
  IdempotencyRecordEntity,
  OrderEntity,
  OrderItemEntity,
  OrderStatusHistoryEntity,
  PaymentEntity,
  ProcessedWebhookEntity,
  RestaurantEntity,
  RiderAssignmentEntity,
  RiderEntity,
  RiderLocationEntry,
  RiderOfferEntity,
  UserEntity,
} from './types.js';

/**
 * Lightweight in-memory store replacing PostgreSQL + Redis for zero-dependency startup.
 * Keeps single-threaded atomic semantics across order/offer/assignment transitions.
 */
export class InMemoryStore {
  public readonly users = new Map<string, UserEntity>();
  public readonly usersByEmail = new Map<string, string>();
  public readonly customers = new Map<string, CustomerEntity>();
  public readonly restaurants = new Map<string, RestaurantEntity>();
  public readonly riders = new Map<string, RiderEntity>();
  public readonly riderLocations = new Map<string, RiderLocationEntry>();
  public readonly orders = new Map<string, OrderEntity>();
  public readonly orderItems = new Map<string, OrderItemEntity[]>();
  public readonly orderHistory = new Map<string, OrderStatusHistoryEntity[]>();
  public readonly idempotencyRecords = new Map<string, IdempotencyRecordEntity>();
  public readonly paymentsByOrderId = new Map<string, PaymentEntity>();
  public readonly processedWebhooks = new Map<string, ProcessedWebhookEntity>();
  public readonly dispatchJobsByOrderId = new Map<string, DispatchJobEntity>();
  public readonly dispatchQueue: string[] = [];
  public readonly riderOffers = new Map<string, RiderOfferEntity>();
  public readonly riderAssignments = new Map<string, RiderAssignmentEntity>();
  public readonly delayRecords: DelayRecordEntity[] = [];
  public readonly evalSeedBatches = new Map<string, EvalSeedBatchEntity>();

  public idempotencyKey(customerId: string, key: string): string {
    return `${customerId}:${key}`;
  }

  public enqueueDispatch(orderId: string): void {
    if (!this.dispatchQueue.includes(orderId)) {
      this.dispatchQueue.push(orderId);
    }
  }

  public countActiveAssignmentsForRider(riderId: string): number {
    let count = 0;
    for (const a of this.riderAssignments.values()) {
      if (a.riderId === riderId && a.status === 'ACTIVE') count++;
    }
    return count;
  }

  public hasActiveAssignmentForOrder(orderId: string): boolean {
    for (const a of this.riderAssignments.values()) {
      if (a.orderId === orderId && a.status === 'ACTIVE') return true;
    }
    return false;
  }

  public findActiveAssignmentForOrder(orderId: string): RiderAssignmentEntity | undefined {
    for (const a of this.riderAssignments.values()) {
      if (a.orderId === orderId && a.status === 'ACTIVE') return a;
    }
    return undefined;
  }

  public countActivePendingOffersForRider(riderId: string, nowMs: number): number {
    let count = 0;
    for (const o of this.riderOffers.values()) {
      if (o.riderId === riderId && o.status === 'PENDING' && o.expiresAtMs > nowMs) count++;
    }
    return count;
  }

  public countActivePendingOffersForOrder(orderId: string, nowMs: number): number {
    let count = 0;
    for (const o of this.riderOffers.values()) {
      if (o.orderId === orderId && o.status === 'PENDING' && o.expiresAtMs > nowMs) count++;
    }
    return count;
  }

  public countAllActivePendingOffers(nowMs: number): number {
    let count = 0;
    for (const o of this.riderOffers.values()) {
      if (o.status === 'PENDING' && o.expiresAtMs > nowMs) count++;
    }
    return count;
  }

  public countOnlineRiders(nowMs: number, staleSeconds: number): number {
    const cutoff = nowMs - staleSeconds * 1000;
    let count = 0;
    for (const loc of this.riderLocations.values()) {
      if (loc.recordedAtMs >= cutoff) count++;
    }
    return count;
  }

  public addDelayRecord(record: DelayRecordEntity): void {
    this.delayRecords.unshift(record);
    if (this.delayRecords.length > 500) {
      this.delayRecords.length = 500;
    }
  }
}
