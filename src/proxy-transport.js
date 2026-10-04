import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { connect as http2Connect } from 'node:http2';
import { MAX_RESPONSE_BYTES, decodeBody, fetchHttp2 } from './http2.js';

// Reads handshake replies from a socket without losing bytes that follow them.
class Reader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.error = null;
    this.wake = null;
    this.onData = chunk => { this.buffer = Buffer.concat([this.buffer, chunk]); this.notify(); };
    this.onClose = () => { this.error ??= new Error('Proxy closed the connection'); this.notify(); };
    this.onError = error => { this.error = error; this.notify(); };
    socket.on('data', this.onData);
    socket.once('close', this.onClose);
    socket.once('error', this.onError);
  }
  notify() { const wake = this.wake; this.wake = null; wake?.(); }
  async until(measure) {
    for (;;) {
      const length = measure(this.buffer);
      if (length) {
        const out = this.buffer.subarray(0, length);
        this.buffer = this.buffer.subarray(length);
        return out;
      }
      if (this.error) throw this.error;
      await new Promise(resolve => { this.wake = resolve; });
    }
  }
  bytes(count) { return this.until(buffer => (buffer.length >= count ? count : 0)); }
  release() {
    this.socket.off('data', this.onData);
    this.socket.off('close', this.onClose);
    this.socket.off('error', this.onError);
    this.socket.pause();
    if (this.buffer.length) this.socket.unshift(this.buffer);
  }
}

function dial(host, port, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const cleanup = () => { socket.off('connect', ready); socket.off('error', fail); signal.removeEventListener('abort', abort); };
    const fail = error => { cleanup(); socket.destroy(); reject(error); };
    const abort = () => fail(signal.reason ?? new Error('Connection aborted'));
    const ready = () => { cleanup(); socket.on('error', () => {}); resolve(socket); };
    socket.once('connect', ready);
    socket.once('error', fail);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
}

async function httpConnect(socket, reader, proxy, host, port) {
  const auth = proxy.username || proxy.password
    ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}\r\n` : '';
  socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
  const head = await reader.until(buffer => {
    const end = buffer.indexOf('\r\n\r\n');
    if (end < 0 && buffer.length > 16_384) throw new Error('Proxy response is too large');
    return end < 0 ? 0 : end + 4;
  });
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.toString('latin1'))?.[1];
  if (status !== '200') throw new Error(`Proxy CONNECT failed${status ? ` (${status})` : ''}`);
}

async function socks5(socket, reader, proxy, host, port) {
  const credentials = Boolean(proxy.username || proxy.password);
  socket.write(Buffer.from(credentials ? [5, 2, 0, 2] : [5, 1, 0]));
  const [version, method] = await reader.bytes(2);
  if (version !== 5 || method === 0xff) throw new Error('SOCKS5 proxy rejected the authentication methods');
  if (method === 2) {
    const user = Buffer.from(proxy.username);
    const pass = Buffer.from(proxy.password);
    if (user.length > 255 || pass.length > 255) throw new Error('SOCKS5 credentials are too long');
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    if ((await reader.bytes(2))[1] !== 0) throw new Error('SOCKS5 authentication failed');
  } else if (method !== 0) throw new Error('SOCKS5 proxy chose an unsupported method');
  const name = Buffer.from(host);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
  const head = await reader.bytes(4);
  if (head[1] !== 0) throw new Error(`SOCKS5 connect failed (code ${head[1]})`);
  const address = head[3] === 1 ? 4 : head[3] === 4 ? 16 : head[3] === 3 ? (await reader.bytes(1))[0] : -1;
  if (address < 0) throw new Error('SOCKS5 proxy sent an unknown address type');
  await reader.bytes(address + 2);
}

// SOCKS4a: the proxy resolves the hostname, so no local DNS lookup leaks the target.
async function socks4(socket, reader, proxy, host, port) {
  socket.write(Buffer.concat([Buffer.from([4, 1, port >> 8, port & 255, 0, 0, 0, 1]),
    Buffer.from(proxy.username ?? ''), Buffer.from([0]), Buffer.from(host), Buffer.from([0])]));
  const reply = await reader.bytes(8);
  if (reply[1] !== 90) throw new Error(`SOCKS4 connect failed (code ${reply[1]})`);
}

const HANDSHAKES = { http: httpConnect, socks5, socks4 };

/** A raw TCP socket tunneled through `proxy` to host:port. */
export async function openTunnel(proxy, host, port, signal) {
  const socket = await dial(proxy.host, proxy.port, signal);
  const reader = new Reader(socket);
  const abort = () => socket.destroy(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    await HANDSHAKES[proxy.protocol](socket, reader, proxy, host, port);
    reader.release();
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally { signal.removeEventListener('abort', abort); }
}

function secure(socket, host, protocols, signal, tlsOptions) {
  return new Promise((resolve, reject) => {
    // Certificate and hostname verification stay on: the proxy only carries ciphertext.
    const secured = tls.connect({ ...tlsOptions, socket, servername: host, ALPNProtocols: protocols });
    const cleanup = () => { secured.off('secureConnect', ready); secured.off('error', fail); signal.removeEventListener('abort', abort); };
    const fail = error => { cleanup(); secured.destroy(); reject(error); };
    const abort = () => fail(signal.reason ?? new Error('TLS handshake aborted'));
    const ready = () => { cleanup(); secured.on('error', () => {}); resolve(secured); };
    secured.once('secureConnect', ready);
    secured.once('error', fail);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
}

function requestHttp1(url, socket, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const outgoing = { ...Object.fromEntries(new Headers(headers).entries()), 'accept-encoding': 'gzip, deflate, br', connection: 'close' };
    const request = https.request(url, { method: 'GET', headers: outgoing, defaultPort: 443, createConnection: () => socket, signal });
    const fail = error => { socket.destroy(); reject(error); };
    request.once('error', fail);
    request.once('response', response => {
      const chunks = [];
      let size = 0;
      let complete = false;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) { fail(new Error('Response exceeds the 20 MB limit')); return; }
        chunks.push(chunk);
      });
      response.once('error', fail);
      response.once('close', () => { if (!complete) fail(new Error('Response closed before completion')); });
      response.once('end', () => {
        complete = true;
        socket.destroy();
        try {
          const body = decodeBody(Buffer.concat(chunks, size), response.headers['content-encoding']);
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers)) for (const entry of [].concat(value)) responseHeaders.append(name, String(entry));
          const status = response.statusCode;
          resolve({ ok: status >= 200 && status < 300, status, headers: responseHeaders, text: async () => body });
        } catch (error) { reject(error); }
      });
    });
    request.end();
  });
}

/**
 * fetch()-compatible GET through a proxy tunnel. OLX is served over HTTP/2 (see http2.js);
 * every other host uses HTTP/1.1. Redirects are returned to the caller, as with fetchHttp2.
 */
export async function fetchViaProxy(url, { proxy, signal, headers, connectTimeoutMs = 8000, tlsOptions } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Proxy transport requires an HTTPS URL without credentials');
  const setup = signal ? AbortSignal.any([signal, AbortSignal.timeout(connectTimeoutMs)]) : AbortSignal.timeout(connectTimeoutMs);
  const http2 = /(^|\.)olx\.ua$/.test(target.hostname);
  const tunnel = await openTunnel(proxy, target.hostname, Number(target.port) || 443, setup);
  let secured;
  try { secured = await secure(tunnel, target.hostname, [http2 ? 'h2' : 'http/1.1'], setup, tlsOptions); }
  catch (error) { tunnel.destroy(); throw error; }
  if (http2) return fetchHttp2(url, { signal, headers, connectImpl: origin => http2Connect(origin, { createConnection: () => secured }) });
  return requestHttp1(url, secured, { headers, signal });
}
