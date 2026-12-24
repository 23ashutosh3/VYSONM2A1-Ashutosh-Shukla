import { createClient } from 'redis';

// M2A5 Q5: short code -> original URL cache, kept in Redis so it survives a
// restart of this server. Redis is a separate process, so restarting the app
// does not empty it.
//
// Set REDIS_URL (e.g. redis://localhost:6379) to use Redis. Without it, the
// in-memory object from Q1 is used, so tests and deployments with no Redis
// still work.
const REDIS_URL = process.env.REDIS_URL;
const PREFIX = 'url:';

let redis = null;

if (REDIS_URL) {
  redis = createClient({
    url: REDIS_URL,
    // Fail at once when Redis is down instead of queueing the command, so a
    // redirect falls back to the database instead of waiting.
    disableOfflineQueue: true,
  });
  // Without a listener, a Redis error would crash the server. The client
  // keeps retrying while Redis is down, so the error is logged once per
  // outage instead of on every retry.
  let down = false;
  redis.on('error', (err) => {
    if (down) return;
    down = true;
    console.error(`Redis error (${err.code ?? err.message}), using the database until it is back`);
  });
  redis.on('ready', () => {
    if (down) console.log('Redis reconnected');
    down = false;
  });
  redis.connect().catch(() => {});
}

const memory = {};

export const CACHE_BACKEND = redis ? `Redis (${REDIS_URL})` : 'in-memory';

// A Redis failure counts as "not cached": the caller reads the database.
export async function get(code) {
  if (!redis) return memory[code] ?? null;
  try {
    return await redis.get(PREFIX + code);
  } catch {
    return null;
  }
}

export async function set(code, url) {
  if (!redis) {
    memory[code] = url;
    return;
  }
  try {
    await redis.set(PREFIX + code, url);
  } catch {
    // Not cached this time; the next visit reads the database again.
  }
}

export async function remove(code) {
  if (!redis) {
    delete memory[code];
    return;
  }
  try {
    await redis.del(PREFIX + code);
  } catch {
    // If this fails the old URL could stay cached; it is logged by 'error'.
  }
}

// Empties the cache (used by the Q2 benchmark).
export async function clear() {
  if (!redis) {
    for (const code of Object.keys(memory)) delete memory[code];
    return;
  }
  for await (const key of redis.scanIterator({ MATCH: `${PREFIX}*` })) {
    await redis.del(key);
  }
}

// M2A5 Q8: adds 1 to a counter and returns { count, ttl } (ttl = seconds
// until it resets). The first increment starts the TTL, so the counter
// disappears ttlSeconds later and counting starts again from 0.
// Returns null if Redis fails, so the caller can let the request through.
const counters = new Map(); // in-memory fallback: key -> { count, resetAt }

export async function increment(key, ttlSeconds) {
  if (!redis) {
    const now = Date.now();
    let entry = counters.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + ttlSeconds * 1000 };
      counters.set(key, entry);
    }
    entry.count += 1;
    return { count: entry.count, ttl: Math.ceil((entry.resetAt - now) / 1000) };
  }
  try {
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, ttlSeconds);
    const ttl = await redis.ttl(key);
    return { count, ttl: ttl > 0 ? ttl : ttlSeconds };
  } catch {
    return null;
  }
}

export async function close() {
  if (redis?.isOpen) await redis.quit();
}
