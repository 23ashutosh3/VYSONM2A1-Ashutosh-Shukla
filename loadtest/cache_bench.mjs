// M2A5 Q2: 100 calls to /redirect without the cache, then 100 with it.
// Prints the total time, the database calls and the cache hit ratio of each.
//
// Usage: node --experimental-sqlite loadtest/cache_bench.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A throwaway database, so the committed data/url_shortener.db is untouched.
const dir = mkdtempSync(join(tmpdir(), 'cache-bench-'));
process.env.DATABASE_PATH = join(dir, 'bench.db');
// M2A5 Q8: 200 requests from one IP would hit the rate limit.
process.env.RATE_LIMIT_MAX = '100000';
// M2A5 Q9: and 100 redirects in well under a second would hit 50/second.
process.env.RATE_LIMIT_REDIRECT_PER_SECOND = '100000';

const { default: app } = await import('../src/app.js');
const { sequelize } = await import('../src/sequelize.js');
const cache = await import('../src/services/url.service.js');
const { CACHE_BACKEND, close: closeCache } = await import('../src/cache.js');

const CALLS = 100;

const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://localhost:${server.address().port}`;

// Count queries on the url_shortner table (request_logs inserts are not
// lookups of the short code, so they are left out).
let dbCalls = 0;
const originalQuery = sequelize.query;
sequelize.query = function (sql, ...rest) {
  if (String(sql?.query ?? sql).includes('url_shortner')) dbCalls += 1;
  return originalQuery.call(this, sql, ...rest);
};

const created = await fetch(`${base}/shorten`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ url: 'https://example.com' }),
});
const { short_code: code } = await created.json();

async function run(label, enabled) {
  await cache.setCacheEnabled(enabled);
  cache.resetCacheStats();
  dbCalls = 0;

  const start = performance.now();
  for (let i = 0; i < CALLS; i += 1) {
    const res = await fetch(`${base}/redirect?code=${code}`, { redirect: 'manual' });
    await res.arrayBuffer();
    if (res.status !== 302) throw new Error(`call ${i + 1}: status ${res.status}`);
  }
  const ms = performance.now() - start;

  const { hits, misses } = cache.getCacheStats();
  const result = {
    run: label,
    calls: CALLS,
    'total ms': +ms.toFixed(1),
    'avg ms/call': +(ms / CALLS).toFixed(2),
    // A resolve is one lookup + one click_count update on a miss.
    'url_shortner queries': dbCalls,
    'cache hits': hits,
    'cache misses': misses,
    'hit ratio': `${((hits / (hits + misses)) * 100).toFixed(0)}%`,
  };
  return result;
}

const without = await run('without cache', false);
const withCache = await run('with cache', true);
console.log(`Cache: ${CACHE_BACKEND}`);
console.table([without, withCache]);

const saved = without['total ms'] - withCache['total ms'];
console.log(
  `Time saved: ${saved.toFixed(1)} ms (${((saved / without['total ms']) * 100).toFixed(0)}% faster, ` +
    `${(without['total ms'] / withCache['total ms']).toFixed(1)}x)`,
);

sequelize.query = originalQuery;
await new Promise((resolve) => server.close(resolve));
await sequelize.close();
await closeCache();
rmSync(dir, { recursive: true, force: true });
