import crypto from 'crypto';
import { createClient } from 'redis';

type RedisCommandResponse<T = unknown> = { result?: T };

const CACHE_PREFIX = 'site-mag';
const inFlight = new Map<string, Promise<unknown>>();
const productRelatedNamespaces = new Set([
  'categorias',
  'subcategorias',
  'tipos-produtos',
  'datas-promocionais',
  'publicos-alvos',
]);
const productContentNamespaces = [
  'produtos',
  'categorias',
  'subcategorias',
  'tipos-produtos',
  'publicos-alvos',
  'datas-promocionais',
] as const;
const knownNamespaces = [
  ...productContentNamespaces,
  'banners',
  'landing-pages',
] as const;

const getRedisUrl = (): string => process.env.REDIS_URL?.trim() || '';
const isEnabled = (): boolean => Boolean(getRedisUrl());
type RedisClient = ReturnType<typeof createClient>;
let clientPromise: Promise<RedisClient> | null = null;

const getRedisClient = (): Promise<RedisClient> => {
  if (!clientPromise) {
    const client = createClient({
      url: getRedisUrl(),
      socket: {
        connectTimeout: 3000,
        reconnectStrategy: (retries) => retries < 2 ? Math.min(100 * 2 ** retries, 500) : false,
      },
    });
    client.on('error', () => undefined);
    clientPromise = client.connect().then(() => client).catch((error: unknown) => {
      clientPromise = null;
      client.destroy();
      throw error;
    });
  }
  return clientPromise;
};

const safeErrorMessage = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const url = getRedisUrl();
  return url ? message.replaceAll(url, '[REDACTED_REDIS_URL]') : message;
};

const normalizePart = (value: string): string =>
  value
    .trim()
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9:_?&=.,/-]/g, '_');

export class CacheService {
  static readonly productContentNamespaces = productContentNamespaces;

  static readonly knownNamespaces = knownNamespaces;

  static buildKey(namespace: string, rawKey: string): string {
    return `${CACHE_PREFIX}:${normalizePart(namespace)}:${normalizePart(rawKey)}`;
  }

  static async getOrSet<T>(
    key: string,
    loader: () => Promise<T>,
    ttlSeconds?: number
  ): Promise<T> {
    if (!isEnabled()) {
      return loader();
    }

    const cached = await this.get<T>(key);
    if (cached.found) {
      return cached.value as T;
    }

    const value = await loader();
    await this.set(key, value, ttlSeconds);
    return value;
  }

  static async getOrSetCoalesced<T>(
    key: string,
    loader: () => Promise<T>,
    ttlSeconds: number,
    lockTtlMs = 1500
  ): Promise<{ value: T; status: 'hit' | 'miss' | 'coalesced' }> {
    if (isEnabled()) {
      const cached = await this.get<T>(key);
      if (cached.found) return { value: cached.value as T, status: 'hit' };
    }

    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing) return { value: await existing, status: 'coalesced' };

    const pending = (async () => {
      let distributedLockToken: string | null = null;
      try {
        if (isEnabled()) {
          distributedLockToken = await this.acquireLock(`${key}:lock`, lockTtlMs);
          if (!distributedLockToken) {
            for (let attempt = 0; attempt < 8; attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, 50));
              const retried = await this.get<T>(key);
              if (retried.found) return retried.value as T;
            }
          }
        }
        const value = await loader();
        if (isEnabled()) await this.set(key, value, ttlSeconds);
        return value;
      } finally {
        if (distributedLockToken) await this.releaseLock(`${key}:lock`, distributedLockToken);
      }
    })();
    inFlight.set(key, pending);
    try {
      return { value: await pending, status: 'miss' };
    } finally {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    }
  }

  static async invalidateNamespace(namespace: string): Promise<void> {
    if (!isEnabled()) return;

    await this.invalidateNamespaceOnly(namespace);

    if (productRelatedNamespaces.has(namespace)) {
      await this.invalidateNamespaceOnly('produtos');
    }
  }

  static async invalidateNamespaces(namespaces: readonly string[]): Promise<void> {
    if (!isEnabled()) return;

    const expandedNamespaces = new Set<string>();

    for (const namespace of namespaces) {
      expandedNamespaces.add(namespace);
      if (productRelatedNamespaces.has(namespace)) {
        expandedNamespaces.add('produtos');
      }
    }

    await Promise.all(
      Array.from(expandedNamespaces).map((namespace) =>
        this.invalidateNamespaceOnly(namespace)
      )
    );
  }

  private static async invalidateNamespaceOnly(namespace: string): Promise<void> {
    if (!isEnabled()) return;

    const pattern = `${CACHE_PREFIX}:${normalizePart(namespace)}:*`;

    try {
      const keys: string[] = [];
      let cursor = '0';

      do {
        const response = await this.command<[string, string[]]>([
          'SCAN',
          cursor,
          'MATCH',
          pattern,
          'COUNT',
          '100',
        ]);
        const result = response.result;
        cursor = result?.[0] || '0';
        keys.push(...(result?.[1] || []));
      } while (cursor !== '0');

      if (keys.length === 0) return;
      await this.command<number>(['DEL', ...keys]);
    } catch (error) {
      console.warn('[CacheService] invalidate failed', {
        namespace,
        message: safeErrorMessage(error),
      });
    }
  }

  private static async get<T>(key: string): Promise<{ found: boolean; value?: T }> {
    try {
      const response = await this.command<string | null>(['GET', key]);
      if (!response.result) {
        return { found: false };
      }

      return { found: true, value: JSON.parse(response.result) as T };
    } catch (error) {
      console.warn('[CacheService] get failed', {
        key,
        message: safeErrorMessage(error),
      });
      return { found: false };
    }
  }

  private static async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    try {
      const command = ttlSeconds
        ? ['SET', key, JSON.stringify(value), 'EX', String(ttlSeconds)]
        : ['SET', key, JSON.stringify(value)];
      await this.command<string>(command);
    } catch (error) {
      console.warn('[CacheService] set failed', {
        key,
        message: safeErrorMessage(error),
      });
    }
  }

  private static async acquireLock(key: string, ttlMs: number): Promise<string | null> {
    try {
      const token = crypto.randomUUID();
      const response = await this.command<string | null>(['SET', key, token, 'NX', 'PX', String(ttlMs)]);
      return response.result === 'OK' ? token : null;
    } catch (error) {
      console.warn('[CacheService] lock failed; degrading to database', {
        message: safeErrorMessage(error),
      });
      return crypto.randomUUID();
    }
  }

  private static async releaseLock(key: string, token: string): Promise<void> {
    try {
      await this.command<number>([
        'EVAL',
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        '1',
        key,
        token,
      ]);
    } catch {
      // The lock has a short TTL; failure to release must not fail a search.
    }
  }

  private static async command<T>(command: string[]): Promise<RedisCommandResponse<T>> {
    if (!isEnabled()) {
      return {};
    }
    const client = await getRedisClient();
    return { result: await client.sendCommand(command) as T };
  }
}
