import { Router } from 'express';
import { z } from 'zod';
import { ApiError } from '../../shared/errors.js';
import {
  isUuid,
  requireAuth,
  requireRole,
  type AuthedRequest,
  type JwtService,
} from '../../shared/security.js';
import { UserRole } from '../../shared/types.js';
import type { SupportService } from './support.service.js';

const askSchema = z.object({
  order_id: z.string().refine(isUuid, 'order_id must be a valid UUID'),
  question: z.string().trim().min(1).max(500),
});

export function createSupportRouter(
  supportService: SupportService,
  jwtService: JwtService
): Router {
  const router = Router();
  const auth = requireAuth(jwtService);

  router.post('/api/support/ask', auth, async (req: AuthedRequest, res, next) => {
    try {
      const parsed = askSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0]?.message);
      }
      const result = await supportService.ask(parsed.data.order_id, parsed.data.question, req.user!);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/api/admin/delays',
    auth,
    requireRole(UserRole.ADMIN),
    async (req: AuthedRequest, res, next) => {
      try {
        const orderIdRaw = req.query.order_id;
        let orderId: string | undefined;
        if (typeof orderIdRaw === 'string' && orderIdRaw.trim()) {
          if (!isUuid(orderIdRaw.trim())) {
            throw new ApiError('VALIDATION_ERROR', 'order_id must be a valid UUID');
          }
          orderId = orderIdRaw.trim();
        }
        res.json(await supportService.listDelays(orderId));
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/api/admin/metrics/summary',
    auth,
    requireRole(UserRole.ADMIN),
    async (_req, res, next) => {
      try {
        res.json(await supportService.getMetricsSummary());
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
