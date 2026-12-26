import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import type { AppConfig } from './config.js';

const { Pool } = pg;

export type PgPool = pg.Pool;
export type PgClient = pg.PoolClient;

export function createPostgresPool(config: AppConfig): PgPool | null {
  if (!config.db.url) return null;

  const needsSsl =
    config.db.url.includes('sslmode=require') ||
    config.db.url.includes('neon.tech') ||
    config.db.url.includes('render.com');

  const pool = new Pool({
    connectionString: config.db.url,
    max: config.db.poolMax,
    idleTimeoutMillis: config.db.idleTimeoutMs,
    connectionTimeoutMillis: config.db.connectionTimeoutMs,
    allowExitOnIdle: true,
    keepAlive: true,
    statement_timeout: config.db.statementTimeoutMs,
    ssl: needsSsl ? { rejectUnauthorized: config.db.sslRejectUnauthorized } : undefined,
  });

  pool.on('error', (err) => {
    console.warn('[tomato-live][pg] idle client error:', err.message);
  });

  return pool;
}

export async function initPostgres(pool: PgPool): Promise<void> {
  const migrationPath = path.resolve(process.cwd(), 'migrations', '001_init.sql');
  const sql = await fs.readFile(migrationPath, 'utf8');

  // Tolerate Neon scale-to-zero cold start with bounded retries.
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await pool.query(sql);
      console.info('[tomato-live][pg] schema verified & ready');
      return;
    } catch (err) {
      lastErr = err;
      const delayMs = attempt * 750;
      console.warn(
        `[tomato-live][pg] init attempt ${attempt}/4 failed (${err instanceof Error ? err.message : 'unknown'}), retrying in ${delayMs}ms`
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

export async function withTx<T>(pool: PgPool, fn: (client: PgClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error when socket already closed
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function checkPostgresHealth(
  pool: PgPool | null
): Promise<{ status: 'UP' | 'DOWN' | 'DISABLED'; latencyMs?: number; error?: string }> {
  if (!pool) return { status: 'DISABLED' };
  const start = Date.now();
  try {
    await pool.query('SELECT 1');
    return { status: 'UP', latencyMs: Date.now() - start };
  } catch (err) {
    return {
      status: 'DOWN',
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : 'Database ping failed',
    };
  }
}
