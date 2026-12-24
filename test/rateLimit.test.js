import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// M2A5 Q8: rate limiting by IP. A small limit (3 requests per 2 seconds) is
// set before the app is imported, so the tests run quickly.
const dir = mkdtempSync(join(tmpdir(), 'rate-limit-test-'));
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.RATE_LIMIT_MAX = '3';
process.env.RATE_LIMIT_WINDOW_SECONDS = '2';

const { default: app } = await import('../src/app.js');
const { sequelize } = await import('../src/sequelize.js');
const { close: closeCache } = await import('../src/cache.js');

const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const baseUrl = `http://localhost:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await sequelize.close();
  await closeCache();
  rmSync(dir, { recursive: true, force: true });
});

// app.js trusts X-Forwarded-For (as on Vercel), so each test sends its own
// made-up IP and gets its own counter.
function requestFrom(ip) {
  return fetch(`${baseUrl}/health`, { headers: { 'X-Forwarded-For': ip } });
}

test('an IP over the limit gets 429 Too Many Requests', async () => {
  const ip = '203.0.113.1';

  // 1. The first 3 requests are allowed, and the remaining count goes down.
  for (const remaining of ['2', '1', '0']) {
    const response = await requestFrom(ip);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-ratelimit-limit'), '3');
    assert.equal(response.headers.get('x-ratelimit-remaining'), remaining);
  }

  // 2. The 4th is over the limit: 429, with Retry-After in seconds.
  const response = await requestFrom(ip);
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: 'Too many requests, please try again later' });
  const retryAfter = Number(response.headers.get('retry-after'));
  assert.ok(retryAfter >= 1 && retryAfter <= 2, `Retry-After was ${retryAfter}`);
});

test('each IP has its own limit', async () => {
  // 1. Use up the limit for one IP.
  for (let i = 0; i < 4; i += 1) await requestFrom('203.0.113.2');
  assert.equal((await requestFrom('203.0.113.2')).status, 429);

  // 2. Another IP is not affected.
  assert.equal((await requestFrom('203.0.113.3')).status, 200);
});

test('the limit resets after the window ends', async () => {
  const ip = '203.0.113.4';
  for (let i = 0; i < 3; i += 1) await requestFrom(ip);
  assert.equal((await requestFrom(ip)).status, 429);

  // The counter's TTL is 2 seconds; after it ends, requests are allowed again.
  await new Promise((resolve) => setTimeout(resolve, 2100));
  assert.equal((await requestFrom(ip)).status, 200);
});
