import crypto from 'node:crypto';
import type { AppConfig } from '../../shared/config.js';
import type { PgPool } from '../../shared/db.js';
import { ApiError } from '../../shared/errors.js';
import { EtaCalculator } from '../../shared/geo.js';
import type { RedisClientWrapper } from '../../shared/redis.js';
import type { InMemoryStore } from '../../shared/store.js';
import {
  AssignmentStatus,
  DelayReason,
  DispatchJobStatus,
  OfferStatus,
  OrderStatus,
  UserRole,
  type AuthenticatedUser,
  type DispatchJobEntity,
  type OrderEntity,
  type RiderLocationEntry,
} from '../../shared/types.js';
import { mapOrderRow } from '../tracking/tracking.service.js';
import { classifyOrderDelay } from './delay-classifier.js';

export interface SupportAskResponse {
  order_id: string;
  answer: string;
  delay_reason: DelayReason;
  grounded_via: 'GEMINI_TOOL_CALLING' | 'DETERMINISTIC_FALLBACK';
  tools_used: string[];
  facts: Record<string, unknown>;
}

export class SupportService {
  private readonly etaCalculator: EtaCalculator;

  constructor(
    private readonly store: InMemoryStore,
    private readonly config: AppConfig,
    private readonly redis: RedisClientWrapper,
    private readonly pool: PgPool | null
  ) {
    this.etaCalculator = new EtaCalculator(
      config.eta.averageSpeedKmph,
      config.eta.prepBufferMinutes
    );
  }

  public async getOrderDetails(orderId: string): Promise<Record<string, unknown>> {
    const order = await this.loadOrder(orderId);
    if (!order) return { found: false };
    return {
      found: true,
      order_id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      total: order.totalAmount,
      currency: order.currency,
      assigned_rider_id: order.assignedRiderId,
      placed_at: order.placedAt,
      accepted_at: order.acceptedAt,
      ready_at: order.readyAt,
      picked_up_at: order.pickedUpAt,
      delivered_at: order.deliveredAt,
      estimated_ready_at: order.estimatedReadyAt,
    };
  }

  public async getLatestRiderLocation(orderId: string): Promise<Record<string, unknown>> {
    const order = await this.loadOrder(orderId);
    if (!order) return { available: false, reason: 'Order not found' };
    if (!order.assignedRiderId) {
      return { available: false, reason: 'No rider has been assigned yet' };
    }
    const loc = await this.loadRiderLocation(order.assignedRiderId);
    if (!loc) {
      return { available: false, reason: 'Assigned rider location is currently unavailable' };
    }
    const estimate = this.etaCalculator.estimateMinutes(
      loc.lat,
      loc.lng,
      order.deliveryLat,
      order.deliveryLng,
      order.status !== OrderStatus.PICKED_UP && order.status !== OrderStatus.READY
    );
    return {
      available: true,
      rider_id: order.assignedRiderId,
      lat: loc.lat,
      lng: loc.lng,
      recorded_at: loc.recordedAt,
      distance_km: estimate.distanceKm,
      eta_minutes: estimate.etaMinutes,
      eta_note: estimate.note,
    };
  }

  public async getOrderStatusHistory(orderId: string): Promise<Record<string, unknown>> {
    if (this.pool) {
      const { rows } = await this.pool.query<{
        from_status: string | null;
        to_status: string;
        changed_by_role: string;
        reason: string | null;
        created_at: Date;
      }>(
        `SELECT from_status, to_status, changed_by_role, reason, created_at
           FROM order_status_history
          WHERE order_id = $1
          ORDER BY created_at ASC`,
        [orderId]
      );
      return {
        events: rows.map((e) => ({
          from_status: e.from_status,
          to_status: e.to_status,
          changed_by_role: e.changed_by_role,
          reason: e.reason,
          created_at: new Date(e.created_at).toISOString(),
        })),
      };
    }

    const entries = this.store.orderHistory.get(orderId) ?? [];
    return {
      events: entries.map((e) => ({
        from_status: e.fromStatus,
        to_status: e.toStatus,
        changed_by_role: e.changedByRole,
        reason: e.reason,
        created_at: e.createdAt,
      })),
    };
  }

  public async getOrderDelayInformation(orderId: string): Promise<Record<string, unknown>> {
    const order = await this.loadOrder(orderId);
    if (!order) {
      return {
        delay_reason: DelayReason.UNKNOWN,
        severity: 'LOW',
        delay_minutes: 0,
        explanation: 'Order not found.',
      };
    }

    let job: DispatchJobEntity | undefined;
    let expiredOffers = 0;

    if (this.pool) {
      const jobRes = await this.pool.query<{
        id: string;
        order_id: string;
        status: DispatchJobStatus;
        attempt_count: number;
        next_run_at: Date;
        last_error: string | null;
        created_at: Date;
        updated_at: Date;
      }>('SELECT * FROM dispatch_jobs WHERE order_id = $1', [orderId]);
      if (jobRes.rows[0]) {
        const j = jobRes.rows[0];
        job = {
          id: j.id,
          orderId: j.order_id,
          status: j.status,
          attemptCount: j.attempt_count,
          nextRunAtMs: new Date(j.next_run_at).getTime(),
          lastError: j.last_error,
          createdAt: new Date(j.created_at).toISOString(),
          updatedAt: new Date(j.updated_at).toISOString(),
        };
      }
      const expRes = await this.pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM rider_offers WHERE order_id = $1 AND status = 'EXPIRED'`,
        [orderId]
      );
      expiredOffers = Number(expRes.rows[0]?.count ?? 0);
    } else {
      job = this.store.dispatchJobsByOrderId.get(orderId);
      for (const o of this.store.riderOffers.values()) {
        if (o.orderId === orderId && o.status === OfferStatus.EXPIRED) expiredOffers++;
      }
    }

    const loc = order.assignedRiderId ? await this.loadRiderLocation(order.assignedRiderId) : undefined;
    const assessment = classifyOrderDelay(order, job, loc, expiredOffers);
    return {
      delay_reason: assessment.reason,
      severity: assessment.severity,
      delay_minutes: assessment.delayMinutes,
      explanation: assessment.explanation,
    };
  }

  public async scanDelays(nowMs = Date.now()): Promise<number> {
    const nowIso = new Date(nowMs).toISOString();
    let recorded = 0;

    if (this.pool) {
      const { rows } = await this.pool.query<Record<string, unknown>>(
        `SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') LIMIT 200`
      );
      for (const row of rows) {
        const order = mapOrderRow(row);
        const info = await this.getOrderDelayInformation(order.id);
        const reason = info.delay_reason as DelayReason;
        if (reason === DelayReason.UNKNOWN) continue;
        await this.pool.query(
          `INSERT INTO delay_records (id, order_id, reason, severity, delay_minutes, explanation, detected_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            crypto.randomUUID(),
            order.id,
            reason,
            String(info.severity),
            Number(info.delay_minutes),
            String(info.explanation),
            nowIso,
          ]
        );
        recorded++;
      }
      return recorded;
    }

    for (const order of this.store.orders.values()) {
      if (order.status === OrderStatus.DELIVERED || order.status === OrderStatus.CANCELLED) continue;
      const job = this.store.dispatchJobsByOrderId.get(order.id);
      const loc = order.assignedRiderId ? this.store.riderLocations.get(order.assignedRiderId) : undefined;
      let expiredOffers = 0;
      for (const o of this.store.riderOffers.values()) {
        if (o.orderId === order.id && o.status === OfferStatus.EXPIRED) expiredOffers++;
      }
      const assessment = classifyOrderDelay(order, job, loc, expiredOffers, nowMs);
      if (assessment.reason === DelayReason.UNKNOWN) continue;

      const latest = this.store.delayRecords.find((d) => d.orderId === order.id && !d.resolvedAt);
      if (latest && latest.reason === assessment.reason) {
        latest.severity = assessment.severity;
        latest.delayMinutes = assessment.delayMinutes;
        latest.explanation = assessment.explanation;
        continue;
      }

      this.store.addDelayRecord({
        id: crypto.randomUUID(),
        orderId: order.id,
        reason: assessment.reason,
        severity: assessment.severity,
        delayMinutes: assessment.delayMinutes,
        explanation: assessment.explanation,
        detectedAt: nowIso,
        resolvedAt: null,
      });
      recorded++;
    }
    return recorded;
  }

  public async listDelays(orderId?: string) {
    if (this.pool) {
      const { rows } = orderId
        ? await this.pool.query<Record<string, unknown>>(
            'SELECT * FROM delay_records WHERE order_id = $1 ORDER BY detected_at DESC LIMIT 100',
            [orderId]
          )
        : await this.pool.query<Record<string, unknown>>(
            'SELECT * FROM delay_records ORDER BY detected_at DESC LIMIT 100'
          );
      return {
        count: rows.length,
        delays: rows.map((r) => ({
          id: String(r.id),
          order_id: String(r.order_id),
          reason: String(r.reason),
          severity: String(r.severity),
          delay_minutes: Number(r.delay_minutes),
          explanation: String(r.explanation),
          detected_at: new Date(r.detected_at as Date).toISOString(),
          resolved_at: r.resolved_at ? new Date(r.resolved_at as Date).toISOString() : null,
        })),
      };
    }

    const filtered = orderId
      ? this.store.delayRecords.filter((d) => d.orderId === orderId)
      : this.store.delayRecords.slice(0, 100);
    return {
      count: filtered.length,
      delays: filtered.map((r) => ({
        id: r.id,
        order_id: r.orderId,
        reason: r.reason,
        severity: r.severity,
        delay_minutes: r.delayMinutes,
        explanation: r.explanation,
        detected_at: r.detectedAt,
        resolved_at: r.resolvedAt,
      })),
    };
  }

  public async getMetricsSummary(nowMs = Date.now()) {
    const ordersByStatus: Record<OrderStatus, number> = {
      [OrderStatus.PLACED]: 0,
      [OrderStatus.ACCEPTED]: 0,
      [OrderStatus.READY]: 0,
      [OrderStatus.PICKED_UP]: 0,
      [OrderStatus.DELIVERED]: 0,
      [OrderStatus.CANCELLED]: 0,
    };

    const cutoffMs = nowMs - this.config.dispatch.riderStaleSeconds * 1000;
    const redisQueueSize = await this.redis.queueLength();
    const redisOnline = await this.redis.countOnlineRiders(cutoffMs);

    if (this.pool) {
      const [statusRes, activeAssignRes, pendingOffersRes, jobRes, onlineRes] = await Promise.all([
        this.pool.query<{ status: OrderStatus; count: string }>(
          'SELECT status, COUNT(*)::text AS count FROM orders GROUP BY status'
        ),
        this.pool.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM rider_assignments WHERE status = 'ACTIVE'`
        ),
        this.pool.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM rider_offers WHERE status = 'PENDING' AND expires_at > NOW()`
        ),
        this.pool.query<{ status: DispatchJobStatus; count: string }>(
          'SELECT status, COUNT(*)::text AS count FROM dispatch_jobs GROUP BY status'
        ),
        redisOnline !== null
          ? Promise.resolve({ rows: [{ count: String(redisOnline) }] })
          : this.pool.query<{ count: string }>(
              'SELECT COUNT(*)::text AS count FROM riders WHERE last_seen_at >= $1',
              [new Date(cutoffMs).toISOString()]
            ),
      ]);

      for (const r of statusRes.rows) ordersByStatus[r.status] = Number(r.count);
      const jobMap = new Map(jobRes.rows.map((r) => [r.status, Number(r.count)]));
      const onlineRiders = Number(onlineRes.rows[0]?.count ?? 0);
      const pendingDispatchJobs = jobMap.get(DispatchJobStatus.PENDING) ?? 0;
      const surgeMultiplier = computeSurgeMultiplier(
        ordersByStatus[OrderStatus.READY] + pendingDispatchJobs,
        onlineRiders
      );

      return {
        generated_at: new Date(nowMs).toISOString(),
        orders_by_status: ordersByStatus,
        active_assignments: Number(activeAssignRes.rows[0]?.count ?? 0),
        pending_offers: Number(pendingOffersRes.rows[0]?.count ?? 0),
        pending_dispatch_jobs: pendingDispatchJobs,
        offered_dispatch_jobs: jobMap.get(DispatchJobStatus.OFFERED) ?? 0,
        redis_dispatch_queue_size: redisQueueSize ?? this.store.dispatchQueue.length,
        online_riders: onlineRiders,
        surge_multiplier: surgeMultiplier,
      };
    }

    for (const order of this.store.orders.values()) ordersByStatus[order.status]++;
    let activeAssignments = 0;
    for (const a of this.store.riderAssignments.values()) {
      if (a.status === AssignmentStatus.ACTIVE) activeAssignments++;
    }
    let pendingDispatchJobs = 0;
    let offeredDispatchJobs = 0;
    for (const j of this.store.dispatchJobsByOrderId.values()) {
      if (j.status === DispatchJobStatus.PENDING) pendingDispatchJobs++;
      if (j.status === DispatchJobStatus.OFFERED) offeredDispatchJobs++;
    }
    const onlineRiders =
      redisOnline ?? this.store.countOnlineRiders(nowMs, this.config.dispatch.riderStaleSeconds);

    return {
      generated_at: new Date(nowMs).toISOString(),
      orders_by_status: ordersByStatus,
      active_assignments: activeAssignments,
      pending_offers: this.store.countAllActivePendingOffers(nowMs),
      pending_dispatch_jobs: pendingDispatchJobs,
      offered_dispatch_jobs: offeredDispatchJobs,
      redis_dispatch_queue_size: redisQueueSize ?? this.store.dispatchQueue.length,
      online_riders: onlineRiders,
      surge_multiplier: computeSurgeMultiplier(
        ordersByStatus[OrderStatus.READY] + pendingDispatchJobs,
        onlineRiders
      ),
    };
  }

  public async ask(orderId: string, question: string, actor: AuthenticatedUser): Promise<SupportAskResponse> {
    const order = await this.loadOrder(orderId);
    if (!order) {
      throw new ApiError('RESOURCE_NOT_FOUND', 'Order not found');
    }
    if (actor.role !== UserRole.ADMIN && order.customerId !== actor.actorId) {
      throw new ApiError('FORBIDDEN', 'You can only ask support about your own orders');
    }

    const delayInfo = await this.getOrderDelayInformation(orderId);
    const delayReason = (delayInfo.delay_reason as DelayReason) ?? DelayReason.UNKNOWN;

    if (this.config.ai.geminiApiKey) {
      const aiResult = await this.askGeminiWithTools(orderId, question);
      if (aiResult) {
        return {
          order_id: orderId,
          answer: aiResult.answer,
          delay_reason: delayReason,
          grounded_via: 'GEMINI_TOOL_CALLING',
          tools_used: aiResult.toolsUsed,
          facts: {
            ...aiResult.facts,
            get_order_delay_information: delayInfo,
          },
        };
      }
    }

    const details = await this.getOrderDetails(orderId);
    const location = await this.getLatestRiderLocation(orderId);
    const history = await this.getOrderStatusHistory(orderId);

    const parts: string[] = [
      `Your order is currently ${String(details.status)} (payment: ${String(details.payment_status)}).`,
    ];

    if (location.available === true) {
      parts.push(
        `A rider is assigned and the simplified Haversine ETA is approximately ${String(location.eta_minutes)} minute(s) (${String(location.distance_km)} km away).`
      );
    } else {
      parts.push(`Rider location update: ${String(location.reason)}.`);
    }

    if (delayReason !== DelayReason.UNKNOWN) {
      parts.push(`Delay assessment (${delayReason}): ${String(delayInfo.explanation)}`);
    } else {
      parts.push(String(delayInfo.explanation));
    }

    return {
      order_id: orderId,
      answer: parts.join(' ').trim(),
      delay_reason: delayReason,
      grounded_via: 'DETERMINISTIC_FALLBACK',
      tools_used: [
        'get_order_details',
        'get_latest_rider_location',
        'get_order_status_history',
        'get_order_delay_information',
      ],
      facts: {
        get_order_details: details,
        get_latest_rider_location: location,
        get_order_status_history: history,
        get_order_delay_information: delayInfo,
      },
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

  private async loadRiderLocation(riderId: string): Promise<RiderLocationEntry | undefined> {
    const local = this.store.riderLocations.get(riderId);
    if (local) return local;
    if (this.pool) {
      const { rows } = await this.pool.query<{
        last_known_lat: number | null;
        last_known_lng: number | null;
        last_seen_at: Date | null;
      }>('SELECT last_known_lat, last_known_lng, last_seen_at FROM riders WHERE id = $1', [riderId]);
      const r = rows[0];
      if (r && r.last_known_lat !== null && r.last_known_lng !== null && r.last_seen_at) {
        return {
          riderId,
          lat: r.last_known_lat,
          lng: r.last_known_lng,
          recordedAt: new Date(r.last_seen_at).toISOString(),
          recordedAtMs: new Date(r.last_seen_at).getTime(),
        };
      }
    }
    return undefined;
  }

  private async invokeTool(name: string, orderId: string): Promise<Record<string, unknown>> {
    switch (name) {
      case 'get_order_details':
        return this.getOrderDetails(orderId);
      case 'get_latest_rider_location':
        return this.getLatestRiderLocation(orderId);
      case 'get_order_status_history':
        return this.getOrderStatusHistory(orderId);
      case 'get_order_delay_information':
        return this.getOrderDelayInformation(orderId);
      default:
        return { error: `Unknown tool: ${name}` };
    }
  }

  private async askGeminiWithTools(
    orderId: string,
    question: string
  ): Promise<{ answer: string; toolsUsed: string[]; facts: Record<string, unknown> } | null> {
    try {
      const contents: Array<Record<string, unknown>> = [
        {
          role: 'user',
          parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }],
        },
      ];
      const toolsUsed: string[] = [];
      const collectedFacts: Record<string, unknown> = {};

      for (let turn = 0; turn < 3; turn++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.config.ai.timeoutMs);
        const url = `${this.config.ai.geminiBaseUrl}/models/${encodeURIComponent(this.config.ai.geminiModel)}:generateContent?key=${encodeURIComponent(this.config.ai.geminiApiKey)}`;

        let responseJson: Record<string, unknown>;
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              systemInstruction: {
                parts: [
                  {
                    text: 'You are Tomato Live Order Support. ONLY state facts returned by the provided tools. Never invent order statuses, rider locations, or ETAs. Keep replies concise and helpful.',
                  },
                ],
              },
              contents,
              tools: [
                {
                  functionDeclarations: [
                    toolDeclaration('get_order_details', 'Get the real current status, payment status, and timestamps for the order.'),
                    toolDeclaration('get_latest_rider_location', 'Get the latest rider coordinates and simplified Haversine ETA.'),
                    toolDeclaration('get_order_status_history', 'Get the chronological status transition audit trail for the order.'),
                    toolDeclaration('get_order_delay_information', 'Classify any current operational delay for the order.'),
                  ],
                },
              ],
            }),
          });
          if (!res.ok) return null;
          responseJson = (await res.json()) as Record<string, unknown>;
        } finally {
          clearTimeout(timer);
        }

        const candidates = responseJson.candidates as Array<Record<string, unknown>> | undefined;
        const content = candidates?.[0]?.content as Record<string, unknown> | undefined;
        const parts = content?.parts as Array<Record<string, unknown>> | undefined;
        if (!content || !Array.isArray(parts) || parts.length === 0) return null;

        const functionResponses: Array<Record<string, unknown>> = [];
        const texts: string[] = [];

        for (const part of parts) {
          const fc = part.functionCall as { name?: string } | undefined;
          if (fc?.name) {
            toolsUsed.push(fc.name);
            const toolResult = await this.invokeTool(fc.name, orderId);
            collectedFacts[fc.name] = toolResult;
            functionResponses.push({
              functionResponse: {
                name: fc.name,
                response: toolResult,
              },
            });
          } else if (typeof part.text === 'string') {
            texts.push(part.text);
          }
        }

        if (functionResponses.length > 0) {
          contents.push(content);
          contents.push({ role: 'user', parts: functionResponses });
        } else if (texts.length > 0) {
          return { answer: texts.join('').trim(), toolsUsed, facts: collectedFacts };
        } else {
          return null;
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}

function toolDeclaration(name: string, description: string) {
  return {
    name,
    description,
    parameters: {
      type: 'OBJECT',
      properties: {
        orderId: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['orderId'],
    },
  };
}

function computeSurgeMultiplier(demand: number, onlineRiders: number): number {
  const ratio = Math.max(0, demand - onlineRiders) / Math.max(onlineRiders, 1);
  return Math.round(Math.min(2.5, Math.max(1.0, 1.0 + ratio * 0.25)) * 100) / 100;
}
