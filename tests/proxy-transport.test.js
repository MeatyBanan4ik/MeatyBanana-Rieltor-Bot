import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import { gzipSync } from 'node:zlib';
import { fetchViaProxy } from '../src/proxy-transport.js';
import { parseProxy } from '../src/proxy.js';

const key = readFileSync(new URL('./fixtures/proxy-test-key.pem', import.meta.url));
const cert = readFileSync(new URL('./fixtures/proxy-test-cert.pem', import.meta.url));
const tlsOptions = { ca: cert };
const open = new WeakMap();
const listen = server => new Promise(resolve => {
  const sockets = new Set();
  open.set(server, sockets);
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const close = server => new Promise(resolve => { server.close(resolve); for (const socket of open.get(server) ?? []) socket.destroy(); });
const pipe = (a, b) => { a.pipe(b); b.pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); };

// The "site": TLS with ALPN h2 + http/1.1. Redirects, gzip and a 403 are reachable by path.
async function startSite(t) {
  const seen = [];
  const server = createSecureServer({ key, cert, allowHTTP1: true });
  server.on('request', (req, res) => {
    seen.push({ path: req.url, version: req.httpVersion, headers: req.headers });
    if (req.url === '/redirect') { res.writeHead(302, { location: '/final' }); res.end(); return; }
    if (req.url === '/denied') { res.writeHead(403, { 'content-type': 'text/html' }); res.end('Forbidden'); return; }
    if (req.url === '/gzip') { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(gzipSync('<html>сжато</html>')); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html>ok ${req.httpVersion}</html>`);
  });
  const port = await listen(server);
  t.after(() => close(server));
  return { port, seen };
}

// Test proxies ignore the requested target and tunnel to the local site instead.
async function startHttpProxy(t, site, { status = 200, requireAuth } = {}) {
  const requests = [];
  const server = http.createServer();
  server.on('connect', (req, client, head) => {
    requests.push({ target: req.url, auth: req.headers['proxy-authorization'] });
    if (requireAuth && req.headers['proxy-authorization'] !== requireAuth) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
    if (status !== 200) { client.end(`HTTP/1.1 ${status} Nope\r\n\r\n`); return; }
    const upstream = net.connect(site.port, '127.0.0.1', () => { client.write('HTTP/1.1 200 Connection established\r\n\r\n'); upstream.write(head); pipe(client, upstream); });
    upstream.on('error', () => client.destroy());
  });
  const port = await listen(server);
  t.after(() => close(server));
  return { port, requests };
}

async function startSocks(t, site, version, { auth } = {}) {
  const requests = [];
  const server = net.createServer(client => {
    client.on('error', () => {});
    let stage = 'hello';
    let buffer = Buffer.alloc(0);
    const open = (host, port, reply) => {
      requests.push({ host, port });
      const upstream = net.connect(site.port, '127.0.0.1', () => { client.write(reply); pipe(client, upstream); });
      upstream.on('error', () => client.destroy());
    };
    client.on('data', function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (version === 4) {
        const end = buffer.indexOf(0, 8);
        const hostEnd = end < 0 ? -1 : buffer.indexOf(0, end + 1);
        if (hostEnd < 0) return;
        client.off('data', onData);
        open(buffer.subarray(end + 1, hostEnd).toString(), buffer.readUInt16BE(2), Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]));
        return;
      }
      if (stage === 'hello' && buffer.length >= 2 + buffer[1]) {
        const methods = [...buffer.subarray(2, 2 + buffer[1])];
        buffer = buffer.subarray(2 + buffer[1]);
        if (auth && !methods.includes(2)) { client.end(Buffer.from([5, 0xff])); return; }
        client.write(Buffer.from([5, auth ? 2 : 0]));
        stage = auth ? 'auth' : 'request';
      }
      if (stage === 'auth' && buffer.length >= 2 && buffer.length >= 3 + buffer[1] + buffer[2 + buffer[1]]) {
        const user = buffer.subarray(2, 2 + buffer[1]).toString();
        const pass = buffer.subarray(3 + buffer[1], 3 + buffer[1] + buffer[2 + buffer[1]]).toString();
        buffer = Buffer.alloc(0);
        client.write(Buffer.from([1, `${user}:${pass}` === auth ? 0 : 1]));
        stage = 'request';
        if (`${user}:${pass}` !== auth) client.end();
      }
      if (stage === 'request' && buffer.length >= 5 && buffer.length >= 7 + buffer[4]) {
        client.off('data', onData);
        // atyp 3 = domain name: the target hostname must reach the proxy unresolved.
        open(buffer.subarray(5, 5 + buffer[4]).toString(), buffer.readUInt16BE(5 + buffer[4]), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      }
    });
  });
  const port = await listen(server);
  t.after(() => close(server));
  return { port, requests };
}

const headers = { 'User-Agent': 'RieltorWatch/1.0 (test)', Accept: 'text/html' };
const proxyAt = (port, scheme = 'http', credentials = '') => parseProxy(`${scheme}://${credentials}127.0.0.1:${port}`);
const via = (url, proxy, extra = {}) => fetchViaProxy(url, { proxy, headers, signal: AbortSignal.timeout(5000), tlsOptions, ...extra });

test('HTTP CONNECT tunnel carries a verified TLS HTTP/1.1 request with the bot headers', async t => {
  const site = await startSite(t);
  const proxy = await startHttpProxy(t, site);
  const response = await via('https://dom.ria.com/uk/arenda/?page=2', proxyAt(proxy.port));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>ok 1.1</html>');
  assert.deepEqual(proxy.requests.map(r => r.target), ['dom.ria.com:443']);
  assert.equal(site.seen[0].path, '/uk/arenda/?page=2');
  assert.equal(site.seen[0].headers['user-agent'], 'RieltorWatch/1.0 (test)');
  assert.equal(site.seen[0].headers.host, 'dom.ria.com');
});

test('OLX goes over HTTP/2 inside the tunnel', async t => {
  const site = await startSite(t);
  const proxy = await startHttpProxy(t, site);
  const response = await via('https://www.olx.ua/uk/list/', proxyAt(proxy.port));
  assert.equal(await response.text(), '<html>ok 2.0</html>');
  assert.deepEqual(proxy.requests.map(r => r.target), ['www.olx.ua:443']);
});

test('proxy credentials are sent as Basic auth and rejected credentials fail without leaking them', async t => {
  const site = await startSite(t);
  const expected = `Basic ${Buffer.from('user:s3cret').toString('base64')}`;
  const proxy = await startHttpProxy(t, site, { requireAuth: expected });
  assert.equal((await via('https://dom.ria.com/', proxyAt(proxy.port, 'http', 'user:s3cret@'))).status, 200);
  assert.equal(proxy.requests[0].auth, expected);
  await assert.rejects(via('https://dom.ria.com/', proxyAt(proxy.port, 'http', 'user:wrong@')), error =>
    /Proxy CONNECT failed \(407\)/.test(error.message) && !/wrong|s3cret/.test(error.message));
});

test('a proxy that refuses CONNECT is a plain error', async t => {
  const site = await startSite(t);
  const proxy = await startHttpProxy(t, site, { status: 502 });
  await assert.rejects(via('https://dom.ria.com/', proxyAt(proxy.port)), /Proxy CONNECT failed \(502\)/);
});

test('SOCKS5 (anonymous and username/password) and SOCKS4a tunnel to the unresolved hostname', async t => {
  const site = await startSite(t);
  const anonymous = await startSocks(t, site, 5);
  assert.equal(await (await via('https://dom.ria.com/', proxyAt(anonymous.port, 'socks5'))).text(), '<html>ok 1.1</html>');
  assert.deepEqual(anonymous.requests, [{ host: 'dom.ria.com', port: 443 }]);
  const authed = await startSocks(t, site, 5, { auth: 'bot:pa55' });
  assert.equal((await via('https://www.olx.ua/', proxyAt(authed.port, 'socks5', 'bot:pa55@'))).status, 200);
  assert.deepEqual(authed.requests, [{ host: 'www.olx.ua', port: 443 }]);
  await assert.rejects(via('https://dom.ria.com/', proxyAt(authed.port, 'socks5', 'bot:bad@')), /SOCKS5 authentication failed/);
  await assert.rejects(via('https://dom.ria.com/', proxyAt(authed.port, 'socks5')), /rejected the authentication methods/);
  const legacy = await startSocks(t, site, 4);
  assert.equal((await via('https://dom.ria.com/', proxyAt(legacy.port, 'socks4'))).status, 200);
  assert.deepEqual(legacy.requests, [{ host: 'dom.ria.com', port: 443 }]);
});

test('redirects, error statuses and compressed bodies are returned to the caller unchanged', async t => {
  const site = await startSite(t);
  const proxy = await startHttpProxy(t, site);
  const redirect = await via('https://dom.ria.com/redirect', proxyAt(proxy.port));
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/final');
  const denied = await via('https://dom.ria.com/denied', proxyAt(proxy.port));
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);
  assert.equal(await (await via('https://dom.ria.com/gzip', proxyAt(proxy.port))).text(), '<html>сжато</html>');
});

test('TLS verification stays on: an untrusted certificate is refused even through a working tunnel', async t => {
  const site = await startSite(t);
  const proxy = await startHttpProxy(t, site);
  await assert.rejects(via('https://dom.ria.com/', proxyAt(proxy.port), { tlsOptions: {} }), /self.signed|unable to verify|certificate/i);
  await assert.rejects(via('https://lun.ua/', proxyAt(proxy.port)), /altnames|hostname|certificate/i);
});

test('dead proxies, silent proxies and aborted requests reject promptly', async t => {
  const dead = net.createServer();
  const deadPort = await listen(dead);
  await close(dead);
  await assert.rejects(via('https://dom.ria.com/', proxyAt(deadPort)), /ECONNREFUSED/);
  const silent = net.createServer(() => {});
  const silentPort = await listen(silent);
  t.after(() => close(silent));
  const started = Date.now();
  await assert.rejects(via('https://dom.ria.com/', proxyAt(silentPort), { connectTimeoutMs: 200 }), /timeout|aborted/i);
  assert.ok(Date.now() - started < 3000);
  const controller = new AbortController();
  const pending = via('https://dom.ria.com/', proxyAt(silentPort), { signal: controller.signal, connectTimeoutMs: 5000 });
  setTimeout(() => controller.abort(new Error('cancelled')), 50);
  await assert.rejects(pending, /cancelled/);
});

test('only HTTPS URLs without credentials are tunneled', async () => {
  const proxy = proxyAt(1);
  await assert.rejects(fetchViaProxy('http://dom.ria.com/', { proxy }), /HTTPS/);
  await assert.rejects(fetchViaProxy('https://u:p@dom.ria.com/', { proxy }), /HTTPS/);
});
