import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { ApiError } from './errors.js';
import type { AuthenticatedUser, UserRole } from './types.js';

export interface AuthedRequest extends Request {
  user?: AuthenticatedUser;
  rawBody?: Buffer;
}

export class JwtService {
  constructor(
    private readonly secret: string,
    private readonly expirationSeconds: number,
    private readonly issuer: string
  ) {}

  generateToken(user: AuthenticatedUser): string {
    return jwt.sign(
      {
        sub: user.userId,
        actorId: user.actorId,
        email: user.email,
        role: user.role,
      },
      this.secret,
      {
        issuer: this.issuer,
        expiresIn: this.expirationSeconds,
      }
    );
  }

  verifyToken(token: string): AuthenticatedUser {
    try {
      const payload = jwt.verify(token, this.secret, { issuer: this.issuer }) as jwt.JwtPayload;
      if (!payload.sub || !payload.actorId || !payload.email || !payload.role) {
        throw new ApiError('UNAUTHORIZED', 'Invalid token claims');
      }
      return {
        userId: String(payload.sub),
        actorId: String(payload.actorId),
        email: String(payload.email),
        role: String(payload.role) as UserRole,
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError('UNAUTHORIZED', 'Invalid or expired authentication token');
    }
  }

  getExpirationSeconds(): number {
    return this.expirationSeconds;
  }
}

export function requireAuth(jwtService: JwtService) {
  return (req: AuthedRequest, _res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      next(new ApiError('UNAUTHORIZED', 'Missing Bearer token'));
      return;
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      next(new ApiError('UNAUTHORIZED', 'Empty Bearer token'));
      return;
    }
    try {
      req.user = jwtService.verifyToken(token);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(...roles: UserRole[]) {
  const allowed = new Set(roles);
  return (req: AuthedRequest, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new ApiError('UNAUTHORIZED'));
      return;
    }
    if (!allowed.has(req.user.role)) {
      next(new ApiError('FORBIDDEN', 'Insufficient role permissions'));
      return;
    }
    next();
  };
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export class WebhookSignatureVerifier {
  constructor(
    private readonly secret: string,
    private readonly toleranceSeconds: number
  ) {
    if (!secret.trim()) {
      throw new Error('PAYMENT_WEBHOOK_SECRET must be configured');
    }
  }

  verify(signatureHeader: string | undefined, rawBody: Buffer): void {
    if (!signatureHeader || !signatureHeader.trim()) {
      throw new ApiError('INVALID_WEBHOOK_SIGNATURE', 'Missing X-Signature header');
    }

    let timestampPart: string | undefined;
    let signatureHex: string | undefined;

    for (const token of signatureHeader.split(',')) {
      const trimmed = token.trim();
      if (trimmed.startsWith('t=')) {
        timestampPart = trimmed.slice(2).trim();
      } else if (trimmed.startsWith('v1=')) {
        signatureHex = trimmed.slice(3).trim();
      }
    }

    if (!timestampPart || !signatureHex) {
      throw new ApiError('INVALID_WEBHOOK_SIGNATURE', 'Malformed X-Signature header');
    }

    if (!/^\d+$/.test(timestampPart)) {
      throw new ApiError('INVALID_WEBHOOK_SIGNATURE', 'Invalid timestamp in X-Signature header');
    }

    const timestampSeconds = Number.parseInt(timestampPart, 10);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestampSeconds) > this.toleranceSeconds) {
      throw new ApiError('WEBHOOK_TIMESTAMP_EXPIRED');
    }

    if (!/^[0-9a-f]+$/i.test(signatureHex) || signatureHex.length % 2 !== 0) {
      throw new ApiError('INVALID_WEBHOOK_SIGNATURE', 'Invalid hex digest in X-Signature header');
    }

    const provided = Buffer.from(signatureHex, 'hex');
    const expected = this.computeHmac(timestampPart, rawBody);

    if (provided.length !== expected.length || !crypto.timingSafeEqual(expected, provided)) {
      throw new ApiError('INVALID_WEBHOOK_SIGNATURE', 'Webhook signature verification failed');
    }
  }

  computeHmac(timestampSeconds: string, rawBody: Buffer): Buffer {
    return crypto
      .createHmac('sha256', this.secret)
      .update(timestampSeconds, 'utf8')
      .update('.')
      .update(rawBody)
      .digest();
  }

  sign(timestampSeconds: number, rawBody: Buffer): string {
    const ts = String(timestampSeconds);
    const hex = this.computeHmac(ts, rawBody).toString('hex');
    return `t=${ts},v1=${hex}`;
  }
}
