import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { AppConfig } from '../../shared/config.js';
import { withTx, type PgPool } from '../../shared/db.js';
import { ApiError } from '../../shared/errors.js';
import type { JwtService } from '../../shared/security.js';
import type { InMemoryStore } from '../../shared/store.js';
import { UserRole, type AuthenticatedUser, type UserEntity } from '../../shared/types.js';
import type { RiderLocationService } from '../rider/rider.service.js';

export interface AuthResponse {
  token: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  userId: string;
  actorId: string;
  email: string;
  role: UserRole;
}

export interface RegisterInput {
  email: string;
  password: string;
  fullName: string;
  role: UserRole;
  latitude?: number;
  longitude?: number;
  address?: string;
  riderCapacity?: number;
}

export interface EvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity?: number;
  seed_key?: string;
  force?: boolean;
}

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export class AuthService {
  constructor(
    private readonly store: InMemoryStore,
    private readonly jwtService: JwtService,
    private readonly config: AppConfig,
    private readonly riderLocationService: RiderLocationService,
    private readonly pool: PgPool | null
  ) {}

  public async bootstrapAdmin(): Promise<void> {
    const email = this.config.admin.email.toLowerCase();
    const password = this.config.admin.password;
    if (!email || !password) return;

    const passwordHash = await bcrypt.hash(password, 10);
    const userId = crypto.randomUUID();
    const now = new Date().toISOString();

    if (this.pool) {
      await this.pool.query(
        `INSERT INTO users (id, actor_id, email, password_hash, role, full_name, created_at)
         VALUES ($1, $1, $2, $3, $4, 'System Admin', $5)
         ON CONFLICT (email) DO NOTHING`,
        [userId, email, passwordHash, UserRole.ADMIN, now]
      );
      console.info('[tomato-live] Admin bootstrap verified in PostgreSQL');
      return;
    }

    if (this.store.usersByEmail.has(email)) return;
    this.store.users.set(userId, {
      id: userId,
      actorId: userId,
      email,
      passwordHash,
      role: UserRole.ADMIN,
      fullName: 'System Admin',
      createdAt: now,
    });
    this.store.usersByEmail.set(email, userId);
    console.info('[tomato-live] Bootstrapped admin user idempotently');
  }

  public async register(input: RegisterInput): Promise<AuthResponse> {
    if (input.role === UserRole.ADMIN) {
      throw new ApiError('FORBIDDEN', 'Admin accounts cannot be self-registered');
    }
    const email = input.email.trim().toLowerCase();
    const userId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    const now = new Date().toISOString();
    const passwordHash = await bcrypt.hash(input.password, 10);

    if (this.pool) {
      try {
        await withTx(this.pool, async (client) => {
          await client.query(
            `INSERT INTO users (id, actor_id, email, password_hash, role, full_name, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [userId, actorId, email, passwordHash, input.role, input.fullName.trim(), now]
          );

          if (input.role === UserRole.CUSTOMER) {
            await client.query(
              `INSERT INTO customers (id, user_id, full_name, latitude, longitude, created_at)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [actorId, userId, input.fullName.trim(), input.latitude ?? null, input.longitude ?? null, now]
            );
          } else if (input.role === UserRole.RESTAURANT) {
            await client.query(
              `INSERT INTO restaurants (id, user_id, name, address, latitude, longitude, avg_prep_mins, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, 15, $7)`,
              [
                actorId,
                userId,
                input.fullName.trim(),
                input.address?.trim() || 'Default Address',
                input.latitude ?? 12.9716,
                input.longitude ?? 77.5946,
                now,
              ]
            );
          } else if (input.role === UserRole.RIDER) {
            const hasCoords = input.latitude !== undefined && input.longitude !== undefined;
            await client.query(
              `INSERT INTO riders (id, user_id, full_name, max_capacity, available, last_known_lat, last_known_lng, last_seen_at, created_at)
               VALUES ($1, $2, $3, $4, TRUE, $5, $6, $7, $8)`,
              [
                actorId,
                userId,
                input.fullName.trim(),
                input.riderCapacity ?? 2,
                input.latitude ?? null,
                input.longitude ?? null,
                hasCoords ? now : null,
                now,
              ]
            );
          }
        });
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new ApiError('EMAIL_ALREADY_EXISTS');
        }
        throw err;
      }

      if (input.role === UserRole.RIDER && input.latitude !== undefined && input.longitude !== undefined) {
        await this.riderLocationService.registerLocationSafe(actorId, input.latitude, input.longitude, Date.now());
      }

      return this.buildAuthResponse({
        id: userId,
        actorId,
        email,
        passwordHash,
        role: input.role,
        fullName: input.fullName.trim(),
        createdAt: now,
      });
    }

    if (this.store.usersByEmail.has(email)) {
      throw new ApiError('EMAIL_ALREADY_EXISTS');
    }

    const user: UserEntity = {
      id: userId,
      actorId,
      email,
      passwordHash,
      role: input.role,
      fullName: input.fullName.trim(),
      createdAt: now,
    };
    this.store.users.set(userId, user);
    this.store.usersByEmail.set(email, userId);

    if (input.role === UserRole.CUSTOMER) {
      this.store.customers.set(actorId, {
        id: actorId,
        userId,
        fullName: user.fullName,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        createdAt: now,
      });
    } else if (input.role === UserRole.RESTAURANT) {
      this.store.restaurants.set(actorId, {
        id: actorId,
        userId,
        name: user.fullName,
        address: input.address?.trim() || 'Default Address',
        latitude: input.latitude ?? 12.9716,
        longitude: input.longitude ?? 77.5946,
        avgPrepMins: 15,
        createdAt: now,
      });
    } else if (input.role === UserRole.RIDER) {
      this.store.riders.set(actorId, {
        id: actorId,
        userId,
        fullName: user.fullName,
        maxCapacity: input.riderCapacity ?? 2,
        available: true,
        lastKnownLat: input.latitude ?? null,
        lastKnownLng: input.longitude ?? null,
        lastSeenAt: input.latitude !== undefined && input.longitude !== undefined ? now : null,
        createdAt: now,
      });
      if (input.latitude !== undefined && input.longitude !== undefined) {
        await this.riderLocationService.registerLocationSafe(actorId, input.latitude, input.longitude, Date.now());
      }
    }

    return this.buildAuthResponse(user);
  }

  public async login(emailRaw: string, password: string): Promise<AuthResponse> {
    const email = emailRaw.trim().toLowerCase();

    if (this.pool) {
      const { rows } = await this.pool.query<{
        id: string;
        actor_id: string;
        email: string;
        password_hash: string;
        role: UserRole;
        full_name: string;
        created_at: Date;
      }>('SELECT id, actor_id, email, password_hash, role, full_name, created_at FROM users WHERE email = $1', [
        email,
      ]);
      const row = rows[0];
      if (!row) throw new ApiError('INVALID_CREDENTIALS');
      const valid = await bcrypt.compare(password, row.password_hash);
      if (!valid) throw new ApiError('INVALID_CREDENTIALS');
      return this.buildAuthResponse({
        id: row.id,
        actorId: row.actor_id,
        email: row.email,
        passwordHash: row.password_hash,
        role: row.role,
        fullName: row.full_name,
        createdAt: new Date(row.created_at).toISOString(),
      });
    }

    const userId = this.store.usersByEmail.get(email);
    if (!userId) throw new ApiError('INVALID_CREDENTIALS');
    const user = this.store.users.get(userId);
    if (!user) throw new ApiError('INVALID_CREDENTIALS');
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) throw new ApiError('INVALID_CREDENTIALS');
    return this.buildAuthResponse(user);
  }

  public async generateEvalActors(req: EvalActorsInput): Promise<EvalActorsResponse> {
    if (!this.config.eval.enabled) {
      throw new ApiError('ENDPOINT_DISABLED');
    }

    const riderCapacity = req.rider_capacity ?? 2;
    const force = req.force === true;
    const explicitSeedKey = req.seed_key?.trim() || null;

    if (explicitSeedKey && !force) {
      let cachedJson: string | null = null;
      if (this.pool) {
        const { rows } = await this.pool.query<{ response_json: EvalActorsResponse }>(
          'SELECT response_json FROM eval_seed_batches WHERE seed_key = $1',
          [explicitSeedKey]
        );
        if (rows[0]) cachedJson = JSON.stringify(rows[0].response_json);
      } else {
        cachedJson = this.store.evalSeedBatches.get(explicitSeedKey)?.responseJson ?? null;
      }

      if (cachedJson) {
        const cached = JSON.parse(cachedJson) as EvalActorsResponse;
        const nowMs = Date.now();
        await this.riderLocationService.registerLocationsBatchSafe(
          cached.riders.map((r) => ({
            riderId: r.id,
            lat: req.near.lat + randomOffset(0.012),
            lng: req.near.lng + randomOffset(0.012),
          })),
          nowMs
        );
        return cached;
      }
    }

    const batchTag = crypto.randomUUID().slice(0, 8);
    const sharedHash = await bcrypt.hash(crypto.randomUUID(), 6);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const riders: EvalActorsResponse['riders'] = [];
    const restaurants: EvalActorsResponse['restaurants'] = [];
    const customers: EvalActorsResponse['customers'] = [];

    const riderRecords: Array<{ userId: string; id: string; email: string; name: string; lat: number; lng: number }> = [];
    for (let i = 0; i < req.riders; i++) {
      riderRecords.push({
        userId: crypto.randomUUID(),
        id: crypto.randomUUID(),
        email: `eval-rider-${batchTag}-${i}@tomato.local`,
        name: `Eval Rider ${i}`,
        lat: req.near.lat + randomOffset(0.015),
        lng: req.near.lng + randomOffset(0.015),
      });
    }

    const restRecords: Array<{ userId: string; id: string; email: string; name: string; lat: number; lng: number }> = [];
    for (let i = 0; i < req.restaurants; i++) {
      restRecords.push({
        userId: crypto.randomUUID(),
        id: crypto.randomUUID(),
        email: `eval-restaurant-${batchTag}-${i}@tomato.local`,
        name: `Eval Restaurant ${i}`,
        lat: req.near.lat + randomOffset(0.01),
        lng: req.near.lng + randomOffset(0.01),
      });
    }

    const custRecords: Array<{ userId: string; id: string; email: string; name: string; lat: number; lng: number }> = [];
    for (let i = 0; i < req.customers; i++) {
      custRecords.push({
        userId: crypto.randomUUID(),
        id: crypto.randomUUID(),
        email: `eval-customer-${batchTag}-${i}@tomato.local`,
        name: `Eval Customer ${i}`,
        lat: req.near.lat + randomOffset(0.018),
        lng: req.near.lng + randomOffset(0.018),
      });
    }

    if (this.pool) {
      await withTx(this.pool, async (client) => {
        const allUsers: Array<{
          userId: string;
          actorId: string;
          email: string;
          role: UserRole;
          name: string;
        }> = [
          ...riderRecords.map((r) => ({ userId: r.userId, actorId: r.id, email: r.email, role: UserRole.RIDER, name: r.name })),
          ...restRecords.map((r) => ({ userId: r.userId, actorId: r.id, email: r.email, role: UserRole.RESTAURANT, name: r.name })),
          ...custRecords.map((c) => ({ userId: c.userId, actorId: c.id, email: c.email, role: UserRole.CUSTOMER, name: c.name })),
        ];

        if (allUsers.length > 0) {
          const vals: string[] = [];
          const params: unknown[] = [];
          allUsers.forEach((u, i) => {
            const b = i * 7;
            vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`);
            params.push(u.userId, u.actorId, u.email, sharedHash, u.role, u.name, nowIso);
          });
          await client.query(
            `INSERT INTO users (id, actor_id, email, password_hash, role, full_name, created_at) VALUES ${vals.join(',')}`,
            params
          );
        }

        if (riderRecords.length > 0) {
          const vals: string[] = [];
          const params: unknown[] = [];
          riderRecords.forEach((r, i) => {
            const b = i * 7;
            vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},TRUE,$${b + 5},$${b + 6},$${b + 7},$${b + 7})`);
            params.push(r.id, r.userId, r.name, riderCapacity, r.lat, r.lng, nowIso);
          });
          await client.query(
            `INSERT INTO riders (id, user_id, full_name, max_capacity, available, last_known_lat, last_known_lng, last_seen_at, created_at) VALUES ${vals.join(',')}`,
            params
          );
        }

        if (restRecords.length > 0) {
          const vals: string[] = [];
          const params: unknown[] = [];
          restRecords.forEach((r, i) => {
            const b = i * 6;
            vals.push(`($${b + 1},$${b + 2},$${b + 3},'Eval Street',$${b + 4},$${b + 5},15,$${b + 6})`);
            params.push(r.id, r.userId, r.name, r.lat, r.lng, nowIso);
          });
          await client.query(
            `INSERT INTO restaurants (id, user_id, name, address, latitude, longitude, avg_prep_mins, created_at) VALUES ${vals.join(',')}`,
            params
          );
        }

        if (custRecords.length > 0) {
          const vals: string[] = [];
          const params: unknown[] = [];
          custRecords.forEach((c, i) => {
            const b = i * 6;
            vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6})`);
            params.push(c.id, c.userId, c.name, c.lat, c.lng, nowIso);
          });
          await client.query(
            `INSERT INTO customers (id, user_id, full_name, latitude, longitude, created_at) VALUES ${vals.join(',')}`,
            params
          );
        }
      });
    } else {
      for (const r of riderRecords) {
        this.store.users.set(r.userId, {
          id: r.userId,
          actorId: r.id,
          email: r.email,
          passwordHash: sharedHash,
          role: UserRole.RIDER,
          fullName: r.name,
          createdAt: nowIso,
        });
        this.store.usersByEmail.set(r.email, r.userId);
        this.store.riders.set(r.id, {
          id: r.id,
          userId: r.userId,
          fullName: r.name,
          maxCapacity: riderCapacity,
          available: true,
          lastKnownLat: r.lat,
          lastKnownLng: r.lng,
          lastSeenAt: nowIso,
          createdAt: nowIso,
        });
      }
      for (const r of restRecords) {
        this.store.users.set(r.userId, {
          id: r.userId,
          actorId: r.id,
          email: r.email,
          passwordHash: sharedHash,
          role: UserRole.RESTAURANT,
          fullName: r.name,
          createdAt: nowIso,
        });
        this.store.usersByEmail.set(r.email, r.userId);
        this.store.restaurants.set(r.id, {
          id: r.id,
          userId: r.userId,
          name: r.name,
          address: 'Eval Street',
          latitude: r.lat,
          longitude: r.lng,
          avgPrepMins: 15,
          createdAt: nowIso,
        });
      }
      for (const c of custRecords) {
        this.store.users.set(c.userId, {
          id: c.userId,
          actorId: c.id,
          email: c.email,
          passwordHash: sharedHash,
          role: UserRole.CUSTOMER,
          fullName: c.name,
          createdAt: nowIso,
        });
        this.store.usersByEmail.set(c.email, c.userId);
        this.store.customers.set(c.id, {
          id: c.id,
          userId: c.userId,
          fullName: c.name,
          latitude: c.lat,
          longitude: c.lng,
          createdAt: nowIso,
        });
      }
    }

    await this.riderLocationService.registerLocationsBatchSafe(
      riderRecords.map((r) => ({ riderId: r.id, lat: r.lat, lng: r.lng })),
      nowMs
    );

    for (const r of riderRecords) {
      riders.push({
        id: r.id,
        token: this.jwtService.generateToken({
          userId: r.userId,
          actorId: r.id,
          email: r.email,
          role: UserRole.RIDER,
        }),
        capacity: riderCapacity,
      });
    }
    for (const r of restRecords) {
      restaurants.push({
        id: r.id,
        token: this.jwtService.generateToken({
          userId: r.userId,
          actorId: r.id,
          email: r.email,
          role: UserRole.RESTAURANT,
        }),
      });
    }
    for (const c of custRecords) {
      customers.push({
        id: c.id,
        token: this.jwtService.generateToken({
          userId: c.userId,
          actorId: c.id,
          email: c.email,
          role: UserRole.CUSTOMER,
        }),
      });
    }

    const response: EvalActorsResponse = { riders, restaurants, customers };
    if (explicitSeedKey) {
      if (this.pool) {
        await this.pool.query(
          `INSERT INTO eval_seed_batches (seed_key, response_json, created_at)
           VALUES ($1, $2::jsonb, $3)
           ON CONFLICT (seed_key) DO UPDATE SET response_json = EXCLUDED.response_json, created_at = EXCLUDED.created_at`,
          [explicitSeedKey, JSON.stringify(response), nowIso]
        );
      } else {
        this.store.evalSeedBatches.set(explicitSeedKey, {
          seedKey: explicitSeedKey,
          responseJson: JSON.stringify(response),
          createdAt: nowIso,
        });
      }
    }
    return response;
  }

  private buildAuthResponse(user: UserEntity): AuthResponse {
    const authUser: AuthenticatedUser = {
      userId: user.id,
      actorId: user.actorId,
      email: user.email,
      role: user.role,
    };
    return {
      token: this.jwtService.generateToken(authUser),
      tokenType: 'Bearer',
      expiresInSeconds: this.jwtService.getExpirationSeconds(),
      userId: user.id,
      actorId: user.actorId,
      email: user.email,
      role: user.role,
    };
  }
}

function randomOffset(maxAbs: number): number {
  return (Math.random() * 2 - 1) * maxAbs;
}
