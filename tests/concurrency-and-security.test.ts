import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { describe, it } from 'node:test';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/shared/config.js';
import { DelayReason, OrderStatus, PaymentStatus } from '../src/shared/types.js';
import { classifyOrderDelay } from '../src/modules/support/delay-classifier.js';

async function startServer(envOverrides: Record<string, string> = {}) {
  const saved: Record<string, string | undefined> = {};
  const defaults: Record<string, string> = {
    NODE_ENV: 'test',
    JWT_SECRET: 'verify-secret-key-at-least-32-chars-long',
    PAYMENT_WEBHOOK_SECRET: 'verify-webhook-secret',
    EVAL_ENABLED: 'true',
    DISPATCH_JOB_POLL_MS: '150',
    DISPATCH_OFFER_EXPIRY_POLL_MS: '250',
    DISPATCH_RETRY_BASE_SECONDS: '1',
    DISPATCH_RETRY_MAX_SECONDS: '2',
    ...envOverrides,
  };
  for (const [k, v] of Object.entries(defaults)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }

  const config = loadConfig();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const ctx = createApp(config, null);
  await ctx.startSchedulers();
  const server = ctx.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  return { ctx, server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function stopServer(ctx: AppContext, server: http.Server) {
  await ctx.stopSchedulers();
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
}

async function seedAndPayOrder(
  baseUrl: string,
  ctx: AppContext,
  customerToken: string,
  restaurantId: string,
  restaurantToken: string,
  key: string,
  amount = 250,
  deliveryLat = 12.985,
  deliveryLng = 77.605
) {
  const orderRes = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${customerToken}`,
      'Idempotency-Key': key,
    },
    body: JSON.stringify({
      restaurant_id: restaurantId,
      items: [{ item_name: 'Test Meal', quantity: 1, unit_price: amount }],
      delivery_lat: deliveryLat,
      delivery_lng: deliveryLng,
    }),
  });
  assert.equal(orderRes.status, 201);
  const order = (await orderRes.json()) as { id: string; total: number };

  const raw = Buffer.from(
    JSON.stringify({
      id: `evt_${key}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    }),
    'utf8'
  );
  const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': ctx.webhookVerifier.sign(Math.floor(Date.now() / 1000), raw),
    },
    body: raw,
  });
  assert.equal(payRes.status, 200);

  const acc = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
    body: JSON.stringify({ status: 'ACCEPTED' }),
  });
  assert.equal(acc.status, 200);

  const ready = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
    body: JSON.stringify({ status: 'READY' }),
  });
  assert.equal(ready.status, 200);

  return order.id;
}

describe('Security, RBAC, tracking, resilience & load verification', () => {
  it('enforces full webhook HMAC security matrix (missing, malformed, expired, tampered, mismatch)', async () => {
    const { ctx, server, baseUrl } = await startServer();
    try {
      const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riders: 0, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } }),
      });
      const actors = (await actorsRes.json()) as {
        restaurants: Array<{ id: string }>;
        customers: Array<{ token: string }>;
      };
      const orderRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${actors.customers[0].token}`,
          'Idempotency-Key': 'wh-sec-1',
        },
        body: JSON.stringify({
          restaurant_id: actors.restaurants[0].id,
          items: [{ item_name: 'Pasta', quantity: 1, unit_price: 400 }],
          delivery_lat: 12.98,
          delivery_lng: 77.6,
        }),
      });
      const order = (await orderRes.json()) as { id: string; total: number };
      const body = Buffer.from(
        JSON.stringify({ id: 'evt_sec_1', type: 'payment.succeeded', data: { order_id: order.id, amount: 400 } }),
        'utf8'
      );

      // Missing header
      assert.equal(
        (await fetch(`${baseUrl}/api/payments/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status,
        401
      );
      // Malformed header
      assert.equal(
        (await fetch(`${baseUrl}/api/payments/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': 'garbage' }, body })).status,
        401
      );
      // Expired timestamp (>300s old)
      const oldTs = Math.floor(Date.now() / 1000) - 600;
      assert.equal(
        (await fetch(`${baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': ctx.webhookVerifier.sign(oldTs, body) },
          body,
        })).status,
        401
      );
      // Tampered raw byte (extra trailing space invalidates HMAC!)
      const validSig = ctx.webhookVerifier.sign(Math.floor(Date.now() / 1000), body);
      const tampered = Buffer.concat([body, Buffer.from(' ')]);
      assert.equal(
        (await fetch(`${baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': validSig },
          body: tampered,
        })).status,
        401
      );
      // Amount mismatch (valid signature, wrong amount)
      const wrongAmtBody = Buffer.from(
        JSON.stringify({ id: 'evt_sec_amt', type: 'payment.succeeded', data: { order_id: order.id, amount: 1 } }),
        'utf8'
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': ctx.webhookVerifier.sign(Math.floor(Date.now() / 1000), wrongAmtBody) },
          body: wrongAmtBody,
        })).status,
        400
      );
    } finally {
      await stopServer(ctx, server);
    }
  });

  it('enforces RBAC, cross-actor ownership, and illegal state transitions', async () => {
    const { ctx, server, baseUrl } = await startServer();
    try {
      const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riders: 2, restaurants: 1, customers: 2, near: { lat: 12.97, lng: 77.59 } }),
      });
      const actors = (await actorsRes.json()) as {
        riders: Array<{ id: string; token: string }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };

      const orderRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${actors.customers[0].token}`,
          'Idempotency-Key': 'rbac-1',
        },
        body: JSON.stringify({
          restaurant_id: actors.restaurants[0].id,
          items: [{ item_name: 'Dosa', quantity: 1, unit_price: 120 }],
          delivery_lat: 12.98,
          delivery_lng: 77.6,
        }),
      });
      const order = (await orderRes.json()) as { id: string };

      // Unauthenticated -> 401
      assert.equal((await fetch(`${baseUrl}/api/orders/${order.id}`)).status, 401);
      // Customer B cannot read, track, or ask support on Customer A's order -> 403
      assert.equal((await fetch(`${baseUrl}/api/orders/${order.id}`, { headers: { Authorization: `Bearer ${actors.customers[1].token}` } })).status, 403);
      assert.equal((await fetch(`${baseUrl}/api/orders/${order.id}/track`, { headers: { Authorization: `Bearer ${actors.customers[1].token}` } })).status, 403);
      assert.equal(
        (await fetch(`${baseUrl}/api/support/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actors.customers[1].token}` },
          body: JSON.stringify({ order_id: order.id, question: 'Where is it?' }),
        })).status,
        403
      );
      // Rider A cannot ping or inspect Rider B -> 403
      assert.equal((await fetch(`${baseUrl}/api/riders/${actors.riders[1].id}/offers`, { headers: { Authorization: `Bearer ${actors.riders[0].token}` } })).status, 403);
      assert.equal(
        (await fetch(`${baseUrl}/api/riders/${actors.riders[1].id}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actors.riders[0].token}` },
          body: JSON.stringify({ lat: 12.97, lng: 77.59 }),
        })).status,
        403
      );
      // Non-admin cannot access /api/admin/* -> 403
      assert.equal((await fetch(`${baseUrl}/api/admin/delays`, { headers: { Authorization: `Bearer ${actors.customers[0].token}` } })).status, 403);
      assert.equal((await fetch(`${baseUrl}/api/admin/metrics/summary`, { headers: { Authorization: `Bearer ${actors.restaurants[0].token}` } })).status, 403);
      // Illegal transition PLACED -> DELIVERED -> 409
      assert.equal(
        (await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actors.restaurants[0].token}` },
          body: JSON.stringify({ status: 'DELIVERED' }),
        })).status,
        409
      );
    } finally {
      await stopServer(ctx, server);
    }
  });

  it('enforces rider batch capacity = 2 and stale offline detection (>60s)', async () => {
    const { ctx, server, baseUrl } = await startServer();
    try {
      const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 }),
      });
      const actors = (await actorsRes.json()) as {
        riders: Array<{ id: string; token: string }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };
      const rider = actors.riders[0];
      const rest = actors.restaurants[0];
      const cust = actors.customers[0];

      // Create 3 ready orders; rider has capacity 2
      const o1 = await seedAndPayOrder(baseUrl, ctx, cust.token, rest.id, rest.token, 'cap-1');
      const o2 = await seedAndPayOrder(baseUrl, ctx, cust.token, rest.id, rest.token, 'cap-2');
      const o3 = await seedAndPayOrder(baseUrl, ctx, cust.token, rest.id, rest.token, 'cap-3');

      await ctx.dispatchService.dispatchOrder(o1);
      await ctx.dispatchService.dispatchOrder(o2);
      const thirdOffer = await ctx.dispatchService.dispatchOrder(o3);
      assert.equal(thirdOffer, null, 'Rider at full capacity (2 pending offers) must NOT receive a 3rd offer');

      // Accept both offers -> rider still at capacity 2
      const offersRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      const { offers } = (await offersRes.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
      assert.equal(offers.length, 2);
      for (const o of offers) {
        const acc = await fetch(`${baseUrl}/api/riders/${rider.id}/offers/${o.offer_id}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        assert.equal(acc.status, 200);
      }

      // Mark rider silent for 61 seconds -> stale eviction takes rider offline
      const loc = ctx.store.riderLocations.get(rider.id)!;
      loc.recordedAtMs = Date.now() - 61_000;
      const evicted = await ctx.riderLocationService.evictStaleRiders();
      assert.equal(evicted, 1);
      assert.equal(await ctx.riderLocationService.isOnline(rider.id, Date.now()), false);
    } finally {
      await stopServer(ctx, server);
    }
  });

  it('streams live SSE tracking events with updating ETA as rider moves closer', async () => {
    const { ctx, server, baseUrl } = await startServer();
    try {
      const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 }),
      });
      const actors = (await actorsRes.json()) as {
        riders: Array<{ id: string; token: string }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };
      const rider = actors.riders[0];
      const rest = actors.restaurants[0];
      const cust = actors.customers[0];

      const orderId = await seedAndPayOrder(baseUrl, ctx, cust.token, rest.id, rest.token, 'sse-live-1', 350, 12.99, 77.61);
      const offer = await ctx.dispatchService.dispatchOrder(orderId);
      assert.ok(offer);

      const controller = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
        headers: { Authorization: `Bearer ${cust.token}` },
        signal: controller.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      async function readUntil(marker: string): Promise<string> {
        const deadline = Date.now() + 3000;
        while (!buffer.includes(marker) && Date.now() < deadline) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
        }
        return buffer;
      }

      await readUntil('event: SNAPSHOT');
      // Rider accepts -> RIDER_ASSIGNED event
      await fetch(`${baseUrl}/api/riders/${rider.id}/offers/${offer.id}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      await readUntil('event: RIDER_ASSIGNED');

      // Rider pings far then near customer after pickup
      const illegalPickup = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      assert.equal(illegalPickup.status, 403);
      const pickupRes = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      assert.equal(pickupRes.status, 200);

      await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 12.95, lng: 77.57 }),
      });
      await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 12.989, lng: 77.609 }),
      });
      async function readUntilCount(marker: string, count: number): Promise<string> {
        const deadline = Date.now() + 3000;
        while ((buffer.split(marker).length - 1) < count && Date.now() < deadline) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
        }
        return buffer;
      }

      const out = await readUntilCount('event: RIDER_LOCATION', 2);
      const locEtas = [...out.matchAll(/event: RIDER_LOCATION\ndata: (\{[^\n]+\})/g)].map(
        (m) => (JSON.parse(m[1]) as { eta_minutes: number }).eta_minutes
      );
      assert.equal(locEtas.length, 2, `Expected 2 RIDER_LOCATION events, got: ${out}`);
      assert.ok(locEtas[1] < locEtas[0], `Expected ETA to decrease as rider approaches (${locEtas.join(' -> ')})`);

      controller.abort();
    } finally {
      await stopServer(ctx, server);
    }
  });

  it('classifies all operational delay reasons accurately', () => {
    const now = Date.now();
    const baseOrder = {
      id: 'ord-1',
      customerId: 'c1',
      restaurantId: 'r1',
      assignedRiderId: null,
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.PENDING,
      totalAmount: 100,
      currency: 'INR',
      deliveryLat: 12.98,
      deliveryLng: 77.6,
      deliveryAddress: null,
      notes: null,
      placedAt: new Date(now - 5 * 60_000).toISOString(),
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
      estimatedReadyAt: new Date(now - 6 * 60_000).toISOString(),
      createdAt: new Date(now - 5 * 60_000).toISOString(),
      updatedAt: new Date(now - 5 * 60_000).toISOString(),
    };

    assert.equal(classifyOrderDelay(baseOrder, undefined, undefined, 0, now).reason, DelayReason.PAYMENT_DELAY);
    assert.equal(
      classifyOrderDelay({ ...baseOrder, status: OrderStatus.ACCEPTED, paymentStatus: PaymentStatus.SUCCEEDED }, undefined, undefined, 0, now).reason,
      DelayReason.RESTAURANT_PREPARATION_DELAY
    );
    assert.equal(
      classifyOrderDelay({ ...baseOrder, status: OrderStatus.READY, readyAt: new Date(now - 3 * 60_000).toISOString() }, undefined, undefined, 2, now).reason,
      DelayReason.HIGH_DEMAND
    );
    assert.equal(
      classifyOrderDelay({ ...baseOrder, status: OrderStatus.READY, readyAt: new Date(now - 2 * 60_000).toISOString() }, undefined, undefined, 0, now).reason,
      DelayReason.RIDER_UNAVAILABLE
    );
    assert.equal(
      classifyOrderDelay(
        { ...baseOrder, status: OrderStatus.PICKED_UP, assignedRiderId: 'rider-1' },
        undefined,
        { riderId: 'rider-1', lat: 12.97, lng: 77.59, recordedAt: new Date(now - 90_000).toISOString(), recordedAtMs: now - 90_000 },
        0,
        now
      ).reason,
      DelayReason.LOCATION_DELAY
    );
  });

  it('passes simulator.py with 100 riders and 300 concurrent orders with zero double assignments', async () => {
    const { ctx, server, baseUrl } = await startServer();
    try {
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const proc = spawn(
          'python3',
          [
            'simulator.py',
            '--url',
            baseUrl,
            '--riders',
            '100',
            '--orders',
            '300',
            '--webhook-secret',
            'verify-webhook-secret',
          ],
          { cwd: process.cwd() }
        );
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => (stdout += d.toString()));
        proc.stderr.on('data', (d) => (stderr += d.toString()));
        proc.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
      console.info(result.stdout.trim());
      if (result.code !== 0) {
        console.error(result.stderr);
      }
      assert.equal(result.code, 0, `simulator.py failed: ${result.stderr}`);
      assert.match(result.stdout, /Completed 300\/300 deliveries/);
      assert.match(result.stdout, /0 double assignments, capacity respected/);
    } finally {
      await stopServer(ctx, server);
    }
  });

  it('supports decimal-string webhook amount, SSE ?token= auth, and passes verify_deployed.py', async () => {
    const { ctx, server, baseUrl } = await startServer();
    try {
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const proc = spawn(
          'python3',
          [
            'verify_deployed.py',
            '--url',
            baseUrl,
            '--webhook-secret',
            'verify-webhook-secret',
          ],
          { cwd: process.cwd() }
        );
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => (stdout += d.toString()));
        proc.stderr.on('data', (d) => (stderr += d.toString()));
        proc.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
      console.info(result.stdout.trim());
      if (result.code !== 0) {
        console.error(result.stderr);
      }
      assert.equal(result.code, 0, `verify_deployed.py failed: ${result.stderr}`);
      assert.match(result.stdout, /ALL CHECKS PASSED/);

      const metrics = await ctx.supportService.getMetricsSummary();
      assert.equal(typeof metrics.surge_multiplier, 'number');
      assert.ok(metrics.surge_multiplier >= 1.0 && metrics.surge_multiplier <= 2.5);
    } finally {
      await stopServer(ctx, server);
    }
  });
});
