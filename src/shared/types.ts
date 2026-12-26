export enum UserRole {
  CUSTOMER = 'CUSTOMER',
  RESTAURANT = 'RESTAURANT',
  RIDER = 'RIDER',
  ADMIN = 'ADMIN',
}

export enum OrderStatus {
  PLACED = 'PLACED',
  ACCEPTED = 'ACCEPTED',
  READY = 'READY',
  PICKED_UP = 'PICKED_UP',
  DELIVERED = 'DELIVERED',
  CANCELLED = 'CANCELLED',
}

export enum PaymentStatus {
  PENDING = 'PENDING',
  SUCCEEDED = 'SUCCEEDED',
  FAILED = 'FAILED',
}

export enum OfferStatus {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  EXPIRED = 'EXPIRED',
  CANCELLED = 'CANCELLED',
}

export enum AssignmentStatus {
  ACTIVE = 'ACTIVE',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
}

export enum DispatchJobStatus {
  PENDING = 'PENDING',
  OFFERED = 'OFFERED',
  ASSIGNED = 'ASSIGNED',
  CANCELLED = 'CANCELLED',
}

export enum DelayReason {
  RESTAURANT_PREPARATION_DELAY = 'RESTAURANT_PREPARATION_DELAY',
  RIDER_UNAVAILABLE = 'RIDER_UNAVAILABLE',
  HIGH_DEMAND = 'HIGH_DEMAND',
  PAYMENT_DELAY = 'PAYMENT_DELAY',
  LOCATION_DELAY = 'LOCATION_DELAY',
  UNKNOWN = 'UNKNOWN',
}

export interface AuthenticatedUser {
  userId: string;
  actorId: string;
  email: string;
  role: UserRole;
}

export interface UserEntity {
  id: string;
  actorId: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  fullName: string;
  createdAt: string;
}

export interface CustomerEntity {
  id: string;
  userId: string;
  fullName: string;
  latitude: number | null;
  longitude: number | null;
  createdAt: string;
}

export interface RestaurantEntity {
  id: string;
  userId: string;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  avgPrepMins: number;
  createdAt: string;
}

export interface RiderEntity {
  id: string;
  userId: string;
  fullName: string;
  maxCapacity: number;
  available: boolean;
  lastKnownLat: number | null;
  lastKnownLng: number | null;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface RiderLocationEntry {
  riderId: string;
  lat: number;
  lng: number;
  recordedAt: string;
  recordedAtMs: number;
}

export interface OrderEntity {
  id: string;
  customerId: string;
  restaurantId: string;
  assignedRiderId: string | null;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  totalAmount: number;
  currency: string;
  deliveryLat: number;
  deliveryLng: number;
  deliveryAddress: string | null;
  notes: string | null;
  placedAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  estimatedReadyAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrderItemEntity {
  id: string;
  orderId: string;
  itemName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderStatusHistoryEntity {
  id: string;
  orderId: string;
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus;
  changedByUserId: string;
  changedByRole: string;
  reason: string | null;
  createdAt: string;
}

export interface IdempotencyRecordEntity {
  customerId: string;
  idempotencyKey: string;
  requestHash: string;
  orderId: string;
  responseStatus: number;
  responseBody: string;
  createdAt: string;
}

export interface PaymentEntity {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  externalEventId: string | null;
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProcessedWebhookEntity {
  id: string;
  eventId: string;
  eventType: string;
  payloadHash: string;
  processedAt: string;
}

export interface DispatchJobEntity {
  id: string;
  orderId: string;
  status: DispatchJobStatus;
  attemptCount: number;
  nextRunAtMs: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RiderOfferEntity {
  id: string;
  orderId: string;
  riderId: string;
  attemptNumber: number;
  status: OfferStatus;
  expiresAtMs: number;
  expiresAt: string;
  respondedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RiderAssignmentEntity {
  id: string;
  orderId: string;
  riderId: string;
  offerId: string;
  status: AssignmentStatus;
  assignedAt: string;
  completedAt: string | null;
  cancelledAt: string | null;
}

export interface DelayRecordEntity {
  id: string;
  orderId: string;
  reason: DelayReason;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  delayMinutes: number;
  explanation: string;
  detectedAt: string;
  resolvedAt: string | null;
}

export interface EvalSeedBatchEntity {
  seedKey: string;
  responseJson: string;
  createdAt: string;
}

export interface OrderResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  total_amount: number;
  currency: string;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  notes: string | null;
  items: Array<{
    id: string;
    item_name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  estimated_ready_at: string;
  updated_at: string;
}

export interface TrackingEventPayload {
  event_type: string;
  order_id: string;
  status: OrderStatus;
  rider_id: string | null;
  rider_lat: number | null;
  rider_lng: number | null;
  rider_to_restaurant_km: number | null;
  restaurant_to_customer_km: number | null;
  distance_km: number | null;
  eta_minutes: number | null;
  eta_note: string | null;
  timestamp: string;
}
