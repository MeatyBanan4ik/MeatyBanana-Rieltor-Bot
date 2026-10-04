import { setTimeout as sleep } from 'node:timers/promises';
import { fetchHttp2 } from './http2.js';
import { fetchViaProxy } from './proxy-transport.js';

export class SourceError extends Error {
  constructor(message, status, retryAfter = 0) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

const allowed = value => value.protocol === 'https:' && !value.username && !value.password && (!value.port || value.port==='443') &&
  ['dom.ria.com','lun.ua','olx.ua'].some(host=>value.hostname===host||value.hostname.endsWith(`.${host}`));
// Failures that say "this proxy (or its IP) is not working" rather than "this page does not exist".
const proxyFault = error => error.status === undefined || [403, 429].includes(error.status) || error.status >= 500;

/** `proxy` is a ProxyPool route; without it the fetcher makes exactly one direct attempt. */
export function makeFetcher({ timeoutMs = 20000, delayMs = 1500, fetchImpl, proxy = null, proxyFetch = fetchViaProxy, connectTimeoutMs } = {}) {
  let lastRequest = 0;
  async function attempt(parsed, via) {
    const delay = delayMs - (Date.now() - lastRequest);
    if (delay > 0) await sleep(delay);
    lastRequest = Date.now();
    let response;
    try {
      let current=parsed;
      for(let redirect=0;redirect<6;redirect++) {
      // OLX serves public pages over HTTP/2 while its CDN rejects Node's
      // HTTP/1.1 requests. Preserve our identifying User-Agent and normal TLS.
      const transport=via ?? fetchImpl ?? (/(^|\.)olx\.ua$/.test(current.hostname) ? fetchHttp2 : fetch);
      response = await transport(current.href,{redirect:'manual',signal:AbortSignal.timeout(timeoutMs),headers:{
        'User-Agent':'RieltorWatch/1.0 (personal apartment rental monitor)',
        'Accept':'text/html,application/xhtml+xml', 'Accept-Language':'uk,ru;q=0.9,en;q=0.5'
      }});
      if(![301,302,303,307,308].includes(response.status)) break;
      const location=response.headers.get('location');
      if(!location) throw new SourceError('Redirect without a location');
      current=new URL(location,current);
      if(!allowed(current)) throw new SourceError('Redirect to an unsupported host');
      if(redirect===5) throw new SourceError('Too many redirects');
      }
    } catch { throw new SourceError(`Network error fetching ${parsed.hostname}`); }
    if (!response.ok) {
      const header = response.headers.get('retry-after');
      const seconds = Number(header) || Math.max(0,(Date.parse(header)-Date.now())/1000) || 0;
      throw new SourceError(`HTTP ${response.status} from ${parsed.hostname}`,response.status,seconds);
    }
    const text = await response.text();
    if (/cf-chl-|<title>[^<]*(?:just a moment|access denied|captcha)/i.test(text)) throw new SourceError(`Access challenge from ${parsed.hostname}`,403);
    return text;
  }
  return async function fetchPage(url) {
    const parsed = new URL(url);
    if (!allowed(parsed)) throw new SourceError('Invalid source URL');
    if (!proxy) return attempt(parsed);
    let failure;
    for (let n = 0; n < proxy.maxAttempts; n++) {
      const lease = proxy.acquire();
      const via = lease.proxy.direct ? undefined : (href, options) => proxyFetch(href, { ...options, proxy: lease.proxy, connectTimeoutMs });
      try {
        const text = await attempt(parsed, via);
        lease.success();
        return text;
      } catch (error) {
        if (!proxyFault(error)) { lease.success(); throw error; }
        lease.failure();
        failure = error;
      }
    }
    throw failure;
  };
}
