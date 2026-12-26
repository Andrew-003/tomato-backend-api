import { ApiError } from '../../shared/errors.js';
import { OrderStatus, PaymentStatus, UserRole } from '../../shared/types.js';

const ALLOWED_TRANSITIONS = new Map<OrderStatus, Set<OrderStatus>>([
  [OrderStatus.PLACED, new Set([OrderStatus.ACCEPTED, OrderStatus.CANCELLED])],
  [OrderStatus.ACCEPTED, new Set([OrderStatus.READY, OrderStatus.CANCELLED])],
  [OrderStatus.READY, new Set([OrderStatus.PICKED_UP, OrderStatus.CANCELLED])],
  [OrderStatus.PICKED_UP, new Set([OrderStatus.DELIVERED])],
  [OrderStatus.DELIVERED, new Set()],
  [OrderStatus.CANCELLED, new Set()],
]);

const TARGET_ROLE_PERMISSIONS = new Map<OrderStatus, Set<UserRole>>([
  [OrderStatus.ACCEPTED, new Set([UserRole.RESTAURANT, UserRole.ADMIN])],
  [OrderStatus.READY, new Set([UserRole.RESTAURANT, UserRole.ADMIN])],
  [OrderStatus.PICKED_UP, new Set([UserRole.RIDER, UserRole.ADMIN])],
  [OrderStatus.DELIVERED, new Set([UserRole.RIDER, UserRole.ADMIN])],
  [OrderStatus.CANCELLED, new Set([UserRole.CUSTOMER, UserRole.RESTAURANT, UserRole.ADMIN])],
]);

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS.get(from)?.has(to) ?? false;
}

export function validateOrderTransition(
  current: OrderStatus,
  target: OrderStatus,
  actorRole: UserRole,
  paymentStatus: PaymentStatus
): void {
  if (current === OrderStatus.DELIVERED) {
    throw new ApiError('INVALID_STATE_TRANSITION', 'A delivered order cannot be modified');
  }
  if (current === OrderStatus.CANCELLED) {
    throw new ApiError('INVALID_STATE_TRANSITION', 'A cancelled order cannot be modified');
  }
  if (!canTransition(current, target)) {
    throw new ApiError(
      'INVALID_STATE_TRANSITION',
      `Illegal order transition from ${current} to ${target}`
    );
  }
  const allowedRoles = TARGET_ROLE_PERMISSIONS.get(target);
  if (!allowedRoles || !allowedRoles.has(actorRole)) {
    throw new ApiError(
      'FORBIDDEN',
      `Role ${actorRole} is not permitted to transition order to ${target}`
    );
  }
  if (target === OrderStatus.CANCELLED && actorRole === UserRole.CUSTOMER && current !== OrderStatus.PLACED) {
    throw new ApiError(
      'INVALID_STATE_TRANSITION',
      'Customers may only cancel an order while it is in PLACED status'
    );
  }
  if (target === OrderStatus.ACCEPTED && paymentStatus !== PaymentStatus.SUCCEEDED) {
    throw new ApiError('PAYMENT_REQUIRED');
  }
}
