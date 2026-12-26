import {
  DelayReason,
  OrderStatus,
  PaymentStatus,
  type DispatchJobEntity,
  type OrderEntity,
  type RiderLocationEntry,
} from '../../shared/types.js';

export interface DelayAssessment {
  reason: DelayReason;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  delayMinutes: number;
  explanation: string;
}

function severity(minutes: number): 'LOW' | 'MEDIUM' | 'HIGH' {
  if (minutes >= 15) return 'HIGH';
  if (minutes >= 5) return 'MEDIUM';
  return 'LOW';
}

export function classifyOrderDelay(
  order: OrderEntity,
  dispatchJob: DispatchJobEntity | undefined,
  riderLocation: RiderLocationEntry | undefined,
  expiredOfferCount: number,
  nowMs = Date.now()
): DelayAssessment {
  if (order.status === OrderStatus.DELIVERED || order.status === OrderStatus.CANCELLED) {
    return {
      reason: DelayReason.UNKNOWN,
      severity: 'LOW',
      delayMinutes: 0,
      explanation: `Order is already in terminal state ${order.status}.`,
    };
  }

  if (order.status === OrderStatus.PLACED && order.paymentStatus !== PaymentStatus.SUCCEEDED) {
    const waitMins = Math.max(0, Math.floor((nowMs - Date.parse(order.placedAt)) / 60_000));
    if (waitMins >= 2) {
      return {
        reason: DelayReason.PAYMENT_DELAY,
        severity: severity(waitMins),
        delayMinutes: waitMins,
        explanation: `Payment status is ${order.paymentStatus} after ${waitMins} minutes.`,
      };
    }
  }

  if (order.status === OrderStatus.ACCEPTED && order.estimatedReadyAt) {
    const estMs = Date.parse(order.estimatedReadyAt);
    if (nowMs > estMs) {
      const lateMins = Math.max(1, Math.floor((nowMs - estMs) / 60_000));
      return {
        reason: DelayReason.RESTAURANT_PREPARATION_DELAY,
        severity: severity(lateMins),
        delayMinutes: lateMins,
        explanation: `Restaurant is ${lateMins} minute(s) past estimated ready time.`,
      };
    }
  }

  if (order.status === OrderStatus.READY && !order.assignedRiderId) {
    const waitMins = order.readyAt
      ? Math.max(0, Math.floor((nowMs - Date.parse(order.readyAt)) / 60_000))
      : 0;

    if (expiredOfferCount >= 2) {
      return {
        reason: DelayReason.HIGH_DEMAND,
        severity: severity(waitMins),
        delayMinutes: waitMins,
        explanation: `${expiredOfferCount} rider offers expired while searching for an available rider.`,
      };
    }
    if (dispatchJob && dispatchJob.attemptCount >= 3) {
      return {
        reason: DelayReason.RIDER_UNAVAILABLE,
        severity: waitMins >= 5 ? severity(waitMins) : 'MEDIUM',
        delayMinutes: waitMins,
        explanation: `Dispatch retried ${dispatchJob.attemptCount} times with no nearby eligible rider accepting yet.`,
      };
    }
    if (waitMins >= 1) {
      return {
        reason: DelayReason.RIDER_UNAVAILABLE,
        severity: severity(waitMins),
        delayMinutes: waitMins,
        explanation: `Order is READY and awaiting rider assignment (${waitMins} min elapsed).`,
      };
    }
  }

  if (order.assignedRiderId && order.status === OrderStatus.PICKED_UP) {
    if (!riderLocation || (nowMs - riderLocation.recordedAtMs) / 1000 > 60) {
      return {
        reason: DelayReason.LOCATION_DELAY,
        severity: 'MEDIUM',
        delayMinutes: 0,
        explanation: 'Rider location ping is stale (> 60 seconds old) or unavailable.',
      };
    }
  }

  return {
    reason: DelayReason.UNKNOWN,
    severity: 'LOW',
    delayMinutes: 0,
    explanation: 'Order is progressing normally with no detected delay.',
  };
}
