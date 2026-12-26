export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description: [
      'Food-delivery dispatch, HMAC payment webhooks, grounded AI support, and SSE live tracking backend.',
      '',
      '**Quick interactive flow:**',
      '1. `POST /api/eval/actors` → create a customer, restaurant, and rider with JWT tokens.',
      '2. Click **Authorize** (top right) and paste the **customer** `token` (without `Bearer `).',
      '3. `POST /api/orders` with header `Idempotency-Key` and the restaurant ID.',
      '4. `POST /api/payments/webhook` with `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw-body>")>`.',
      '5. Authorize as **restaurant** → `POST /api/orders/{id}/status` (`ACCEPTED` → `READY`).',
      '6. Authorize as **rider** → `GET /api/riders/{id}/offers` → `POST /api/riders/{id}/offers/{offerId}/accept`.',
      '7. Authorize as **customer** → `GET /api/orders/{id}/track` (SSE) or `POST /api/support/ask`.',
    ].join('\n'),
  },
  servers: [{ url: '/', description: 'Current Server' }],
  tags: [
    { name: 'Health & Info', description: 'Readiness, runtime metadata, and operational counters' },
    { name: 'Authentication', description: 'Register, login, and inspect current JWT actor' },
    { name: 'Evaluation Hook', description: 'Test actor seeding (gated by EVAL_ENABLED)' },
    { name: 'Orders', description: 'Idempotent order creation, state machine transitions, and lookup' },
    { name: 'Live Tracking', description: 'Server-Sent Events (SSE) real-time status & ETA stream' },
    { name: 'Payments', description: 'HMAC-SHA256 signed payment webhooks with replay protection' },
    { name: 'Riders', description: 'High-frequency rider GPS location pings' },
    { name: 'Rider Offers', description: 'Pending offers and atomic offer acceptance' },
    { name: 'AI Support', description: 'Grounded order Q&A via tool calls and deterministic fallback' },
    { name: 'Operations (ADMIN)', description: 'Delay classifications and live metrics summary' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Paste JWT token from /api/auth/login or /api/eval/actors (without the "Bearer " prefix).',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          timestamp: { type: 'string', format: 'date-time' },
          status: { type: 'integer', example: 400 },
          error: { type: 'string', example: 'BAD_REQUEST' },
          code: { type: 'string', example: 'VALIDATION_ERROR' },
          message: { type: 'string' },
          path: { type: 'string' },
        },
      },
      AuthResponse: {
        type: 'object',
        properties: {
          token: { type: 'string' },
          tokenType: { type: 'string', example: 'Bearer' },
          expiresInSeconds: { type: 'integer', example: 86400 },
          userId: { type: 'string', format: 'uuid' },
          actorId: { type: 'string', format: 'uuid' },
          email: { type: 'string', format: 'email' },
          role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] },
        },
      },
      OrderItemInput: {
        type: 'object',
        required: ['item_name', 'quantity', 'unit_price'],
        properties: {
          item_name: { type: 'string', example: 'Margherita Pizza' },
          quantity: { type: 'integer', minimum: 1, maximum: 100, example: 2 },
          unit_price: { type: 'number', minimum: 0, example: 250 },
        },
      },
      OrderResponse: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          assigned_rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
          total: { type: 'number', example: 500 },
          total_amount: { type: 'number', example: 500 },
          currency: { type: 'string', example: 'INR' },
          delivery_lat: { type: 'number', example: 12.98 },
          delivery_lng: { type: 'number', example: 77.6 },
          delivery_address: { type: 'string', nullable: true },
          notes: { type: 'string', nullable: true },
          items: { type: 'array', items: { type: 'object' } },
          placed_at: { type: 'string', format: 'date-time' },
          accepted_at: { type: 'string', format: 'date-time', nullable: true },
          ready_at: { type: 'string', format: 'date-time', nullable: true },
          picked_up_at: { type: 'string', format: 'date-time', nullable: true },
          delivered_at: { type: 'string', format: 'date-time', nullable: true },
          cancelled_at: { type: 'string', format: 'date-time', nullable: true },
          estimated_ready_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      RiderOffersResponse: {
        type: 'object',
        properties: {
          offers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                offer_id: { type: 'string', format: 'uuid' },
                order_id: { type: 'string', format: 'uuid' },
              },
            },
          },
        },
      },
      SupportAskResponse: {
        type: 'object',
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          answer: { type: 'string' },
          delay_reason: {
            type: 'string',
            enum: [
              'RESTAURANT_PREPARATION_DELAY',
              'RIDER_UNAVAILABLE',
              'HIGH_DEMAND',
              'PAYMENT_DELAY',
              'LOCATION_DELAY',
              'UNKNOWN',
            ],
          },
          grounded_via: { type: 'string', enum: ['GEMINI_TOOL_CALLING', 'DETERMINISTIC_FALLBACK'] },
          tools_used: { type: 'array', items: { type: 'string' } },
          facts: { type: 'object' },
        },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/actuator/health': {
      get: {
        tags: ['Health & Info'],
        summary: 'Health & readiness check (db, redis, dispatch, tracking)',
        security: [],
        responses: {
          '200': { description: 'Service UP or DEGRADED (Redis down)' },
          '503': { description: 'Service DOWN (PostgreSQL unavailable)' },
        },
      },
    },
    '/actuator/info': {
      get: {
        tags: ['Health & Info'],
        summary: 'Service runtime metadata',
        security: [],
        responses: { '200': { description: 'Runtime info' } },
      },
    },
    '/actuator/metrics': {
      get: {
        tags: ['Health & Info'],
        summary: 'Operational counters and memory usage',
        security: [],
        responses: { '200': { description: 'Metrics snapshot' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Authentication'],
        summary: 'Register a customer, restaurant, or rider account',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'fullName', 'role'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  fullName: { type: 'string' },
                  role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER'] },
                  latitude: { type: 'number', minimum: -90, maximum: 90 },
                  longitude: { type: 'number', minimum: -180, maximum: 180 },
                  address: { type: 'string' },
                  riderCapacity: { type: 'integer', minimum: 1, maximum: 10 },
                },
              },
              example: {
                email: 'customer1@example.com',
                password: 'password123',
                fullName: 'Ada Customer',
                role: 'CUSTOMER',
                latitude: 12.9716,
                longitude: 77.5946,
              },
            },
          },
        },
        responses: {
          '201': { description: 'Account created', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } } },
          '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
          '409': { description: 'Email already exists', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Authentication'],
        summary: 'Authenticate and obtain a JWT access token',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
              example: {
                email: 'customer1@example.com',
                password: 'password123',
              },
            },
          },
        },
        responses: {
          '200': { description: 'Authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } } },
          '401': { description: 'Invalid credentials', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Authentication'],
        summary: 'Inspect the authenticated actor identity and role',
        responses: {
          '200': { description: 'Current actor' },
          '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation Hook'],
        summary: 'Create test riders, restaurants, and customers with JWT tokens (EVAL_ENABLED=true)',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['riders', 'restaurants', 'customers', 'near'],
                properties: {
                  riders: { type: 'integer', minimum: 0, maximum: 500 },
                  restaurants: { type: 'integer', minimum: 0, maximum: 100 },
                  customers: { type: 'integer', minimum: 0, maximum: 500 },
                  near: {
                    type: 'object',
                    required: ['lat', 'lng'],
                    properties: {
                      lat: { type: 'number', minimum: -90, maximum: 90 },
                      lng: { type: 'number', minimum: -180, maximum: 180 },
                    },
                  },
                  rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
                  seed_key: { type: 'string' },
                  force: { type: 'boolean' },
                },
              },
              example: {
                riders: 2,
                restaurants: 1,
                customers: 1,
                near: { lat: 12.9716, lng: 77.5946 },
                rider_capacity: 2,
              },
            },
          },
        },
        responses: {
          '200': { description: 'Actors created with valid Bearer JWT tokens' },
          '404': { description: 'Endpoint disabled (EVAL_ENABLED=false)' },
        },
      },
    },
    '/api/orders': {
      get: {
        tags: ['Orders'],
        summary: 'List orders belonging to the authenticated actor',
        responses: {
          '200': { description: 'Order list', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/OrderResponse' } } } } },
          '401': { description: 'Unauthorized' },
        },
      },
      post: {
        tags: ['Orders'],
        summary: 'Create an order idempotently using Idempotency-Key header',
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 'order-demo-001' },
            description: 'Unique key per customer order attempt. Same key + same body replays 200; different body returns 409.',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items', 'delivery_lat', 'delivery_lng'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  items: { type: 'array', items: { $ref: '#/components/schemas/OrderItemInput' } },
                  delivery_lat: { type: 'number', minimum: -90, maximum: 90 },
                  delivery_lng: { type: 'number', minimum: -180, maximum: 180 },
                  delivery_address: { type: 'string' },
                  notes: { type: 'string' },
                  currency: { type: 'string', example: 'INR' },
                },
              },
              example: {
                restaurant_id: '00000000-0000-0000-0000-000000000001',
                items: [{ item_name: 'Margherita Pizza', quantity: 2, unit_price: 250 }],
                delivery_lat: 12.98,
                delivery_lng: 77.6,
                delivery_address: '100 MG Road',
                currency: 'INR',
              },
            },
          },
        },
        responses: {
          '201': { description: 'Created', content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } } },
          '200': { description: 'Idempotent replay', content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } } },
          '400': { description: 'Missing Idempotency-Key or invalid payload' },
          '409': { description: 'Idempotency-Key reused with different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Fetch a single order (ownership verified)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': { description: 'Order details', content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } } },
          '403': { description: 'Forbidden' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status according to the state machine',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
              example: { status: 'ACCEPTED' },
            },
          },
        },
        responses: {
          '200': { description: 'Status updated', content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } } },
          '403': { description: 'Role or ownership not permitted' },
          '409': { description: 'Illegal transition or payment required before ACCEPTED' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Live Tracking'],
        summary: 'Subscribe to live SSE updates for an order (customer owner or admin)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'text/event-stream emitting SNAPSHOT, PAYMENT_SUCCEEDED, ORDER_*, RIDER_ASSIGNED, RIDER_LOCATION',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
          '403': { description: 'Forbidden' },
          '503': { description: 'Max SSE stream capacity reached' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Process HMAC-SHA256 signed payment webhook using exact raw body',
        security: [],
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1735200000,v1=<hex-hmac-sha256>' },
            description: 'Format: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw-body>")>',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_demo_001' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'], example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number', example: 500 },
                    },
                  },
                },
              },
              example: {
                id: 'evt_demo_001',
                type: 'payment.succeeded',
                data: {
                  order_id: '00000000-0000-0000-0000-000000000001',
                  amount: 500,
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Processed or duplicate ignored (IGNORED_DUPLICATE)' },
          '400': { description: 'Malformed JSON or payment amount mismatch' },
          '401': { description: 'Invalid, missing, or expired X-Signature' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update rider GPS coordinates (silent >60s goes offline)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', minimum: -90, maximum: 90, example: 12.975 },
                  lng: { type: 'number', minimum: -180, maximum: 180, example: 77.596 },
                },
              },
              example: { lat: 12.975, lng: 77.596 },
            },
          },
        },
        responses: {
          '200': { description: 'Location updated' },
          '400': { description: 'Invalid coordinates' },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Rider Offers'],
        summary: 'List active pending, non-expired offers for a rider',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': { description: 'Pending offers', content: { 'application/json': { schema: { $ref: '#/components/schemas/RiderOffersResponse' } } } },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Rider Offers'],
        summary: 'Atomically accept a pending offer and assign the order',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '403': { description: 'Forbidden' },
          '409': { description: 'Offer expired, already accepted, order assigned, or rider capacity exceeded' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        summary: 'Ask a grounded question about your order (tool calls + deterministic fallback)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', minLength: 1, maxLength: 500 },
                },
              },
              example: {
                order_id: '00000000-0000-0000-0000-000000000001',
                question: 'Where is my order and why is it late?',
              },
            },
          },
        },
        responses: {
          '200': { description: 'Grounded answer', content: { 'application/json': { schema: { $ref: '#/components/schemas/SupportAskResponse' } } } },
          '403': { description: 'Forbidden' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/admin/delays': {
      get: {
        tags: ['Operations (ADMIN)'],
        summary: 'List classified delay records (ADMIN only)',
        parameters: [
          { name: 'order_id', in: 'query', required: false, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Delay records' },
          '403': { description: 'Admin role required' },
        },
      },
    },
    '/api/admin/metrics/summary': {
      get: {
        tags: ['Operations (ADMIN)'],
        summary: 'Live operational metrics summary (ADMIN only)',
        responses: {
          '200': { description: 'Metrics summary' },
          '403': { description: 'Admin role required' },
        },
      },
    },
  },
};
