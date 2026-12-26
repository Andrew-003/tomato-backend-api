import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/shared/config.js';

async function startTestApp(overrides: Partial<ReturnType<typeof loadConfig>> = {}) {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'test-secret-key-at-least-32-chars-long';
  process.env.PAYMENT_WEBHOOK_SECRET = 'test-webhook-secret';
  process.env.EVAL_ENABLED = 'true';

  const config = { ...loadConfig(), ...overrides };
  const ctx = createApp(config, null);
  await ctx.startSchedulers();
  const server = ctx.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  return { ctx, server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function stopTestApp(ctx: AppContext, server: http.Server) {
  await ctx.stopSchedulers();
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
}

describe('Tomato Live API contract & concurrency', () => {
  let ctx: AppContext;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    const started = await startTestApp();
    ctx = started.ctx;
    server = started.server;
    baseUrl = started.baseUrl;
  });

  after(async () => {
    await stopTestApp(ctx, server);
  });

  it('exposes /actuator/health with db/redis indicators and /v3/api-docs', async () => {
    const healthRes = await fetch(`${baseUrl}/actuator/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      status: string;
      components: { db: { status: string }; redis: { status: string } };
    };
    assert.equal(health.status, 'UP');
    assert.equal(health.components.db.status, 'DISABLED');
    assert.equal(health.components.redis.status, 'DISABLED');

    const docsRes = await fetch(`${baseUrl}/v3/api-docs`);
    assert.equal(docsRes.status, 200);
    const spec = (await docsRes.json()) as {
      openapi: string;
      components: { securitySchemes: { bearerAuth: { scheme: string } } };
      paths: Record<string, unknown>;
    };
    assert.equal(spec.openapi, '3.0.3');
    assert.equal(spec.components.securitySchemes.bearerAuth.scheme, 'bearer');
    assert.ok('/api/orders' in spec.paths);
    assert.ok('/api/payments/webhook' in spec.paths);

    const uiRes = await fetch(`${baseUrl}/docs/`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.match(uiHtml, /swagger-ui/i);
    assert.equal(uiRes.headers.get('x-frame-options'), null);

    const initRes = await fetch(`${baseUrl}/docs/swagger-ui-init.js`);
    assert.equal(initRes.status, 200);
    const initJs = await initRes.text();
    assert.match(initJs, /persistAuthorization/);
  });

  it('runs full order -> HMAC webhook -> status -> dispatch -> accept -> support -> SSE flow', async () => {
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    assert.equal(actorsRes.status, 200);
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ item_name: 'Margherita Pizza', quantity: 2, unit_price: 250 }],
      delivery_lat: 12.98,
      delivery_lng: 77.6,
    };

    const createRes1 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': 'idem-key-1',
      },
      body: JSON.stringify(orderPayload),
    });
    assert.equal(createRes1.status, 201);
    assert.equal(createRes1.headers.get('x-idempotency-replayed'), 'false');
    const order = (await createRes1.json()) as { id: string; status: string; total: number };
    assert.equal(order.status, 'PLACED');
    assert.equal(order.total, 500);

    // Same key + same payload replays 200
    const createRes2 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': 'idem-key-1',
      },
      body: JSON.stringify(orderPayload),
    });
    assert.equal(createRes2.status, 200);
    assert.equal(createRes2.headers.get('x-idempotency-replayed'), 'true');
    assert.equal(((await createRes2.json()) as { id: string }).id, order.id);

    // Same key + different payload rejects 409
    const mismatchRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': 'idem-key-1',
      },
      body: JSON.stringify({ ...orderPayload, notes: 'different' }),
    });
    assert.equal(mismatchRes.status, 409);

    // Cannot accept before payment succeeds
    const prematureAccept = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    assert.equal(prematureAccept.status, 409);

    // Forged webhook signature rejected
    const webhookBody = Buffer.from(
      JSON.stringify({
        id: 'evt_test_001',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 500 },
      }),
      'utf8'
    );
    const badSigRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': 't=1,v1=deadbeef' },
      body: webhookBody,
    });
    assert.equal(badSigRes.status, 401);

    // Valid webhook succeeds, duplicate replay is ignored
    const nowSec = Math.floor(Date.now() / 1000);
    const validSig = ctx.webhookVerifier.sign(nowSec, webhookBody);
    const payRes1 = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': validSig },
      body: webhookBody,
    });
    assert.equal(payRes1.status, 200);
    assert.equal(((await payRes1.json()) as { outcome: string }).outcome, 'SUCCEEDED');

    const payRes2 = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': validSig },
      body: webhookBody,
    });
    assert.equal(payRes2.status, 200);
    assert.equal(((await payRes2.json()) as { outcome: string }).outcome, 'IGNORED_DUPLICATE');

    // ACCEPTED -> READY
    const acceptStatusRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    assert.equal(acceptStatusRes.status, 200);

    const readyStatusRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'READY' }),
    });
    assert.equal(readyStatusRes.status, 200);

    // Dispatch and list offers
    await ctx.dispatchService.processPendingJobs();
    const offersRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    assert.equal(offersRes.status, 200);
    const offersBody = (await offersRes.json()) as {
      offers: Array<{ offer_id: string; order_id: string }>;
    };
    assert.equal(offersBody.offers.length, 1);
    assert.equal(offersBody.offers[0].order_id, order.id);

    // Parallel accept race: exactly one succeeds (200), duplicate loses (409)
    const offerId = offersBody.offers[0].offer_id;
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/riders/${rider.id}/offers/${offerId}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
      }),
      fetch(`${baseUrl}/api/riders/${rider.id}/offers/${offerId}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    // Location update
    const locRes = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rider.token}`,
      },
      body: JSON.stringify({ lat: 12.975, lng: 77.596 }),
    });
    assert.equal(locRes.status, 200);

    // Grounded support ask
    const supportRes = await fetch(`${baseUrl}/api/support/ask`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
      },
      body: JSON.stringify({ order_id: order.id, question: 'Where is my order?' }),
    });
    assert.equal(supportRes.status, 200);
    const supportBody = (await supportRes.json()) as { order_id: string; grounded_via: string };
    assert.equal(supportBody.order_id, order.id);
    assert.equal(supportBody.grounded_via, 'DETERMINISTIC_FALLBACK');

    // SSE tracking stream
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { Authorization: `Bearer ${customer.token}` },
      signal: controller.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /event: SNAPSHOT/);
    controller.abort();
  });

  it('expires unanswered offers and re-dispatches to the next rider', async () => {
    const baseCfg = loadConfig();
    const started = await startTestApp({
      dispatch: { ...baseCfg.dispatch, offerTtlSeconds: 1 },
    });
    try {
      const actorsRes = await fetch(`${started.baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 1,
        }),
      });
      const actors = (await actorsRes.json()) as {
        riders: Array<{ id: string; token: string }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };

      const orderRes = await fetch(`${started.baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${actors.customers[0].token}`,
          'Idempotency-Key': 'expiry-order-1',
        },
        body: JSON.stringify({
          restaurant_id: actors.restaurants[0].id,
          items: [{ item_name: 'Biryani', quantity: 1, unit_price: 300 }],
          delivery_lat: 12.98,
          delivery_lng: 77.6,
        }),
      });
      const order = (await orderRes.json()) as { id: string; total: number };
      const raw = Buffer.from(
        JSON.stringify({ id: 'evt_exp_1', type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } })
      );
      await fetch(`${started.baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': started.ctx.webhookVerifier.sign(Math.floor(Date.now() / 1000), raw) },
        body: raw,
      });
      await fetch(`${started.baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actors.restaurants[0].token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      await fetch(`${started.baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actors.restaurants[0].token}` },
        body: JSON.stringify({ status: 'READY' }),
      });

      const firstOffer = await started.ctx.dispatchService.dispatchOrder(order.id, Date.now());
      assert.ok(firstOffer);

      const futureMs = Date.now() + 2000;
      const expired = await started.ctx.dispatchService.expireDueOffers(futureMs);
      assert.equal(expired, 1);

      const secondOffer = await started.ctx.dispatchService.dispatchOrder(order.id, futureMs);
      assert.ok(secondOffer);
      assert.notEqual(secondOffer.riderId, firstOffer.riderId);
    } finally {
      await stopTestApp(started.ctx, started.server);
    }
  });

  it('returns 404 when EVAL_ENABLED is false and enforces rate limiting when enabled', async () => {
    const started = await startTestApp({
      eval: { enabled: false },
      rateLimit: { enabled: true, windowSeconds: 60, maxRequests: 2 },
    });
    try {
      const r1 = await fetch(`${started.baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9, lng: 77.6 } }),
      });
      assert.equal(r1.status, 404);

      const r2 = await fetch(`${started.baseUrl}/actuator/info`);
      assert.equal(r2.status, 200);

      const r3 = await fetch(`${started.baseUrl}/actuator/info`);
      assert.equal(r3.status, 429);

      // Health check stays exempt from rate limiting
      const health = await fetch(`${started.baseUrl}/actuator/health`);
      assert.equal(health.status, 200);
    } finally {
      await stopTestApp(started.ctx, started.server);
    }
  });
});
