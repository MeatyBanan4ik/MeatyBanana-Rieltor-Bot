import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { fetchHttp2 } from '../src/http2.js';

function transport(reply = stream => { stream.emit('response', { ':status': 200 }); stream.emit('end'); }, protocol = 'h2') {
  const session = new EventEmitter();
  const stream = new EventEmitter();
  session.alpnProtocol = protocol;
  session.destroy = () => { session.destroyed = true; };
  stream.destroy = () => { stream.destroyed = true; };
  stream.end = () => queueMicrotask(() => reply(stream, session));
  session.request = headers => { session.requestHeaders = headers; return stream; };
  const connectImpl = origin => { session.origin = origin; queueMicrotask(() => session.emit('connect')); return session; };
  return { session, stream, connectImpl };
}

test('HTTP/2 sends an honest GET and returns readable HTML with clean headers', async () => {
  const mock = transport(stream => {
    stream.emit('response', { ':status': 200, 'content-type': 'text/html', 'set-cookie': ['a=1', 'b=2'] });
    stream.emit('data', Buffer.from('<h1>Оренда</h1>'));
    stream.emit('end');
  });
  const result = await fetchHttp2('https://www.olx.ua/uk/rent?city=odesa#ignored', {
    connectImpl: mock.connectImpl, headers: { 'User-Agent': 'RieltorWatch/1.0', Connection: 'keep-alive' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.ok, true);
  assert.equal(await result.text(), '<h1>Оренда</h1>');
  assert.equal(result.headers.get('content-type'), 'text/html');
  assert.equal([...result.headers.keys()].some(name => name.startsWith(':')), false);
  assert.equal(mock.session.origin, 'https://www.olx.ua');
  assert.deepEqual(mock.session.requestHeaders, { 'user-agent': 'RieltorWatch/1.0', ':method': 'GET', ':path': '/uk/rent?city=odesa' });
  assert.equal(mock.session.destroyed, true);
  assert.equal(mock.stream.destroyed, true);
});

test('HTTP/2 leaves redirects and denied responses for the caller to handle', async () => {
  for (const status of [302, 403, 429]) {
    const mock = transport(stream => { stream.emit('response', { ':status': status, location: '/next', 'retry-after': '60' }); stream.emit('end'); });
    const result = await fetchHttp2('https://www.olx.ua/', { connectImpl: mock.connectImpl });
    assert.equal(result.status, status);
    assert.equal(result.ok, false);
    assert.equal(result.headers.get('location'), '/next');
    assert.equal(result.headers.get('retry-after'), '60');
  }
});

test('HTTP/2 decodes gzip, deflate and Brotli bodies', async () => {
  for (const [encoding, compress] of [['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync]]) {
    const mock = transport(stream => {
      stream.emit('response', { ':status': 200, 'content-encoding': encoding });
      stream.emit('data', compress(Buffer.from('Квартира в Одесі')));
      stream.emit('end');
    });
    const result = await fetchHttp2('https://www.olx.ua/', { connectImpl: mock.connectImpl });
    assert.equal(await result.text(), 'Квартира в Одесі');
  }
});

test('HTTP/2 rejects a peer that does not negotiate h2 and closes its session', async () => {
  const mock = transport(undefined, 'http/1.1');
  await assert.rejects(fetchHttp2('https://www.olx.ua/', { connectImpl: mock.connectImpl }), /did not negotiate HTTP\/2/);
  assert.equal(mock.session.requestHeaders, undefined);
  assert.equal(mock.session.destroyed, true);
});

test('HTTP/2 cancellation before connecting never opens a session', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(fetchHttp2('https://www.olx.ua/', { signal: controller.signal, connectImpl: () => { calls++; } }), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('HTTP/2 cancellation during a response destroys the request and session', async () => {
  const controller = new AbortController();
  const mock = transport(stream => { stream.emit('response', { ':status': 200 }); controller.abort(); });
  await assert.rejects(fetchHttp2('https://www.olx.ua/', { signal: controller.signal, connectImpl: mock.connectImpl }), { name: 'AbortError' });
  assert.equal(mock.session.destroyed, true);
  assert.equal(mock.stream.destroyed, true);
});

test('HTTP/2 stream errors and premature closure reject and release the session', async () => {
  for (const event of ['error', 'aborted', 'close']) {
    const mock = transport(stream => stream.emit(event, new Error('Connection lost')));
    await assert.rejects(fetchHttp2('https://www.olx.ua/', { connectImpl: mock.connectImpl }));
    assert.equal(mock.session.destroyed, true);
    assert.equal(mock.stream.destroyed, true);
  }
});

test('HTTP/2 session failures and closure reject without leaving an open request', async () => {
  for (const event of ['error', 'close']) {
    const mock = transport((stream, session) => session.emit(event, new Error('Connection lost')));
    await assert.rejects(fetchHttp2('https://www.olx.ua/', { connectImpl: mock.connectImpl }));
    assert.equal(mock.session.destroyed, true);
    assert.equal(mock.stream.destroyed, true);
  }
});

test('HTTP/2 enforces its response limit on both transferred and decompressed bodies', async () => {
  const oversized = Buffer.alloc(20 * 1024 * 1024 + 1, 65);
  for (const compressed of [false, true]) {
    const mock = transport(stream => {
      stream.emit('response', { ':status': 200, ...(compressed ? { 'content-encoding': 'gzip' } : {}) });
      stream.emit('data', compressed ? gzipSync(oversized) : oversized);
      stream.emit('end');
    });
    await assert.rejects(fetchHttp2('https://www.olx.ua/', { connectImpl: mock.connectImpl }));
    assert.equal(mock.session.destroyed, true);
  }
});

test('HTTP/2 rejects corrupt compression and unsupported request options', async () => {
  const mock = transport(stream => {
    stream.emit('response', { ':status': 200, 'content-encoding': 'gzip' });
    stream.emit('data', Buffer.from('broken'));
    stream.emit('end');
  });
  await assert.rejects(fetchHttp2('https://www.olx.ua/', { connectImpl: mock.connectImpl }));
  for (const url of ['http://www.olx.ua/', 'https://user:pass@www.olx.ua/']) {
    await assert.rejects(fetchHttp2(url), /HTTPS URL without credentials/);
  }
  await assert.rejects(fetchHttp2('https://www.olx.ua/', { redirect: 'follow' }), /manual redirects only/);
});
