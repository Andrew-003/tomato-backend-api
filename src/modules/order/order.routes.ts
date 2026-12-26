import { Router } from 'express';
import { z } from 'zod';
import { ApiError } from '../../shared/errors.js';
import { isUuid, requireAuth, type AuthedRequest, type JwtService } from '../../shared/security.js';
import { OrderStatus } from '../../shared/types.js';
import type { TrackingService } from '../tracking/tracking.service.js';
import type { OrderService } from './order.service.js';

const createOrderSchema = z.object({
  restaurant_id: z.string().refine(isUuid, 'restaurant_id must be a valid UUID'),
  items: z
    .array(
      z.object({
        item_name: z.string().trim().min(1).max(200),
        quantity: z.number().int().min(1).max(100),
        unit_price: z.number().finite().min(0),
      })
    )
    .min(1),
  delivery_lat: z.number().finite().min(-90).max(90),
  delivery_lng: z.number().finite().min(-180).max(180),
  delivery_address: z.string().max(500).optional(),
  notes: z.string().max(1000).optional(),
  currency: z.string().min(3).max(10).optional(),
});

const updateStatusSchema = z.object({
  status: z.nativeEnum(OrderStatus),
  reason: z.string().max(500).optional(),
});

export function createOrderRouter(
  orderService: OrderService,
  trackingService: TrackingService,
  jwtService: JwtService
): Router {
  const router = Router();
  const auth = requireAuth(jwtService);

  router.post('/api/orders', auth, async (req: AuthedRequest, res, next) => {
    try {
      const idempotencyKey = req.header('Idempotency-Key');
      if (!idempotencyKey || !idempotencyKey.trim()) {
        throw new ApiError('IDEMPOTENCY_KEY_MISSING');
      }
      const parsed = createOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0]?.message);
      }
      const result = await orderService.createOrder(parsed.data, idempotencyKey, req.user!);
      res.setHeader('X-Idempotency-Replayed', String(result.replayed));
      res.status(result.replayed ? 200 : 201).json(result.response);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/orders/:id/status', auth, async (req: AuthedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      if (!isUuid(id)) {
        throw new ApiError('VALIDATION_ERROR', 'Order id must be a valid UUID');
      }
      const parsed = updateStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0]?.message);
      }
      const result = await orderService.transitionStatus(id, parsed.data, req.user!);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/orders/:id/track', async (req: AuthedRequest, res, next) => {
    try {
      let user = req.user;
      if (!user) {
        const authHeader = req.headers.authorization;
        let token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
        if (!token && typeof req.query.token === 'string') {
          token = req.query.token.trim();
        }
        if (!token) {
          throw new ApiError('UNAUTHORIZED', 'Missing Bearer token');
        }
        user = jwtService.verifyToken(token);
      }
      const id = String(req.params.id);
      if (!isUuid(id)) {
        throw new ApiError('VALIDATION_ERROR', 'Order id must be a valid UUID');
      }
      await trackingService.subscribe(id, user, res);
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/orders/:id', auth, async (req: AuthedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      if (!isUuid(id)) {
        throw new ApiError('VALIDATION_ERROR', 'Order id must be a valid UUID');
      }
      const result = await orderService.getOrder(id, req.user!);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/orders', auth, async (req: AuthedRequest, res, next) => {
    try {
      res.json(await orderService.listMyOrders(req.user!));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
