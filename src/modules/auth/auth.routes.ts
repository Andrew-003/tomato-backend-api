import { Router } from 'express';
import { z } from 'zod';
import { ApiError } from '../../shared/errors.js';
import type { AuthedRequest, JwtService } from '../../shared/security.js';
import { requireAuth } from '../../shared/security.js';
import { UserRole } from '../../shared/types.js';
import type { AuthService } from './auth.service.js';

const registerSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(128),
  fullName: z.string().trim().min(1).max(200),
  role: z.nativeEnum(UserRole),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  address: z.string().max(500).optional(),
  riderCapacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(100),
  customers: z.number().int().min(0).max(500),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).optional(),
  seed_key: z.string().max(200).optional(),
  force: z.boolean().optional(),
});

export function createAuthRouter(authService: AuthService, jwtService: JwtService): Router {
  const router = Router();

  router.post('/api/auth/register', async (req, res, next) => {
    try {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0]?.message);
      }
      const result = await authService.register(parsed.data);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/auth/login', async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0]?.message);
      }
      const result = await authService.login(parsed.data.email, parsed.data.password);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/auth/me', requireAuth(jwtService), (req: AuthedRequest, res) => {
    res.json(req.user);
  });

  router.post('/api/eval/actors', async (req, res, next) => {
    try {
      const parsed = evalActorsSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0]?.message);
      }
      const result = await authService.generateEvalActors(parsed.data);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
