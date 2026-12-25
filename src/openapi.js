'use strict';

// OpenAPI 3 spec for the whole API. Served as JSON at /openapi.json and
// rendered as Swagger UI at /docs (see src/app.js).

const errorResponse = {
  description: 'Error in the standard format {"error":{"code":"...","message":"..."}}',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'email is required' },
            },
            required: ['code', 'message'],
          },
        },
      },
    },
  },
};

const idParam = {
  name: 'id', in: 'path', required: true,
  schema: { type: 'string', format: 'uuid' },
};

const bearer = [{ bearerAuth: [] }];

const spec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description: [
      'Food dispatch backend: customers order, restaurants accept and prepare, riders deliver.',
      '',
      '**Status machine:** `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (+ `CANCELLED`).',
      'Only single next steps are legal. The owning restaurant moves ACCEPTED (only after payment) and READY;',
      'the assigned rider moves PICKED_UP and DELIVERED. While READY and assigned an order keeps status READY with `rider_id` set.',
      '',
      '**Cancellation:** customer (owner) and restaurant (owner) may cancel from PLACED or ACCEPTED;',
      'an admin may also cancel from READY; nobody may cancel from PICKED_UP, DELIVERED or CANCELLED.',
      '',
      '**Errors:** every error uses `{"error":{"code":"...","message":"..."}}`.',
      '**Auth:** `Authorization: Bearer <token>` (SSE also accepts `?token=`).',
    ].join('\n\n'),
  },
  servers: [{ url: '/' }],
  tags: [
    { name: 'Auth' }, { name: 'Eval hooks' }, { name: 'Orders' },
    { name: 'Payments' }, { name: 'Riders & dispatch' }, { name: 'Tracking' },
    { name: 'Support' }, { name: 'Admin' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    parameters: {
      IdempotencyKey: {
        name: 'Idempotency-Key', in: 'header', required: false,
        schema: { type: 'string' },
        description: 'Retries with the same key (and customer) return the same single order.',
      },
      XSignature: {
        name: 'X-Signature', in: 'header', required: true,
        schema: { type: 'string' },
        description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
      },
    },
    schemas: {
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          total: { type: 'number', example: 500 },
          currency: { type: 'string', example: 'INR' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          assigned_rider_id: { type: 'string', format: 'uuid', nullable: true },
          payment_status: { type: 'string', enum: ['unpaid', 'paid', 'refunded'] },
          paid: { type: 'boolean' },
          items: { type: 'array', items: { type: 'object' } },
          delivery_lat: { type: 'number', nullable: true },
          delivery_lng: { type: 'number', nullable: true },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      Offer: {
        type: 'object',
        properties: {
          offer_id: { type: 'string', format: 'uuid' },
          order_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['pending', 'accepted', 'expired', 'declined', 'cancelled'] },
          expires_at: { type: 'string', format: 'date-time' },
        },
      },
      GeoPoint: {
        type: 'object',
        properties: {
          lat: { type: 'number', example: 12.9716 },
          lng: { type: 'number', example: 77.5946 },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Orders'], summary: 'Health check',
        responses: { '200': { description: '{"ok":true}' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'], summary: 'Register a user (customer, restaurant, rider or admin)',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object', properties: {
            email: { type: 'string', format: 'email' },
            phone: { type: 'string' },
            password: { type: 'string', minLength: 4 },
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'], default: 'customer' },
            name: { type: 'string' },
            capacity: { type: 'integer', description: 'Riders: max concurrent orders.' },
            lat: { type: 'number' }, lng: { type: 'number' },
          }, required: ['password'] } } },
        },
        responses: { '201': { description: 'User plus JWT token' }, '400': errorResponse, '409': errorResponse },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'], summary: 'Log in, returns a JWT',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
          email: { type: 'string' }, phone: { type: 'string' }, password: { type: 'string' },
        }, required: ['password'] } } } },
        responses: { '200': { description: 'User plus JWT token' }, '401': errorResponse },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'], summary: 'Current user from the token', security: bearer,
        responses: { '200': { description: 'Current user' }, '401': errorResponse },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval hooks'], summary: 'TEST ONLY: bulk-create actors (requires ENABLE_EVAL_HOOKS=true, else 404)',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
          riders: { type: 'integer', example: 2 },
          restaurants: { type: 'integer', example: 1 },
          customers: { type: 'integer', example: 1 },
          near: { $ref: '#/components/schemas/GeoPoint' },
          rider_capacity: { type: 'integer', default: 2 },
        } } } } },
        responses: {
          '201': { description: '{"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}' },
          '400': errorResponse, '404': errorResponse,
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'], summary: 'Create an order (customer). Idempotent with Idempotency-Key.',
        security: bearer,
        parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: { type: 'array', items: { type: 'object', properties: {
            name: { type: 'string' }, price: { type: 'number' }, qty: { type: 'number', default: 1 },
          } } },
          total: { type: 'number', description: 'Explicit total; otherwise computed from items.' },
          delivery_lat: { type: 'number' }, delivery_lng: { type: 'number' },
          delivery_address: { type: 'string' },
        }, required: ['restaurant_id'] } } } },
        responses: {
          '201': { description: 'The order (one per Idempotency-Key, even under parallel retries)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '400': errorResponse, '401': errorResponse, '403': errorResponse, '404': errorResponse,
        },
      },
      get: {
        tags: ['Orders'], summary: 'List orders visible to the caller', security: bearer,
        parameters: [{ name: 'status', in: 'query', schema: { type: 'string' } }],
        responses: { '200': { description: '{"orders":[...]}' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'], summary: 'Get one order (owner customer/restaurant, assigned rider, or admin)',
        security: bearer, parameters: [idParam],
        responses: {
          '200': { description: 'Order', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '403': errorResponse, '404': errorResponse,
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'], summary: 'Move order status (single legal step) or cancel it',
        security: bearer, parameters: [idParam],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          reason: { type: 'string', description: 'Cancellation reason.' },
        }, required: ['status'] } } } },
        responses: {
          '200': { description: 'Updated order', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '400': errorResponse, '402': { description: 'PAYMENT_REQUIRED: restaurant cannot accept an unpaid order' },
          '403': errorResponse, '404': errorResponse, '409': errorResponse,
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'], summary: 'Payment provider webhook (HMAC-verified, exactly-once per event id)',
        parameters: [{ $ref: '#/components/parameters/XSignature' }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
          id: { type: 'string', example: 'evt_1' },
          type: { type: 'string', example: 'payment.succeeded' },
          data: { type: 'object', properties: {
            order_id: { type: 'string', format: 'uuid' }, amount: { type: 'number' },
          } },
        }, required: ['id', 'type', 'data'] } } } },
        responses: {
          '200': { description: '{"received":true,"duplicate":false,"payment_status":"paid"} (replays: duplicate:true)' },
          '401': errorResponse, '404': errorResponse, '422': errorResponse,
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders & dispatch'], summary: 'Update rider location (self or admin). Silent 60s = offline.',
        security: bearer, parameters: [idParam],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/GeoPoint' } } } },
        responses: { '200': { description: '{"rider_id","lat","lng","online":true,...}' }, '403': errorResponse },
      },
      get: {
        tags: ['Riders & dispatch'], summary: 'Get rider location + online flag (self or admin)',
        security: bearer, parameters: [idParam],
        responses: { '200': { description: 'Location and online status' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders & dispatch'], summary: 'Live offers for a rider (self)',
        security: bearer, parameters: [idParam],
        responses: { '200': { description: '{"offers":[{"offer_id","order_id"}]}', content: { 'application/json': { schema: { type: 'object', properties: { offers: { type: 'array', items: { $ref: '#/components/schemas/Offer' } } } } } } } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders & dispatch'], summary: 'Accept an offer (one transaction: never two riders per order, never over capacity)',
        security: bearer,
        parameters: [idParam, { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': { description: 'The assigned order' },
          '403': errorResponse, '404': errorResponse, '409': errorResponse,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/decline': {
      post: {
        tags: ['Riders & dispatch'], summary: 'Decline an offer; dispatch moves to the next rider',
        security: bearer,
        parameters: [idParam, { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: '{"offer_id","order_id","status":"declined"}' }, '409': errorResponse },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'], summary: 'SSE live tracking: status, rider location, updating ETA',
        security: bearer, parameters: [idParam],
        responses: {
          '200': {
            description: 'text/event-stream of JSON snapshots: {"status","rider_location":{"lat","lng"},"eta_seconds",...}',
            content: { 'text/event-stream': { schema: { type: 'object', properties: {
              status: { type: 'string' },
              rider_location: { $ref: '#/components/schemas/GeoPoint' },
              eta_seconds: { type: 'number', nullable: true },
            } } } },
          },
          '403': errorResponse, '404': errorResponse,
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'], summary: 'Ask about the caller\'s order. LLM uses read-only tools on real order data; never invents a status.',
        security: bearer,
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
          question: { type: 'string', example: 'where is my order?' },
          order_id: { type: 'string', format: 'uuid' },
        }, required: ['question'] } } } },
        responses: {
          '200': { description: '{"answer","order_id","status","delay":{"reason",...},"tools_used":[...]}' },
          '400': errorResponse, '403': errorResponse, '404': errorResponse,
        },
      },
    },
    '/api/admin/delays': {
      get: {
        tags: ['Admin'], summary: 'Ops: stuck orders with delay classification reasons',
        security: bearer,
        responses: { '200': { description: '{"delays":[...],"count":n}' }, '403': errorResponse },
      },
    },
  },
};

module.exports = spec;
