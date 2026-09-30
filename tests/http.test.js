import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFetcher, SourceError } from '../src/http.js';

test('HTTP errors preserve status and numeric Retry-After for source backoff', async () => {
  const fetchPage = makeFetcher({ delayMs: 0, fetchImpl: async () => new Response('Slow down', {
    status: 429, headers: { 'retry-after': '90' },
  }) });
  await assert.rejects(fetchPage('https://dom.ria.com/rent'), error =>
    error instanceof SourceError && error.status === 429 && error.retryAfter === 90);
});

test('date-based Retry-After is converted to a future backoff duration', async () => {
  const future = new Date(Date.now() + 120000).toUTCString();
  const fetchPage = makeFetcher({ delayMs: 0, fetchImpl: async () => new Response('Unavailable', {
    status: 503, headers: { 'retry-after': future },
  }) });
  await assert.rejects(fetchPage('https://lun.ua/rent'), error =>
    error.status === 503 && error.retryAfter > 118 && error.retryAfter <= 120);
});

test('HTTP 403 and successful challenge pages are reported without bypass attempts', async () => {
  for (const response of [new Response('Forbidden', { status: 403 }), new Response('<title>Just a moment...</title><script>cf-chl-test</script>')]) {
    let calls = 0;
    const fetchPage = makeFetcher({ delayMs: 0, fetchImpl: async () => { calls++; return response; } });
    await assert.rejects(fetchPage('https://www.olx.ua/rent'), error => error.status === 403);
    assert.equal(calls, 1);
  }
});

test('redirects cannot escape trusted providers or reach local network addresses', async () => {
  for (const target of ['http://127.0.0.1/internal', 'https://olx.ua.evil.example/rent', 'https://user:password@lun.ua/rent', 'https://lun.ua:8000/rent']) {
    const requested = [];
    const fetchPage = makeFetcher({ delayMs: 0, fetchImpl: async (url, options) => {
      requested.push(url);
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: target } });
    } });
    await assert.rejects(fetchPage('https://www.olx.ua/rent'), SourceError);
    assert.deepEqual(requested, ['https://www.olx.ua/rent']);
  }
});

test('allowed relative redirects resolve normally and preserve readable HTML', async () => {
  const requested = [];
  const fetchPage = makeFetcher({ delayMs: 0, fetchImpl: async url => {
    requested.push(url);
    return requested.length === 1 ? new Response(null, { status: 301, headers: { location: '/uk/rent' } }) : new Response('<h1>Оренда</h1>');
  } });
  assert.equal(await fetchPage('https://dom.ria.com/rent'), '<h1>Оренда</h1>');
  assert.deepEqual(requested, ['https://dom.ria.com/rent', 'https://dom.ria.com/uk/rent']);
});

test('network errors and untrusted starting URLs never expose request secrets', async () => {
  let calls = 0;
  const fetchPage = makeFetcher({ delayMs: 0, fetchImpl: async () => { calls++; throw new Error('private diagnostic token'); } });
  await assert.rejects(fetchPage('https://localhost/test'), /Invalid source URL/);
  assert.equal(calls, 0);
  await assert.rejects(fetchPage('https://olx.ua/rent'), error => error.message === 'Network error fetching olx.ua');
  assert.equal(calls, 1);
});

test('redirect loops stop after the bounded number of requests', async () => {
  let calls = 0;
  const fetchPage = makeFetcher({ delayMs: 0, fetchImpl: async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location: '/same-page' } });
  } });
  await assert.rejects(fetchPage('https://lun.ua/rent'), SourceError);
  assert.ok(calls <= 6);
});
