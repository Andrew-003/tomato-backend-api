import { Router } from 'express';
import { z } from 'zod';
import { ApiError } from '../../shared/errors.js';
import { isUuid, requireAuth, type AuthedRequest, type JwtService } from '../../shared/security.js';
import type { DispatchService } from '../dispatch/dispatch.service.js';
import type { RiderLocationService } from './rider.service.js';

const locationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export function createRiderRouter(
  riderLocationService: RiderLocationService,
  dispatchService: DispatchService,
  jwtService: JwtService
): Router {
  const router = Router();
  const auth = requireAuth(jwtService);

  router.post('/api/riders/:id/location', auth, async (req: AuthedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      if (!isUuid(id)) {
        throw new ApiError('VALIDATION_ERROR', 'Rider id must be a valid UUID');
      }
      const parsed = locationSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('INVALID_COORDINATES', parsed.error.issues[0]?.message);
      }
      const result = await riderLocationService.recordPing(id, parsed.data.lat, parsed.data.lng, req.user!);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/riders/:id/offers', auth, async (req: AuthedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      if (!isUuid(id)) {
        throw new ApiError('VALIDATION_ERROR', 'Rider id must be a valid UUID');
      }
      res.json(await dispatchService.getValidOffersForRider(id, req.user!));
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/riders/:id/offers/:offerId/accept', auth, async (req: AuthedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const offerId = String(req.params.offerId);
      if (!isUuid(id) || !isUuid(offerId)) {
        throw new ApiError('VALIDATION_ERROR', 'Rider id and offer id must be valid UUIDs');
      }
      res.json(await dispatchService.acceptOffer(id, offerId, req.user!));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
