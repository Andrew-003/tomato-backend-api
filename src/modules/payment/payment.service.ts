import crypto from 'node:crypto';
import { z } from 'zod';
import { withTx, type PgPool } from '../../shared/db.js';
import { ApiError } from '../../shared/errors.js';
import type { MetricsRegistry } from '../../shared/metrics.js';
import { isUuid, sha256Hex, type WebhookSignatureVerifier } from '../../shared/security.js';
import type { InMemoryStore } from '../../shared/store.js';
import { PaymentStatus } from '../../shared/types.js';
import type { TrackingService } from '../tracking/tracking.service.js';

const webhookPayloadSchema = z.object({
  id: z.string().trim().min(1),
  type: z.string().trim().min(1),
  data: z.object({
    order_id: z.string().refine(isUuid, 'order_id must be a valid UUID'),
    amount: z
      .union([z.number(), z.string().regex(/^\d+(\.\d{1,2})?$/)])
      .transform((v) => Number(v))
      .refine((v) => Number.isFinite(v) && v >= 0, 'amount must be a non-negative number'),
  }),
});

export interface WebhookResult {
  eventId: string;
  outcome: string;
  orderId: string;
}

export class PaymentWebhookService {
  constructor(
    private readonly store: InMemoryStore,
    private readonly signatureVerifier: WebhookSignatureVerifier,
    private readonly trackingService: TrackingService,
    private readonly metrics: MetricsRegistry,
    private readonly pool: PgPool | null
  ) {}

  public async processWebhook(signatureHeader: string | undefined, rawBody: Buffer): Promise<WebhookResult> {
    // 1. Verify HMAC-SHA256 on exact raw HTTP bytes BEFORE any JSON parsing or DB/Redis work.
    try {
      this.signatureVerifier.verify(signatureHeader, rawBody);
    } catch (err) {
      this.metrics.webhookRejections++;
      throw err;
    }

    // 2. Parse and validate JSON only after signature passes.
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new ApiError('MALFORMED_REQUEST', 'Invalid webhook JSON body');
    }

    const parsed = webhookPayloadSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new ApiError(
        'VALIDATION_ERROR',
        'Webhook must include id, type, data.order_id, and data.amount'
      );
    }

    const eventId = parsed.data.id;
    const eventType = parsed.data.type;
    const orderId = parsed.data.data.order_id;
    const webhookAmount = parsed.data.data.amount;
    const payloadHash = sha256Hex(rawBody);
    const nowIso = new Date().toISOString();

    if (this.pool) {
      let notifyTracking = false;
      const result = await withTx(this.pool, async (client) => {
        const orderRes = await client.query<{
          id: string;
          total_amount: string;
          currency: string;
          payment_status: PaymentStatus;
        }>('SELECT id, total_amount, currency, payment_status FROM orders WHERE id = $1 FOR UPDATE', [
          orderId,
        ]);
        const order = orderRes.rows[0];
        if (!order) {
          throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');
        }

        const expectedAmount = Number(order.total_amount);
        if (Math.round(expectedAmount * 100) !== Math.round(webhookAmount * 100)) {
          throw new ApiError(
            'PAYMENT_AMOUNT_MISMATCH',
            `Expected amount ${expectedAmount} but received ${webhookAmount}`
          );
        }

        // Atomic replay protection via ON CONFLICT DO NOTHING.
        const replayRes = await client.query(
          `INSERT INTO processed_webhooks (id, event_id, event_type, payload_hash, processed_at)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [crypto.randomUUID(), eventId, eventType, payloadHash, nowIso]
        );
        if (replayRes.rowCount === 0) {
          this.metrics.webhookDuplicates++;
          return { eventId, outcome: 'IGNORED_DUPLICATE', orderId };
        }

        const payRes = await client.query<{ status: PaymentStatus }>(
          'SELECT status FROM payments WHERE order_id = $1 FOR UPDATE',
          [orderId]
        );
        const currentPayStatus = payRes.rows[0]?.status ?? PaymentStatus.PENDING;

        if (eventType === 'payment.succeeded') {
          if (currentPayStatus === PaymentStatus.SUCCEEDED) {
            return { eventId, outcome: 'ALREADY_SUCCEEDED', orderId };
          }
          await client.query(
            `INSERT INTO payments (id, order_id, amount, currency, status, external_event_id, paid_at, created_at, updated_at)
             VALUES ($1,$2,$3,$4,'SUCCEEDED',$5,$6,$6,$6)
             ON CONFLICT (order_id) DO UPDATE
               SET status = 'SUCCEEDED', external_event_id = EXCLUDED.external_event_id,
                   paid_at = EXCLUDED.paid_at, updated_at = EXCLUDED.updated_at`,
            [crypto.randomUUID(), orderId, expectedAmount, order.currency, eventId, nowIso]
          );
          await client.query(
            `UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = $2 WHERE id = $1`,
            [orderId, nowIso]
          );
          this.metrics.webhookSucceeded++;
          notifyTracking = true;
          return { eventId, outcome: 'SUCCEEDED', orderId };
        }

        if (eventType === 'payment.failed') {
          if (currentPayStatus !== PaymentStatus.SUCCEEDED) {
            await client.query(
              `UPDATE payments SET status = 'FAILED', external_event_id = $2, updated_at = $3 WHERE order_id = $1`,
              [orderId, eventId, nowIso]
            );
            await client.query(
              `UPDATE orders SET payment_status = 'FAILED', updated_at = $2 WHERE id = $1`,
              [orderId, nowIso]
            );
          }
          return { eventId, outcome: 'FAILED', orderId };
        }

        return { eventId, outcome: 'IGNORED_EVENT_TYPE', orderId };
      });

      if (notifyTracking) {
        await this.trackingService.publishOrderStatusUpdate(orderId, 'PAYMENT_SUCCEEDED');
      }
      return result;
    }

    // In-memory engine fallback.
    const order = this.store.orders.get(orderId);
    if (!order) throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');

    if (Math.round(order.totalAmount * 100) !== Math.round(webhookAmount * 100)) {
      throw new ApiError(
        'PAYMENT_AMOUNT_MISMATCH',
        `Expected amount ${order.totalAmount} but received ${webhookAmount}`
      );
    }

    if (this.store.processedWebhooks.has(eventId)) {
      this.metrics.webhookDuplicates++;
      return { eventId, outcome: 'IGNORED_DUPLICATE', orderId };
    }

    this.store.processedWebhooks.set(eventId, {
      id: crypto.randomUUID(),
      eventId,
      eventType,
      payloadHash,
      processedAt: nowIso,
    });

    let payment = this.store.paymentsByOrderId.get(orderId);
    if (!payment) {
      payment = {
        id: crypto.randomUUID(),
        orderId,
        amount: order.totalAmount,
        currency: order.currency,
        status: PaymentStatus.PENDING,
        externalEventId: null,
        paidAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.store.paymentsByOrderId.set(orderId, payment);
    }

    if (eventType === 'payment.succeeded') {
      if (payment.status === PaymentStatus.SUCCEEDED) {
        return { eventId, outcome: 'ALREADY_SUCCEEDED', orderId };
      }
      payment.status = PaymentStatus.SUCCEEDED;
      payment.externalEventId = eventId;
      payment.paidAt = nowIso;
      payment.updatedAt = nowIso;

      order.paymentStatus = PaymentStatus.SUCCEEDED;
      order.updatedAt = nowIso;

      this.metrics.webhookSucceeded++;
      await this.trackingService.publishOrderStatusUpdate(orderId, 'PAYMENT_SUCCEEDED');
      return { eventId, outcome: 'SUCCEEDED', orderId };
    }

    if (eventType === 'payment.failed') {
      if (payment.status !== PaymentStatus.SUCCEEDED) {
        payment.status = PaymentStatus.FAILED;
        payment.externalEventId = eventId;
        payment.updatedAt = nowIso;
        order.paymentStatus = PaymentStatus.FAILED;
        order.updatedAt = nowIso;
      }
      return { eventId, outcome: 'FAILED', orderId };
    }

    return { eventId, outcome: 'IGNORED_EVENT_TYPE', orderId };
  }
}
