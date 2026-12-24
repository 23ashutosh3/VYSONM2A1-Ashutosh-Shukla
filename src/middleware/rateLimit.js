import { HttpError } from './errorHandler.js';
import * as cache from '../cache.js';

// M2A5 Q8: basic rate limiting by IP address.
// Each request increments the Redis counter ratelimit:<ip>. The first
// request sets a TTL of one window (60 s), so the counter disappears after a
// minute and counting starts again. When the count goes over `max`, the
// request is stopped with 429 Too Many Requests and a Retry-After header
// saying how many seconds until the counter resets.
//
// Without REDIS_URL the counter is kept in memory (see src/cache.js).
export function rateLimit({ max, windowSeconds }) {
  return async function rateLimiter(req, res, next) {
    // req.ip is the client's IP; app.js sets 'trust proxy' so behind
    // Vercel's proxy it is read from X-Forwarded-For.
    const result = await cache.increment(`ratelimit:${req.ip}`, windowSeconds);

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
