import { connect } from 'node:http2';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

export function decodeBody(body, encoding) {
  for (const type of String(encoding || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean).reverse()) {
    const options = { maxOutputLength: MAX_RESPONSE_BYTES };
    if (type === 'gzip') body = gunzipSync(body, options);
    else if (type === 'deflate') body = inflateSync(body, options);
    else if (type === 'br') body = brotliDecompressSync(body, options);
    else if (type !== 'identity') throw new Error(`Unsupported HTTP/2 content encoding: ${type}`);
  }
  return body.toString('utf8');
}

// OLX currently serves its public pages over HTTP/2 while rejecting HTTP/1.1.
// Keep the same honest bot headers; redirects remain under the caller's URL checks.
export function fetchHttp2(url, { signal, headers, redirect = 'manual', connectImpl = connect } = {}) {
  return new Promise((resolve, reject) => {
    let session;
    let request;
    let finished = false;
    let ended = false;
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      // Each session owns only this request. Tear it down on every exit path.
      request?.destroy();
      session?.destroy();
      if (error) reject(error); else resolve(result);
    };
    const abort = () => finish(signal.reason || new DOMException('The request was aborted', 'AbortError'));
    if (signal?.aborted) { abort(); return; }
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('HTTP/2 requires an HTTPS URL without credentials');
      if (redirect !== 'manual') throw new Error('HTTP/2 transport supports manual redirects only');
      const outgoing = Object.fromEntries(new Headers(headers).entries());
      // HTTP/1 connection headers are forbidden in HTTP/2.
      for (const name of ['connection', 'host', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']) delete outgoing[name];
      signal?.addEventListener('abort', abort, { once: true });
      session = connectImpl(parsed.origin);
      session.on('error', error => finish(error));
      session.on('close', () => { if (!ended) finish(new Error('HTTP/2 session closed before the response completed')); });
      session.once('connect', () => {
        if (finished) return;
        if (session.alpnProtocol !== 'h2') { finish(new Error('The server did not negotiate HTTP/2')); return; }
        try {
          request = session.request({ ...outgoing, ':method': 'GET', ':path': `${parsed.pathname}${parsed.search}` });
          const chunks = [];
          let size = 0;
          let status;
          let responseHeaders;
          request.on('error', error => finish(error));
          request.on('aborted', () => finish(new Error('HTTP/2 response was aborted')));
          request.on('close', () => { if (!ended) finish(new Error('HTTP/2 response closed before completion')); });
          request.on('response', incoming => {
            try {
              status = Number(incoming[':status']);
              responseHeaders = new Headers();
              for (const [name, value] of Object.entries(incoming)) {
                if (name.startsWith(':') || value === undefined) continue;
                for (const entry of [].concat(value)) responseHeaders.append(name, String(entry));
              }
            } catch (error) { finish(error); }
          });
          request.on('data', chunk => {
            if (finished) return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buffer.length;
            if (size > MAX_RESPONSE_BYTES) { finish(new Error('HTTP/2 response exceeds the 20 MB limit')); return; }
            chunks.push(buffer);
          });
          request.on('end', () => {
            if (finished) return;
            ended = true;
            try {
              if (!Number.isInteger(status) || !responseHeaders) throw new Error('HTTP/2 response has no status');
              const body = decodeBody(Buffer.concat(chunks, size), responseHeaders.get('content-encoding'));
              finish(undefined, { ok: status >= 200 && status < 300, status, headers: responseHeaders, text: async () => body });
            } catch (error) { finish(error); }
          });
          request.end();
        } catch (error) { finish(error); }
      });
    } catch (error) { finish(error); }
  });
}
