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

// ── proxy rotation ────────────────────────────────────────────────────────────
import { ProxyPool, DIRECT, parseProxy } from '../src/proxy.js';

const quiet = { info() {}, warn() {} };
const proxyRoute = (names, options = {}) => new ProxyPool({
  entries: names.map(name => name === 'direct' ? DIRECT : parseProxy(`http://${name}:8080`)), log: quiet, ...options,
}).route('lun');

test('without a proxy route the fetcher still makes exactly one direct attempt', async () => {
  let calls = 0;
  const fetchPage = makeFetcher({ delayMs: 0, fetchImpl: async () => { calls++; return new Response('Forbidden', { status: 403 }); } });
  await assert.rejects(fetchPage('https://lun.ua/rent'), error => error.status === 403);
  assert.equal(calls, 1);
});

test('after N errors on a proxy the same request moves on to the next one and succeeds', async () => {
  const used = [];
  const proxyFetch = async (url, { proxy }) => {
    used.push(proxy.label);
    return proxy.host === 'bad' ? new Response('Forbidden', { status: 403 }) : new Response('<html>listing</html>');
  };
  const route = proxyRoute(['bad', 'good'], { rotateEvery: 0, switchAfterErrors: 3 });
  const fetchPage = makeFetcher({ delayMs: 0, proxy: route, proxyFetch });
  assert.equal(await fetchPage('https://lun.ua/rent'), '<html>listing</html>');
  assert.deepEqual(used, ['bad:8080', 'bad:8080', 'bad:8080', 'good:8080']);
  used.length = 0;
  await fetchPage('https://lun.ua/rent?page=2');
  assert.deepEqual(used, ['good:8080'], 'the working proxy is kept');
});

test('every proxy failing surfaces the last error so source backoff still applies', async () => {
  let calls = 0;
  const proxyFetch = async () => { calls++; throw new Error('ECONNRESET'); };
  const fetchPage = makeFetcher({ delayMs: 0, proxy: proxyRoute(['a', 'b'], { switchAfterErrors: 2 }), proxyFetch });
  await assert.rejects(fetchPage('https://lun.ua/rent'), error => error instanceof SourceError && /Network error fetching lun\.ua/.test(error.message));
  assert.equal(calls, 3);
});

test('requests rotate across proxies every N requests, including direct as one of the entries', async () => {
  const used = [];
  const proxyFetch = async (url, { proxy }) => { used.push(proxy.label); return new Response('ok'); };
  let direct = 0;
  const fetchPage = makeFetcher({ delayMs: 0, proxy: proxyRoute(['direct', 'p'], { rotateEvery: 2 }), proxyFetch,
    fetchImpl: async () => { direct++; return new Response('ok'); } });
  for (let i = 0; i < 5; i++) await fetchPage('https://lun.ua/rent');
  assert.equal(direct, 3, 'direct entry uses the normal transport');
  assert.deepEqual(used, ['p:8080', 'p:8080']);
});

test('a missing page is not blamed on the proxy and is not retried', async () => {
  let calls = 0;
  const proxyFetch = async () => { calls++; return new Response('Not found', { status: 404 }); };
  const route = proxyRoute(['a', 'b'], { switchAfterErrors: 1, rotateEvery: 0 });
  const fetchPage = makeFetcher({ delayMs: 0, proxy: route, proxyFetch });
  await assert.rejects(fetchPage('https://lun.ua/gone'), error => error.status === 404);
  assert.equal(calls, 1);
  assert.equal(route.describe(), 'a:8080');
});

test('proxy requests keep the bot User-Agent, the manual redirect policy and the connect timeout', async () => {
  const seen = [];
  const proxyFetch = async (url, options) => { seen.push({ url, options }); return seen.length === 1
    ? new Response(null, { status: 302, headers: { location: '/next' } }) : new Response('ok'); };
  const fetchPage = makeFetcher({ delayMs: 0, connectTimeoutMs: 1234, proxy: proxyRoute(['a']), proxyFetch });
  await fetchPage('https://lun.ua/rent');
  assert.deepEqual(seen.map(entry => entry.url), ['https://lun.ua/rent', 'https://lun.ua/next']);
  for (const { options } of seen) {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.connectTimeoutMs, 1234);
    assert.equal(options.proxy.label, 'a:8080');
    assert.match(options.headers['User-Agent'], /^RieltorWatch\/1\.0/);
  }
});
