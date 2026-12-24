import { createHash } from 'node:crypto';
import { HttpError } from './errorHandler.js';
import * as cache from '../cache.js';

// M2A5 Q8: rate limiting. Each request increments a Redis counter
// ratelimit:<name>:<id>. The first request sets a TTL of one window, so the
// counter disappears when the window ends and counting starts again. When
// the count goes over `max`, the request is stopped with 429 Too Many
// Requests and a Retry-After header saying how many seconds until the
// counter resets.
//
// M2A5 Q9: `keyOf` picks who is counted (the IP, or the API key), and
// `name` keeps each limit's counters apart, so the /shorten and /redirect
// limits don't share a count.
//
// Without REDIS_URL the counter is kept in memory (see src/cache.js).
export function rateLimit({ name, max, windowSeconds, keyOf }) {
  return async function rateLimiter(req, res, next) {
    const result = await cache.increment(`ratelimit:${name}:${keyOf(req)}`, windowSeconds);

    // Redis is down: let the request through rather than block everyone.
    if (result === null) return next();

    res.set('X-RateLimit-Limit', String(max));
    res.set('X-RateLimit-Remaining', String(Math.max(0, max - result.count)));

    if (result.count > max) {
      res.set('Retry-After', String(result.ttl));
      throw new HttpError(429, 'Too many requests, please try again later');
    }

    next();
  };
}

// M2A5 Q8: count by IP. app.js sets 'trust proxy', so behind Vercel's proxy
// req.ip is read from X-Forwarded-For.
export function byIp(req) {
  return req.ip;
}

// M2A5 Q9: count by API key, so each user has their own limit even when many
// users share one IP. The key is hashed so the raw API key is never stored
// in Redis. A request without a key (an anonymous /shorten, or a visitor
// following a short link) is counted by IP instead.
export function byApiKey(req) {
  const apiKey = req.get('x-api-key');
  if (!apiKey) return `ip:${req.ip}`;
  return `key:${createHash('sha256').update(apiKey).digest('hex').slice(0, 32)}`;
}
