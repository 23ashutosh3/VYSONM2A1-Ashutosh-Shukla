import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Point the app at a throwaway database before importing it, so the test
// never touches the committed data/url_shortener.db file.
const dir = mkdtempSync(join(tmpdir(), 'url-shortener-test-'));
process.env.DATABASE_PATH = join(dir, 'test.db');
// M2A5 Q8: these tests send many requests from one IP; the rate limit has its
// own tests in rateLimit.test.js.
process.env.RATE_LIMIT_MAX = '100000';

const { default: app } = await import('../src/app.js');
const { findByCode } = await import('../src/models/url.model.js');
const { User } = await import('../src/schemas/index.js');
const { sequelize } = await import('../src/sequelize.js');

const INPUT_URL = 'https://example.com';

// M2A2 Q5: two users, so tests can check who owns a code.
const alice = await User.create({ email: 'alice@example.com', name: 'Alice', api_key: randomBytes(16).toString('hex') });
const bob = await User.create({ email: 'bob@example.com', name: 'Bob', api_key: randomBytes(16).toString('hex') });
// M2A2 Q12: only enterprise users can use bulk creation.
const carol = await User.create({ email: 'carol@example.com', name: 'Carol', api_key: randomBytes(16).toString('hex'), tier: 'enterprise' });

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  // Wait for the server to finish its last request, then close the database,
  // so a request log still being written is not cut off by deleting the file.
  await new Promise((resolve) => server.close(resolve));
  await sequelize.close();
  rmSync(dir, { recursive: true, force: true });
});

test('shortening a URL and following its code redirects to the original', async () => {
  // 1. Call /shorten and store the short code in a variable.
  const shortenResponse = await fetch(`${baseUrl}/shorten`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: INPUT_URL }),
  });

  assert.equal(shortenResponse.status, 201);

  const { short_code: shortCode } = await shortenResponse.json();
  assert.match(shortCode, /^[A-Za-z0-9]{8}$/);

  // 2. Call /redirect with that code and check the redirection.
  //    redirect: 'manual' stops fetch from following it, so the 302 and the
  //    Location header can be inspected directly.
  const redirectResponse = await fetch(`${baseUrl}/redirect?code=${shortCode}`, {
    redirect: 'manual',
  });

  assert.equal(redirectResponse.status, 302);
  assert.equal(redirectResponse.headers.get('location'), INPUT_URL);
});

// M2A2 Q4 (replaces M2A1 Q7): the same URL can have many short codes, so
// sending it twice creates two rows with different codes.
test('shortening the same URL twice returns two different short codes', async () => {
  // A random path makes the URL new on every run, so the first call is a
  // genuine create rather than a hit on a row left by an earlier test.
  const randomUrl = `https://example.com/${randomBytes(8).toString('hex')}`;

  const shorten = () =>
    fetch(`${baseUrl}/shorten`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: randomUrl }),
    });

  // 1. First call creates the row.
  const firstResponse = await shorten();
  assert.equal(firstResponse.status, 201);
  const first = await firstResponse.json();

  // 2. Second call creates another row with a new code.
  const secondResponse = await shorten();
  assert.equal(secondResponse.status, 201);
  const second = await secondResponse.json();

  assert.notEqual(second.short_code, first.short_code);
  assert.equal(second.original_url, randomUrl);
});

// Q8: a code that was never issued should be a 404, not a redirect or a 500.
test('redirecting with a short code that does not exist returns 404', async () => {
  // Codes are 8 alphanumeric characters, so one with a hyphen can never
  // have been generated and is guaranteed to be missing.
  const missingCode = 'no-such-';

  const response = await fetch(`${baseUrl}/redirect?code=${missingCode}`, {
    redirect: 'manual',
  });

  assert.equal(response.status, 404);
  assert.equal(response.headers.get('location'), null);

  const body = await response.json();
  assert.equal(body.error, `No URL found for code "${missingCode}"`);
});

// Q9: DELETE /shorten/:code removes a code so it no longer redirects.
// M2A2 Q5: only the owner can delete, so both calls send alice's api key.
test('deleting a short code removes it', async () => {
  const url = `https://example.com/${randomBytes(8).toString('hex')}`;

  const shortenResponse = await fetch(`${baseUrl}/shorten`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': alice.api_key },
    body: JSON.stringify({ url }),
  });
  assert.equal(shortenResponse.status, 201);
  const { short_code: shortCode } = await shortenResponse.json();

  // 1. Delete it: 204 with an empty body.
  const deleteResponse = await fetch(`${baseUrl}/shorten/${shortCode}`, {
    method: 'DELETE',
    headers: { 'x-api-key': alice.api_key },
  });
  assert.equal(deleteResponse.status, 204);
  assert.equal(await deleteResponse.text(), '');

  // 2. The code no longer redirects.
  const redirectResponse = await fetch(`${baseUrl}/redirect?code=${shortCode}`, {
    redirect: 'manual',
  });
  assert.equal(redirectResponse.status, 404);

  // 3. Shortening the same URL again creates a fresh row instead of
  //    returning the deleted one.
  const reshortenResponse = await fetch(`${baseUrl}/shorten`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  assert.equal(reshortenResponse.status, 201);
});

test('deleting a short code that does not exist returns 404', async () => {
  const missingCode = 'no-such-';

  // M2A3 Q3: a valid api key, so the request gets past requireApiKey.
  const response = await fetch(`${baseUrl}/shorten/${missingCode}`, {
    method: 'DELETE',
    headers: { 'x-api-key': alice.api_key },
  });

  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.error, `No URL found for code "${missingCode}"`);
});

// Q10: further edge cases.

function postShorten(body) {
  return fetch(`${baseUrl}/shorten`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function randomUrl() {
  return `https://example.com/${randomBytes(8).toString('hex')}`;
}

test('shortening without a url returns 400', async () => {
  for (const body of [{}, { url: '' }, { url: '   ' }, { url: 123 }]) {
    const response = await postShorten(body);
    assert.equal(response.status, 400, `body ${JSON.stringify(body)}`);
    assert.equal((await response.json()).error, '"url" is required');
  }
});

test('shortening with url null returns 400', async () => {
  const response = await postShorten({ url: null });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, '"url" is required');
});

test('shortening a non-http(s) URL returns 400', async () => {
  // javascript: and data: would run script in the visitor's browser on redirect.
  for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com']) {
    const response = await postShorten({ url });
    assert.equal(response.status, 400, url);
    assert.equal((await response.json()).error, 'Only http and https URLs can be shortened');
  }
});

test('different URLs get different short codes', async () => {
  const first = await (await postShorten({ url: randomUrl() })).json();
  const second = await (await postShorten({ url: randomUrl() })).json();

  assert.notEqual(first.short_code, second.short_code);
});

// M2A2 Q3: every /redirect call adds 1 to click_count and sets last_accessed_at.
test('redirecting counts clicks and saves the last access time', async () => {
  const { short_code: shortCode } = await (await postShorten({ url: randomUrl() })).json();

  // 1. A new code has no clicks and has never been accessed.
  let row = await findByCode(shortCode);
  assert.equal(row.click_count, 0);
  assert.equal(row.last_accessed_at, null);

  // 2. Redirect 3 times.
  for (let i = 0; i < 3; i += 1) {
    await fetch(`${baseUrl}/redirect?code=${shortCode}`, { redirect: 'manual' });
  }

  // 3. The access time is filled in. M2A5 Q1: only the first redirect
  //    reaches the database; the other two come from the cache, so the
  //    counter is 1, not 3.
  row = await findByCode(shortCode);
  assert.equal(row.click_count, 1);
  assert.match(row.last_accessed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

// M2A2 Q5: the api key in the x-api-key header decides who owns a short code.

function shortenAs(user, url) {
  return fetch(`${baseUrl}/shorten`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': user.api_key },
    body: JSON.stringify({ url }),
  });
}

function deleteAs(user, shortCode) {
  return fetch(`${baseUrl}/shorten/${shortCode}`, {
    method: 'DELETE',
    headers: user ? { 'x-api-key': user.api_key } : {},
  });
}

test('shortening with an api key makes that user the owner', async () => {
  const response = await shortenAs(alice, randomUrl());
  assert.equal(response.status, 201);
  const { short_code: shortCode } = await response.json();

  const row = await findByCode(shortCode);
  assert.equal(row.user_id, alice.id);
});

test('shortening without an api key leaves the code without an owner', async () => {
  const { short_code: shortCode } = await (await postShorten({ url: randomUrl() })).json();

  const row = await findByCode(shortCode);
  assert.equal(row.user_id, null);
});

// M2A3 Q3: requireApiKey stops the request before the delete runs.
test('deleting without an api key returns 401 and keeps the code', async () => {
  const { short_code: shortCode } = await (await shortenAs(alice, randomUrl())).json();

  const response = await deleteAs(null, shortCode);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, 'A valid x-api-key header is required');

  assert.notEqual(await findByCode(shortCode), null);
});

test('deleting a code owned by another user returns 403 and keeps the code', async () => {
  const { short_code: shortCode } = await (await shortenAs(alice, randomUrl())).json();

  const response = await deleteAs(bob, shortCode);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, 'You do not own this short code');

  assert.notEqual(await findByCode(shortCode), null);
});

test('the owner can delete their own code', async () => {
  const { short_code: shortCode } = await (await shortenAs(alice, randomUrl())).json();

  const response = await deleteAs(alice, shortCode);
  assert.equal(response.status, 204);

  assert.equal(await findByCode(shortCode), null);
});

// M2A2 Q8: optional expires_at on /shorten; expired URLs return 410 Gone.

function hoursFromNow(hours) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

test('redirecting with an expired short code returns 410', async () => {
  const { short_code: shortCode } = await (
    await postShorten({ url: randomUrl(), expires_at: hoursFromNow(-1) })
  ).json();

  const response = await fetch(`${baseUrl}/redirect?code=${shortCode}`, { redirect: 'manual' });
  assert.equal(response.status, 410);
  assert.equal(response.headers.get('location'), null);
  assert.equal((await response.json()).error, `Short code "${shortCode}" has expired`);
});

test('redirecting with a short code that has not expired yet still redirects', async () => {
  const { short_code: shortCode } = await (
    await postShorten({ url: randomUrl(), expires_at: hoursFromNow(1) })
  ).json();

  const response = await fetch(`${baseUrl}/redirect?code=${shortCode}`, { redirect: 'manual' });
  assert.equal(response.status, 302);
});

// M2A2 Q9: optional custom_code on /shorten.

test('shortening with a custom code uses that code', async () => {
  const url = randomUrl();
  const customCode = `custom-${randomBytes(4).toString('hex')}`;

  const response = await postShorten({ url, custom_code: customCode });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).short_code, customCode);

  const redirectResponse = await fetch(`${baseUrl}/redirect?code=${customCode}`, { redirect: 'manual' });
  assert.equal(redirectResponse.status, 302);
  assert.equal(redirectResponse.headers.get('location'), url);
});

test('shortening with a custom code that already exists returns 409', async () => {
  const customCode = `custom-${randomBytes(4).toString('hex')}`;

  const first = await postShorten({ url: randomUrl(), custom_code: customCode });
  assert.equal(first.status, 201);

  const second = await postShorten({ url: randomUrl(), custom_code: customCode });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error, `Short code "${customCode}" is not available, try another one`);
});

// Batch: POST /shorten/batch shortens many URLs and reports each one.
test('batch shortening returns 207 and says which URLs failed and why', async () => {
  const takenCode = `custom-${randomBytes(4).toString('hex')}`;
  await postShorten({ url: randomUrl(), custom_code: takenCode });

  const response = await fetch(`${baseUrl}/shorten/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': carol.api_key },
    body: JSON.stringify({
      urls: [{ url: randomUrl() }, { url: randomUrl(), custom_code: takenCode }, { url: 'not-a-url' }],
    }),
  });
  assert.equal(response.status, 207);

  const body = await response.json();
  assert.equal(body.created, 1);
  assert.equal(body.failed, 2);

  const [ok, taken, invalid] = body.results;
  assert.equal(ok.status, 201);
  assert.equal(taken.status, 409);
  assert.equal(taken.error, `Short code "${takenCode}" is not available, try another one`);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.error, '"not-a-url" is not a valid URL');
});

// M2A2 Q13: PATCH /shorten/:code edits expires_at to make a code inactive or active again.

function editAs(user, shortCode, body) {
  return fetch(`${baseUrl}/shorten/${shortCode}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-api-key': user.api_key },
    body: JSON.stringify(body),
  });
}

test('the owner can make a code inactive and then active again', async () => {
  const { short_code: shortCode } = await (await shortenAs(alice, randomUrl())).json();

  // Expiry in the past: the code is inactive.
  const inactive = await editAs(alice, shortCode, { expires_at: hoursFromNow(-1) });
  assert.equal(inactive.status, 200);
  let redirectResponse = await fetch(`${baseUrl}/redirect?code=${shortCode}`, { redirect: 'manual' });
  assert.equal(redirectResponse.status, 410);

  // Expiry removed: the code is active again.
  const active = await editAs(alice, shortCode, { expires_at: null });
  assert.equal(active.status, 200);
  assert.equal((await active.json()).expires_at, null);
  redirectResponse = await fetch(`${baseUrl}/redirect?code=${shortCode}`, { redirect: 'manual' });
  assert.equal(redirectResponse.status, 302);
});

// M2A2 Q15: GET /urls lists all of a user's short codes, page by page.

function listAs(user, query = '') {
  return fetch(`${baseUrl}/urls${query}`, { headers: { 'x-api-key': user.api_key } });
}

test('a user can list all of their short codes page by page', async () => {
  const dave = await User.create({ email: 'dave@example.com', name: 'Dave', api_key: randomBytes(16).toString('hex') });
  const codes = [];
  for (let i = 0; i < 3; i += 1) {
    codes.push((await (await shortenAs(dave, randomUrl())).json()).short_code);
  }
  await shortenAs(bob, randomUrl());

  const first = await (await listAs(dave, '?limit=2')).json();
  assert.equal(first.total, 3);
  assert.deepEqual(first.urls.map((url) => url.short_code), codes.slice(0, 2));
  assert.equal(first.urls[0].user_id, dave.id);
  assert.equal(first.urls[0].has_password, false);
  assert.equal('password_hash' in first.urls[0], false);

  const second = await (await listAs(dave, '?limit=2&page=2')).json();
  assert.deepEqual(second.urls.map((url) => url.short_code), codes.slice(2));
});

// M2A2 Q16: /health reports the server and database status.

test('health check reports the server and database as up', async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', server: 'up', database: 'up' });
});

// M2A5 Q1: after the first redirect, the code -> URL mapping is cached in
// memory, so later redirects do not query the database.

test('redirecting the same code again is served from the cache, not the database', async () => {
  const url = randomUrl();
  const { short_code: shortCode } = await (await postShorten({ url })).json();

  // Every Sequelize call goes through sequelize.query, so wrapping it counts
  // the queries on the url_shortner table while the redirects run. Inserts
  // into request_logs (M2A3 Q1 logs every request) are not counted.
  let queries = 0;
  const originalQuery = sequelize.query;
  sequelize.query = function (sql, ...rest) {
    if (String(sql?.query ?? sql).includes('url_shortner')) queries += 1;
    return originalQuery.call(this, sql, ...rest);
  };

  try {
    // 1. First redirect: not cached yet, so the database is queried.
    let response = await fetch(`${baseUrl}/redirect?code=${shortCode}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), url);
    assert.ok(queries > 0, 'first redirect should query the database');

    // 2. Later redirects: same response, no database query.
    queries = 0;
    for (let i = 0; i < 3; i += 1) {
      response = await fetch(`${baseUrl}/redirect?code=${shortCode}`, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), url);
    }
    assert.equal(queries, 0, 'cached redirects should not query the database');
  } finally {
    sequelize.query = originalQuery;
  }
});
