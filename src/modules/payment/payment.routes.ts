import { Router } from 'express';
import { ApiError } from '../../shared/errors.js';
import type { AuthedRequest } from '../../shared/security.js';
import type { PaymentWebhookService } from './payment.service.js';

export function createPaymentRouter(webhookService: PaymentWebhookService): Router {
  const router = Router();

  router.post('/api/payments/webhook', async (req: AuthedRequest, res, next) => {
    try {
      const rawBody = req.rawBody;
      if (!rawBody) {
        throw new ApiError('MALFORMED_REQUEST', 'Raw request body is required');
      }
      const signature = req.header('X-Signature');
      const result = await webhookService.processWebhook(signature, rawBody);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
