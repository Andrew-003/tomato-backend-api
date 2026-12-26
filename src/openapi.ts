export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Lightweight Node.js TypeScript backend for food-delivery dispatch and live SSE tracking. Zero external database/Redis boot blockers (in-memory atomic store).',
  },
  servers: [{ url: '/', description: 'Current Server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/actuator/health': {
      get: { summary: 'Health & readiness check', security: [], responses: { '200': { description: 'OK' } } },
    },
    '/actuator/info': {
      get: { summary: 'Service metadata', security: [], responses: { '200': { description: 'OK' } } },
    },
    '/actuator/metrics': {
      get: { summary: 'Operational counters', security: [], responses: { '200': { description: 'OK' } } },
    },
    '/api/auth/register': {
      post: { summary: 'Register customer, restaurant, or rider', security: [], responses: { '201': { description: 'Created' } } },
    },
    '/api/auth/login': {
      post: { summary: 'Login and obtain JWT token', security: [], responses: { '200': { description: 'OK' } } },
    },
    '/api/auth/me': {
      get: { summary: 'Inspect authenticated actor', responses: { '200': { description: 'OK' } } },
    },
    '/api/eval/actors': {
      post: { summary: 'Generate test actors (gated by EVAL_ENABLED)', security: [], responses: { '200': { description: 'OK' }, '404': { description: 'Disabled' } } },
    },
    '/api/orders': {
      get: { summary: 'List orders for authenticated actor', responses: { '200': { description: 'OK' } } },
      post: {
        summary: 'Create an order idempotently (requires Idempotency-Key)',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        responses: { '201': { description: 'Created' }, '200': { description: 'Replayed' } },
      },
    },
    '/api/orders/{id}': {
      get: { summary: 'Get order by ID', responses: { '200': { description: 'OK' } } },
    },
    '/api/orders/{id}/status': {
      post: { summary: 'Transition order status', responses: { '200': { description: 'OK' } } },
    },
    '/api/orders/{id}/track': {
      get: { summary: 'SSE live tracking stream', responses: { '200': { description: 'text/event-stream' } } },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Process HMAC-SHA256 signed payment webhook',
        security: [],
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'OK' }, '401': { description: 'Invalid signature' } },
      },
    },
    '/api/riders/{id}/location': {
      post: { summary: 'Update rider GPS coordinates', responses: { '200': { description: 'OK' } } },
    },
    '/api/riders/{id}/offers': {
      get: { summary: 'List active pending offers for a rider', responses: { '200': { description: 'OK' } } },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: { summary: 'Atomically accept a pending offer', responses: { '200': { description: 'OK' } } },
    },
    '/api/support/ask': {
      post: { summary: 'Ask grounded order support question', responses: { '200': { description: 'OK' } } },
    },
    '/api/admin/delays': {
      get: { summary: 'List classified delay records (ADMIN)', responses: { '200': { description: 'OK' } } },
    },
    '/api/admin/metrics/summary': {
      get: { summary: 'Operational summary metrics (ADMIN)', responses: { '200': { description: 'OK' } } },
    },
  },
};

export function renderDocsHtml(): string {
  const rows = Object.entries(openApiSpec.paths)
    .flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, op]) => {
        const badgeColor =
          method === 'get' ? '#0f766e' : method === 'post' ? '#1d4ed8' : '#475569';
        return `<tr>
          <td><span style="display:inline-block;padding:2px 8px;border-radius:4px;background:${badgeColor};color:#fff;font-size:12px;font-weight:700;text-transform:uppercase">${method}</span></td>
          <td><code>${path}</code></td>
          <td>${op.summary}</td>
        </tr>`;
      })
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Tomato Live API</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:960px;margin:0 auto;padding:32px 20px;background:#f8fafc;color:#0f172a;line-height:1.5}
    h1{margin:0 0 6px;font-size:28px}
    .sub{color:#475569;margin:0 0 24px}
    .bar{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:24px}
    .bar a{padding:8px 14px;background:#0f172a;color:#fff;text-decoration:none;border-radius:6px;font-size:14px}
    .bar a.alt{background:#e2e8f0;color:#0f172a}
    table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden}
    th,td{text-align:left;padding:10px 14px;border-bottom:1px solid #e2e8f0;font-size:14px}
    th{background:#f1f5f9;font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#475569}
    code{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:13px}
    pre{background:#0f172a;color:#e2e8f0;padding:14px;border-radius:8px;overflow:auto;font-size:13px}
  </style>
</head>
<body>
  <h1>Tomato Live API</h1>
  <p class="sub">Lightweight Node.js TypeScript backend for food-delivery dispatch, HMAC webhooks, and SSE live tracking.</p>
  <div class="bar">
    <a href="/v3/api-docs">OpenAPI JSON</a>
    <a class="alt" href="/actuator/health">Health</a>
    <a class="alt" href="/actuator/metrics">Metrics</a>
    <a class="alt" href="/actuator/info">Info</a>
  </div>
  <table>
    <thead><tr><th>Method</th><th>Path</th><th>Description</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <h2 style="margin-top:28px;font-size:18px">Quick Test Flow</h2>
  <pre>POST /api/eval/actors -> POST /api/orders (Idempotency-Key) -> POST /api/payments/webhook (X-Signature)
-> POST /api/orders/{id}/status (ACCEPTED -> READY) -> GET /api/riders/{id}/offers
-> POST /api/riders/{id}/offers/{offerId}/accept -> GET /api/orders/{id}/track (SSE)</pre>
</body>
</html>`;
}
