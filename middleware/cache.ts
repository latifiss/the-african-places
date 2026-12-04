import type { Request, Response, NextFunction } from 'express';
import { Redis } from '@upstash/redis';
import { createHash } from 'node:crypto';

const REDIS_OPERATION_TIMEOUT_MS = readPositiveInteger('CACHE_REDIS_TIMEOUT_MS', 250);
const L1_TTL_MS = readPositiveInteger('CACHE_L1_TTL_MS', 20_000);
const L1_STALE_IF_ERROR_MS = readPositiveInteger('CACHE_L1_STALE_IF_ERROR_MS', 120_000);
const L1_MAX_ENTRIES = readPositiveInteger('CACHE_L1_MAX_ENTRIES', 2_000);
const L1_MAX_BYTES = readPositiveInteger('CACHE_L1_MAX_BYTES', 32 * 1024 * 1024);
const MAX_ENTRY_BYTES = readPositiveInteger('CACHE_MAX_ENTRY_BYTES', 512 * 1024);
const VERSION_CACHE_MS = readPositiveInteger('CACHE_VERSION_CACHE_MS', 1_500);
const CACHE_NAMESPACE = 'african-places:v3';
const loggedFailures = new Set<string>();

type CachePayload = { status: number; body: unknown };
type L1Entry = {
  payload: string;
  version: number;
  freshUntil: number;
  staleUntil: number;
  bytes: number;
};

type CacheStats = {
  l1Hits: number;
  redisHits: number;
  misses: number;
  bypasses: number;
  staleIfError: number;
  redisErrors: number;
  writes: number;
  evictions: number;
};

const stats: CacheStats = {
  l1Hits: 0,
  redisHits: 0,
  misses: 0,
  bypasses: 0,
  staleIfError: 0,
  redisErrors: 0,
  writes: 0,
  evictions: 0,
};

const localCache = new Map<string, L1Entry>();
let localCacheBytes = 0;
let redisClient: Redis | null = null;
let cachedVersion: { value: number; expiresAt: number } | null = null;

function readPositiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function logCacheFailure(kind: string, error: unknown): void {
  if (loggedFailures.has(kind)) return;
  loggedFailures.add(kind);
  stats.redisErrors += 1;
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[cache] ${kind}; continuing without Redis: ${message}`);
}

function getRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;

  if (!redisClient) {
    try {
      redisClient = new Redis({ url, token, retry: { retries: 0 } });
    } catch (error) {
      logCacheFailure('Redis initialization failed', error);
      return null;
    }
  }
  return redisClient;
}

function withTimeout<T>(operation: Promise<T>, timeoutMs = REDIS_OPERATION_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis operation timed out')), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function canonicalRequestIdentity(req: Request): string {
  const url = new URL(req.originalUrl, 'http://cache.local');
  const params = Array.from(url.searchParams.entries())
    .sort(([keyA, valueA], [keyB, valueB]) =>
      keyA.localeCompare(keyB) || valueA.localeCompare(valueB),
    );
  const query = new URLSearchParams();
  for (const [key, value] of params) query.append(key, value);
  return `${url.pathname}${query.size ? `?${query.toString()}` : ''}`;
}

function cacheKey(req: Request, version: number): { base: string; redis: string } {
  const identity = canonicalRequestIdentity(req);
  const digest = createHash('sha256').update(identity).digest('hex');
  return {
    base: digest,
    redis: `${CACHE_NAMESPACE}:${version}:${digest}`,
  };
}

function parsePayload(value: unknown): CachePayload | null {
  try {
    const entry = typeof value === 'string' ? JSON.parse(value) as unknown : value;
    if (!entry || typeof entry !== 'object') return null;
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.status !== 'number' ||
      !Number.isInteger(candidate.status) ||
      candidate.status < 200 ||
      candidate.status >= 300 ||
      !Object.prototype.hasOwnProperty.call(candidate, 'body')
    ) return null;
    return { status: candidate.status, body: candidate.body };
  } catch {
    return null;
  }
}

function removeL1(key: string): void {
  const entry = localCache.get(key);
  if (!entry) return;
  localCacheBytes = Math.max(0, localCacheBytes - entry.bytes);
  localCache.delete(key);
}

function setL1(key: string, payload: string, version: number, ttlSeconds: number): void {
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > MAX_ENTRY_BYTES || bytes > L1_MAX_BYTES) return;

  removeL1(key);
  const now = Date.now();
  const freshMs = Math.min(ttlSeconds * 1000, L1_TTL_MS);
  const entry: L1Entry = {
    payload,
    version,
    freshUntil: now + freshMs,
    staleUntil: now + freshMs + L1_STALE_IF_ERROR_MS,
    bytes,
  };

  while (
    localCache.size >= L1_MAX_ENTRIES ||
    localCacheBytes + bytes > L1_MAX_BYTES
  ) {
    const oldestKey = localCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    removeL1(oldestKey);
    stats.evictions += 1;
  }

  localCache.set(key, entry);
  localCacheBytes += bytes;
}

function getL1(
  key: string,
  version: number | null,
  allowStale: boolean,
): { payload: string; stale: boolean } | null {
  const entry = localCache.get(key);
  if (!entry) return null;
  const now = Date.now();

  if (version !== null && entry.version !== version) {
    removeL1(key);
    return null;
  }

  if (entry.freshUntil > now) {
    // Refresh insertion order so the map behaves as a bounded LRU.
    localCache.delete(key);
    localCache.set(key, entry);
    return { payload: entry.payload, stale: false };
  }

  if (allowStale && entry.staleUntil > now) {
    localCache.delete(key);
    localCache.set(key, entry);
    return { payload: entry.payload, stale: true };
  }

  removeL1(key);
  return null;
}

async function getCacheVersion(redis: Redis): Promise<number> {
  if (cachedVersion && cachedVersion.expiresAt > Date.now()) {
    return cachedVersion.value;
  }

  const raw = await withTimeout(redis.get<unknown>(`${CACHE_NAMESPACE}:version`));
  const version = raw === null || raw === undefined ? 0 : Number(raw);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new Error('Redis cache namespace version is malformed');
  }

  cachedVersion = { value: version, expiresAt: Date.now() + VERSION_CACHE_MS };
  return version;
}

function sendCached(
  res: Response,
  payload: string,
  source: 'memory' | 'redis',
  cacheStatus: 'HIT' | 'STALE' = 'HIT',
): boolean {
  const entry = parsePayload(payload);
  if (!entry) return false;
  res.setHeader('X-Cache', cacheStatus);
  res.setHeader('X-Cache-Tier', source);
  res.status(entry.status).json(entry.body);
  return true;
}

function canCacheResponse(res: Response): boolean {
  const cacheControl = String(res.getHeader('Cache-Control') || '').toLowerCase();
  return res.statusCode >= 200 &&
    res.statusCode < 300 &&
    !res.getHeader('Set-Cookie') &&
    !cacheControl.includes('private') &&
    !cacheControl.includes('no-store');
}

export function cacheResponse(ttlSeconds = 300) {
  const safeTtl = Number.isFinite(ttlSeconds) && ttlSeconds > 0
    ? Math.floor(ttlSeconds)
    : 300;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (
      req.method !== 'GET' ||
      req.headers.authorization ||
      req.headers['x-api-key'] ||
      req.headers.cookie
    ) {
      stats.bypasses += 1;
      res.setHeader('X-Cache', 'BYPASS');
      next();
      return;
    }

    const { base } = cacheKey(req, 0);
    const redis = getRedis();

    if (!redis) {
      const memory = getL1(base, null, true);
      if (memory && sendCached(res, memory.payload, 'memory', memory.stale ? 'STALE' : 'HIT')) {
        if (memory.stale) stats.staleIfError += 1;
        else stats.l1Hits += 1;
        return;
      }

      stats.misses += 1;
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Tier', 'origin');
      const originalJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        if (canCacheResponse(res)) {
          try {
            const payload = JSON.stringify({ status: res.statusCode, body });
            if (payload && Buffer.byteLength(payload, 'utf8') <= MAX_ENTRY_BYTES) {
              setL1(base, payload, 0, safeTtl);
              stats.writes += 1;
            }
          } catch (error) {
            logCacheFailure('Local cache serialization failed', error);
          }
        }
        return originalJson(body);
      }) as Response['json'];
      next();
      return;
    }

    let version: number;
    try {
      version = await getCacheVersion(redis);
    } catch (error) {
      logCacheFailure('Redis namespace lookup failed or timed out', error);
      const stale = getL1(base, null, true);
      if (stale && sendCached(res, stale.payload, 'memory', stale.stale ? 'STALE' : 'HIT')) {
        if (stale.stale) stats.staleIfError += 1;
        else stats.l1Hits += 1;
        return;
      }
      stats.bypasses += 1;
      res.setHeader('X-Cache', 'BYPASS');
      next();
      return;
    }

    const keys = cacheKey(req, version);
    const memoryHit = getL1(keys.base, version, false);
    if (memoryHit && sendCached(res, memoryHit.payload, 'memory')) {
      stats.l1Hits += 1;
      return;
    }

    try {
      const cached = await withTimeout(redis.get<unknown>(keys.redis));
      if (cached !== null && cached !== undefined) {
        const parsed = parsePayload(cached);
        if (parsed) {
          const payload = JSON.stringify(parsed);
          setL1(keys.base, payload, version, safeTtl);
          stats.redisHits += 1;
          if (sendCached(res, payload, 'redis')) return;
        } else {
          logCacheFailure('Malformed Redis cache entry ignored', new Error('Invalid cached response shape'));
        }
      }
    } catch (error) {
      logCacheFailure('Redis read failed or timed out', error);
      const stale = getL1(keys.base, version, true);
      if (stale && sendCached(res, stale.payload, 'memory', stale.stale ? 'STALE' : 'HIT')) {
        if (stale.stale) stats.staleIfError += 1;
        else stats.l1Hits += 1;
        return;
      }
    }

    stats.misses += 1;
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('X-Cache-Tier', 'origin');

    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (canCacheResponse(res)) {
        try {
          const payload = JSON.stringify({ status: res.statusCode, body });
          if (payload && Buffer.byteLength(payload, 'utf8') <= MAX_ENTRY_BYTES) {
            setL1(keys.base, payload, version, safeTtl);
            stats.writes += 1;

            // Cache writes are deliberately detached from the request lifecycle.
            // A slow or unavailable Redis service must never delay a valid response.
            void withTimeout(redis.set(keys.redis, payload, { ex: safeTtl }))
              .catch((error) => logCacheFailure('Redis write failed or timed out', error));
          }
        } catch (error) {
          logCacheFailure('Cache serialization failed', error);
        }
      }
      return originalJson(body);
    }) as Response['json'];

    next();
  };
}

/** Invalidate all cached place reads after writes; cache failures never fail writes. */
export async function invalidatePlaceCache(): Promise<void> {
  localCache.clear();
  localCacheBytes = 0;
  cachedVersion = null;

  const redis = getRedis();
  if (!redis) return;

  try {
    const version = await withTimeout(redis.incr(`${CACHE_NAMESPACE}:version`));
    if (Number.isSafeInteger(Number(version)) && Number(version) >= 0) {
      cachedVersion = { value: Number(version), expiresAt: Date.now() + VERSION_CACHE_MS };
    }
  } catch (error) {
    logCacheFailure('Redis invalidation failed or timed out', error);
  }
}

/** Low-cardinality in-process metrics for internal diagnostics and tests. */
export function getCacheStats(): CacheStats & { l1Entries: number; l1Bytes: number } {
  return { ...stats, l1Entries: localCache.size, l1Bytes: localCacheBytes };
}
