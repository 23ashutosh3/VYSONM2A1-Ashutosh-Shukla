## Q1

> [Q1] The easiest way to store data here would be keeping it in a JSON object (in-memory). Yes, the cache will be lost on server restart. But that can be handled later. Implement caching by storing a short code-to-URL mapping in an object to avoid unnecessary database queries. Write a test to verify that subsequent calls to `/redirect` return a cached response instead of hitting the database.

**Before:** every `/redirect` asked the database for the URL, so the same code opened 1000 times meant 1000 database calls.

**Now:** the first visit remembers the answer in an object, and later visits read it from there.

```js
const urlCache = {}; // short code -> original URL
```

- **First visit:** the code is not in `urlCache`, so the app asks the database, saves the URL in `urlCache` and redirects.
- **Later visits:** the code is found in `urlCache`, so the app redirects with no database call.
- **Delete or edit:** the code is removed from `urlCache`, so a deleted link stops working.
- **Password or expiry:** the code is never cached, because it must be checked in the database every time.

**Test:** it counts database calls on the `url_shortner` table.

1. Create a short code.
2. Open it once: the database is used.
3. Open it 3 more times: 0 database calls, with the same 302 redirect.

**Side effect:** cached visits don't reach the database, so they don't increase `click_count`. Three visits now show `click_count = 1`, and the old click-count test was updated to match.

## Q2

> [Q2] Let's see the change in performance. Do 100 API calls to /redirect endpoint without cache and with cache. In the first case, 100 database calls will be made. In the second, only one. Share the time difference and share the cache hit ratio (cache hit means data was found in cache, cache miss means data wasn't found in the cache and so we had to fetch it from the database).

**Summary:** 100 calls to `/redirect` took **~200 ms without the cache** and **~57 ms with it**. That is ~145 ms saved, **~72% faster (3.5x)**. Without the cache the database was used 100 times, with a **0% hit ratio**. With the cache it was used once, with a **99% hit ratio** (99 hits, 1 miss).

**How to run it:**

```bash
node --experimental-sqlite loadtest/cache_bench.mjs 2>/dev/null
```

`2>/dev/null` hides the timing log printed for every request, so only the result table shows. The server does not need to be running, because the script starts its own.

**What [loadtest/cache_bench.mjs](loadtest/cache_bench.mjs) does:**

1. Points the app at a temporary SQLite file, so `data/url_shortener.db` is not touched.
2. Starts the Express app on a free port.
3. Wraps `sequelize.query` to count queries on the `url_shortner` table.
4. Creates one short code with `POST /shorten` (body `{ "url": "https://example.com" }`).
5. **Without cache:** turns the cache off and calls `/redirect?code=...` 100 times, one after another.
6. **With cache:** turns the cache on and makes the same 100 calls.
7. Prints the time, database queries, hits, misses and hit ratio of both runs, and the time saved.
8. Stops the server and deletes the temporary database.

The cache now counts each redirect:

- **Hit:** the code was found in `urlCache`, so the database was not used.
- **Miss:** the code was not in `urlCache`, so it was read from the database.

`setCacheEnabled(false)` turns the cache off for the first run.

**Result** (local machine, SQLite):

| Run | Calls | Total time | Avg per call | DB lookups | Hits | Misses | Hit ratio |
|---|---|---|---|---|---|---|---|
| Without cache | 100 | ~200 ms | ~2.0 ms | 100 | 0 | 100 | **0%** |
| With cache | 100 | ~57 ms | ~0.57 ms | 1 | 99 | 1 | **99%** |

**Time difference:** about **145 ms saved for 100 calls**, which is **~72% faster (3.5x)**. Three runs gave the same result within a few ms.

**Why the hit ratio is 99%, not 100%:** the first call can't be a hit, because nothing is cached yet. It reads from the database and fills the cache, and the other 99 calls are hits. Hit ratio = 99 / (99 + 1) = 99%.

**Note:** each database lookup is 2 SQL queries: one updates `click_count` and one reads the row. So the script shows 200 queries without the cache and 2 with it, which is 100 lookups vs 1.

## Q3

> [Q3] Set an appropriate header so that the browser caches the short code on user's end and the request does not hit the server. Verify it by checking the network tab in developer tools. Share a screenshot as well.

**Summary:** `/redirect` now sends `Cache-Control: private, max-age=3600`. The browser keeps the 302 redirect for 1 hour, so opening the same short link again goes straight to the original URL, and the request never reaches the server.

**Header:**

```
HTTP/1.1 302 Found
Cache-Control: private, max-age=3600
Location: https://example.com
```

- **`max-age=3600`:** the browser may reuse the redirect for 3600 seconds (1 hour) without asking the server.
- **`private`:** only the user's own browser may cache it, not shared caches such as a CDN or proxy.

**Codes that are not cached:** a code with a password or an expiry date gets `Cache-Control: no-store`. The server must check the password or the expiry on every visit, so the browser must not skip it. These are the same codes the Q1 server cache leaves out.

**Code:** [src/controllers/url.controller.js](src/controllers/url.controller.js) sets the header. `resolve` in [src/services/url.service.js](src/services/url.service.js) now returns `{ url, cacheable }`.


## Q4

> [Q4] What if you don't want the data to be cached at all on the client's end?

**Answer:** send `Cache-Control: no-store`.

Send Cache-Control: no-store. It tells the browser, and any proxy or CDN in between, not to save the response anywhere. Every visit to the short link then reaches the server, and the Network tab shows a plain 302 each time instead of (disk cache).

| Header | What the browser does |
|---|---|
| `no-store` | Saves nothing. Every request goes to the server. |
| `no-cache` | Saves the response, but asks the server before each reuse. It still caches, so it is not the answer here. |
| `max-age=0` | Saves it, but it goes stale at once, so the browser asks the server again. |
| `private` | Only shared caches (CDN, proxy) are stopped. The browser still caches. |

Old HTTP/1.0 caches don't understand `Cache-Control`. If they need to be covered too, `Pragma: no-cache` and `Expires: 0` can be sent alongside it.



## Q5

> [Q5] Use Redis to cache the data such that the cache still remains in place after the server is restarted for any reason.


**Endpoints that use Redis:** only `/redirect` reads from the cache. `PATCH` and `DELETE` remove a code from it, so it never keeps an old URL.

| Endpoint | What it does with Redis |
|---|---|
| `GET /redirect?code=...` | `GET url:<code>`. **Hit:** redirects without the database. **Miss:** reads the database, then `SET url:<code> <url>` so the next visit is a hit. |
| `PATCH /shorten/:code` | `DEL url:<code>`, because the code may now have a password or an expiry date, which must be checked in the database. |
| `DELETE /shorten/:code` | `DEL url:<code>`, so a deleted link stops redirecting. |

**Not using Redis:** `POST /shorten`, `POST /shorten/batch`, `GET /urls` and `GET /health`. A new code is cached on its first redirect, not when it is created.

**Never cached:** codes with a password or an expiry date, even on `/redirect`. They are always read from the database.

## Q6

> [Q6] Handle the case when a short code is updated, update the entry in cache as well.

**Summary:** `PATCH /shorten/:code` now updates the code's cache entry to match the new row, instead of only deleting it.

**Before:** an update always deleted the code from the cache, so the next redirect had to read the database again, even if the code could still be cached.

**Now:** after the update, the new row is read once, and the cache is set to match it.

| After the update the code has… | Cache (Redis) |
|---|---|
| no password and no expiry | `SET url:<code> <url>`: the entry is written again, so the next redirect is a cache hit |
| a password or an expiry date | `DEL url:<code>`: the entry is removed, because it must be checked in the database on every redirect |

`PATCH` can only change `expires_at` and `password`, not the URL. So the important case is a code that gets a password or an expiry. Its old cache entry must go, or the cache would keep redirecting without checking it.

**Code:** `update()` in [src/services/url.service.js](src/services/url.service.js).

**Test:** "updating a short code updates its cache entry".

1. Redirect once: the code is cached.
2. `PATCH` with a password: the redirect without the password now returns **401**, so the old cached entry was not used.
3. `PATCH` with `password: null`: the next redirect returns **302** with **0 database queries**, so the update put the code back in the cache.

The test passes with the in-memory cache and with Redis (`REDIS_URL=redis://localhost:6379`).

## Q7

> [Q7] Suppose the short code does not exist yet. Would you cache this piece of information? Why / why not?

**Answer:** yes, but only for a short time (a TTL of about 60 seconds), and the entry is removed as soon as that code is created. This is called **negative caching**: the cache remembers "this code does not exist" as well as "this code points to this URL".

**Why cache it:**

- **The database is protected from repeated misses.** Right now a code that doesn't exist is never cached, so every request for it goes to the database. A bot or attacker can send thousands of random codes such as `/redirect?code=aaaa1111`, and every one is a database query that the cache can't stop. This is called *cache penetration*.
- **The same wrong link is often requested again and again.** A typo in a shared link, or a deleted link that is still posted somewhere, gets hit by many people. With negative caching, only the first request reaches the database.
- **A 404 from the cache is as fast as a hit.** For example, `SET notfound:<code> 1 EX 60` in Redis, and the next requests return 404 without a query.

**Why only for a short time, and why remove it on create:**

- **The code can exist later.** With `custom_code`, a user can create the exact code that just returned 404. If "does not exist" stayed cached, the new link would keep returning 404. So `POST /shorten` (and the batch endpoint) must delete `notfound:<code>` when a code is created, and the TTL is a safety net if that delete ever fails.
- **Random codes can fill the cache.** An attacker sending millions of different random codes would create millions of "not found" entries. A short TTL makes them expire on their own, and Redis `maxmemory` with an eviction policy (such as `allkeys-lru`) stops them from using up all the memory.

**When I would not cache it:** if almost every miss is a different random code, a negative cache only adds entries that are never read again. For a public URL shortener, though, typos, deleted links and bots repeating the same codes are common, so a short-lived negative cache is worth it.

| | Cache "not found" | Don't cache it |
|---|---|---|
| Repeated bad codes | 1 database query, then 404 from the cache | A database query every time |
| A code created later | Works, because create deletes the entry (and the TTL expires it anyway) | Works |
| Memory | Grows with bad codes, limited by the TTL and `maxmemory` | No extra use |

## Q8

> [Q8] Implement basic rate limiting using IP address. Return appropriate HTTP status code when limit is exceeded. Write tests.

**Summary:** each IP address can make **100 requests per minute**. Request 101 in the same minute gets **`429 Too Many Requests`**. The count is kept in Redis.

**How it works** ([src/middleware/rateLimit.js](src/middleware/rateLimit.js)):

1. Read the client's IP from the request (`req.ip`).
2. `INCR ratelimit:ip:<ip>` in Redis, which adds 1 to that IP's counter.
3. On the first request (count = 1), `EXPIRE ratelimit:ip:<ip> 60` sets a TTL of 1 minute, so the counter deletes itself after a minute and counting starts again from 0.
4. If the count is over 100, stop the request with **429**. Otherwise let it through.

**Response when the limit is exceeded:**

```
HTTP/1.1 429 Too Many Requests
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 0
Retry-After: 59

{"error":"Too many requests, please try again later"}
```

- **`429`** is the HTTP status code meant for "too many requests".
- **`Retry-After`** tells the client how many seconds until it can try again (the counter's remaining TTL).
- **`X-RateLimit-Limit`** and **`X-RateLimit-Remaining`** are sent on every response, so a client can see how many requests it has left.

**Where it runs:** in [src/app.js](src/app.js), for every endpoint, after the request logger (so blocked requests are still logged) and before the routes (so blocked requests never reach the database).

**Settings:** `RATE_LIMIT_MAX` (default `100`) and `RATE_LIMIT_WINDOW_SECONDS` (default `60`).

**Without `REDIS_URL`**, the counter is kept in memory with the same rules (used by the tests). **If Redis is down**, requests are let through instead of blocking every user.

**Tests** ([test/rateLimit.test.js](test/rateLimit.test.js)) use a limit of 3 requests per 2 seconds so they run fast:

1. **An IP over the limit gets 429:** requests 1 to 3 get 200 with `X-RateLimit-Remaining` 2, 1, 0. Request 4 gets 429 with a `Retry-After` header.
2. **Each IP has its own limit:** after one IP is blocked, another IP still gets 200.
3. **The limit resets after the window ends:** a blocked IP gets 200 again after 2 seconds, once the counter's TTL is over.

The tests set a different `X-Forwarded-For` IP for each test, because `app.js` trusts that header (as needed behind Vercel's proxy).

The other tests ([test/integration.test.js](test/integration.test.js)) and the Q2 benchmark send many requests from one IP, so they set a very high `RATE_LIMIT_MAX`.

**Verified with Redis:** 101 requests to `/health` from one machine gave 100 × `200` and 1 × `429`, and Redis held `ratelimit:::1 = 102, TTL 59s` (now named `ratelimit:ip:::1`, see Q9). `::1` is localhost's IPv6 address, and the count is 102 because one more request was sent to read the headers.

## Q9

> [Q9] We can set different limits for different endpoints. Let's do the following:
>
> - Max 10 requests per second per user for `/shorten`.
> - Max 50 requests per second per user for `/redirect`.
>
> In Q8, we did IP-based limits. Here, let's do API key-based limits.

**Summary:** `POST /shorten` allows **10 requests per second** per API key, and `GET /redirect` allows **50 requests per second** per API key. Over the limit, the response is **429 Too Many Requests**, as in Q8.

**How it works:** the Q8 middleware ([src/middleware/rateLimit.js](src/middleware/rateLimit.js)) now takes two extra options:

- **`keyOf`:** who is counted. `byIp` reads the IP (Q8), and `byApiKey` reads the `x-api-key` header (Q9).
- **`name`:** which limit is counted, so `/shorten` and `/redirect` each have their own counter.

The limits are added to the two routes in [src/routes/index.js](src/routes/index.js), with a window of 1 second:

| Endpoint | Limit | Redis counter (TTL 1 s) |
|---|---|---|
| `POST /shorten` | 10 / second per user | `ratelimit:shorten:key:<hash of api key>` |
| `GET /redirect` | 50 / second per user | `ratelimit:redirect:key:<hash of api key>` |
| every endpoint (Q8) | 100 / minute per IP | `ratelimit:ip:<ip>` |

- **Per user, not per IP:** two users on the same IP (an office, or a mobile network) each get their own 10 and 50.
- **The API key is hashed** (SHA-256) before it is used in the Redis key, so the raw key is never stored in Redis.
- **Requests without an API key** are counted by IP instead (`ratelimit:shorten:ip:<ip>`). This covers an anonymous `/shorten` (the key is optional there) and a visitor opening a short link, who has no API key.
- **The Q8 per-IP limit still applies on top of this**, so a request must be within both limits.

**Settings:** `RATE_LIMIT_SHORTEN_PER_SECOND` (default `10`) and `RATE_LIMIT_REDIRECT_PER_SECOND` (default `50`).

**Tests** ([test/apiKeyRateLimit.test.js](test/apiKeyRateLimit.test.js)) use the real limits, 10 and 50. Requests are sent at the same time, so they land in the same second.

1. **`/shorten`:** 11 requests from one user give 10 × `201` and 1 × `429`.
2. **`/redirect`:** 51 requests from one user give 50 × `302` and 1 × `429`.
3. **Per API key, not per IP:** after one user is blocked on `/shorten`, another user from the same IP still gets `201`.
4. **Each endpoint has its own limit:** a user blocked on `/shorten` can still use `/redirect`.
5. **The limit resets after one second:** a blocked user gets `201` again after 1.1 seconds.

All tests pass with the in-memory counter and with Redis (checked 3 times in a row).

**Limitations:**

- **Made-up API keys:** the key is not checked against the database before counting, to avoid a database query on every request. A client sending a different made-up key each time gets a new counter each time. The Q8 per-IP limit (100 per minute) still stops that client.
- **The two limits overlap:** the per-IP limit of 100 per minute is much lower than 50 per second. One user on one IP can briefly reach 50 per second on `/redirect`, but only until their IP has used its 100 requests for that minute. To let users keep up 50 per second, the per-IP limit would need to be raised with `RATE_LIMIT_MAX`.

## Q10

> [Q10] Remember we had a hobby and enterprise plan? Let's add a "free" plan now where the allowed limit is 5 requests per 60 seconds to prevent API abuse.

**Summary:** a user on the new **free** plan can make **5 requests per 60 seconds** in total, across every endpoint. Request 6 gets **429 Too Many Requests**, with a `Retry-After` header saying when the 60 seconds are up. Hobby and enterprise users are not affected.

**The plan:** the `tier` column of `users` now allows `free`, `hobby` and `enterprise` ([src/schemas/user.schema.js](src/schemas/user.schema.js)). Any other value is rejected. `hobby` is still the default, and a user is moved to `free` by setting `tier = 'free'` in the `users` table, the same way as `enterprise`.

**How it works** (`freePlanLimit` in [src/middleware/rateLimit.js](src/middleware/rateLimit.js), added in [src/app.js](src/app.js)):

1. Look up the user by the `x-api-key` header.
2. If the user is not on the free plan (hobby, enterprise, or no valid key), skip this limit.
3. If they are on the free plan, use the Q8/Q9 rate limiter: `INCR ratelimit:free:key:<hash of api key>` in Redis, with a TTL of 60 seconds. Over 5 gives 429.

| Plan | Limit |
|---|---|
| free | **5 requests / 60 s in total** (plus the Q8 and Q9 limits) |
| hobby | Q9: 10 / s on `/shorten`, 50 / s on `/redirect` (plus Q8) |
| enterprise | same as hobby, plus bulk creation |

**One count for all endpoints:** the free limit counts every request together, so for example 3 on `/shorten` and 2 on `/urls` use up the 5.

**Headers show the tightest limit:** a request can pass several limits (per IP, per endpoint, free plan). `X-RateLimit-Limit` and `X-RateLimit-Remaining` now show the limit with the fewest requests left. For a free user that is `5` and the count goes `4, 3, 2, 1, 0`.

**Settings:** `RATE_LIMIT_FREE_MAX` (default `5`) and `RATE_LIMIT_FREE_WINDOW_SECONDS` (default `60`).

**Verified** (one script run, with the in-memory counter and with Redis):

| Check | Result |
|---|---|
| Free user, 6 × `/shorten` | 5 × `201` (remaining 4/5 → 0/5), then `429` with `Retry-After: 60` |
| Free user, 3 × `/shorten` + 3 × `/urls` | `201 201 201 200 200 429` |
| Hobby user, 8 × `/shorten` | 8 × `201` |
| Enterprise user, 8 × `/shorten` | 8 × `201` |
| Create a user with `tier = 'premium'` | rejected (`SequelizeValidationError`) |
| Redis | counter stored as `ratelimit:free:key:<hash>` |

**Cost:** to know a user's plan, each request that sends an API key now looks up the user in the database once.
