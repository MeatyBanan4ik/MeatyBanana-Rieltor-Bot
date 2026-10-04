// Proxy pool: one rotating position per source. A source moves to the next proxy
// after `rotateEvery` requests, or after `switchAfterErrors` consecutive failures
// (the failing proxy then sits out for `cooldownMs` for that source).
import { DIRECT } from './proxy-parse.js';
import { fetchSources } from './proxy-sources.js';
import { fetchViaProxy } from './proxy-transport.js';

export { DIRECT, countryCode, parseProxy, parseProxyList } from './proxy-parse.js';
import { parseProxyList } from './proxy-parse.js';

// Same connectivity endpoint the proxy-extension screens candidates with.
const CHECK_URL = 'https://connectivitycheck.gstatic.com/generate_204';

/** Latency in ms when `proxy` completes a certificate-verified HTTPS request to the check endpoint, else null. */
export async function probeProxy(proxy, { timeoutMs = 8000 } = {}) {
  const started = Date.now();
  try {
    const response = await fetchViaProxy(CHECK_URL, { proxy, connectTimeoutMs: timeoutMs, signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'RieltorWatch/1.0 (proxy check)' } });
    return response.status === 204 ? Date.now() - started : null;
  } catch { return null; }
}

function shuffle(items, random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

class Route {
  constructor(pool, key, index) {
    Object.assign(this, { pool, key, index, used: 0, errors: 0, cooldown: new Map() });
  }
  // One more try than the error threshold, so the request that trips the switch still gets a fresh proxy.
  // With an empty pool (downloads still in flight) there is nothing to switch to: one direct attempt.
  get maxAttempts() { return this.pool.entries.length ? this.pool.switchAfterErrors + 1 : 1; }
  current() {
    const { entries, now } = this.pool;
    if (!entries.length) return null;
    this.index %= entries.length;
    if ((this.cooldown.get(entries[this.index].key) ?? 0) > now()) this.advance('cooldown');
    return entries[this.index];
  }
  advance(reason) {
    const { entries, now, log } = this.pool;
    const from = entries[this.index];
    const time = now();
    let next = -1;
    for (let step = 1; step <= entries.length && next < 0; step++) {
      const candidate = (this.index + step) % entries.length;
      if ((this.cooldown.get(entries[candidate].key) ?? 0) <= time) next = candidate;
    }
    // Everything is cooling down: never stall, reuse whichever recovers first.
    if (next < 0) next = entries.reduce((best, entry, i) =>
      (this.cooldown.get(entry.key) ?? 0) < (this.cooldown.get(entries[best].key) ?? 0) ? i : best, 0);
    this.index = next;
    this.used = 0;
    this.errors = 0;
    if (entries[next] !== from) log.info(`[proxy] ${this.key}: ${from?.label} -> ${entries[next].label} (${reason})`);
  }
  /** Pick the proxy for one request; report the outcome through the returned lease. */
  acquire() {
    if (this.pool.rotateEvery > 0 && this.used >= this.pool.rotateEvery) this.advance('rotation');
    const proxy = this.current();
    if (!proxy) return { proxy: DIRECT, success() {}, failure() {} };
    this.used++;
    return {
      proxy,
      success: () => { if (this.pool.entries[this.index] === proxy) this.errors = 0; },
      failure: () => {
        if (this.pool.entries[this.index] !== proxy) return;
        if (++this.errors < this.pool.switchAfterErrors) return;
        this.cooldown.set(proxy.key, this.pool.now() + this.pool.cooldownMs);
        this.advance(`${this.errors} errors`);
      },
    };
  }
  describe() { return this.pool.entries[this.index]?.label ?? 'direct'; }
}

async function mapLimit(items, limit, work, stopped) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !stopped()) await work(items[next++]);
  }));
}

export class ProxyPool {
  constructor({ entries = [], sources = [], listUrls = [], countries = [], rotateEvery = 20, switchAfterErrors = 3, cooldownMs = 600_000,
    refreshMs = 900_000, screen = true, screenLimit = 300, screenConcurrency = 40, maxListProxies = 50, connectTimeoutMs = 8000,
    now = Date.now, random = Math.random, fetchImpl = globalThis.fetch, download = fetchSources, probe, log = console } = {}) {
    Object.assign(this, { fixed: entries, entries, sources, listUrls, countries, rotateEvery, switchAfterErrors, cooldownMs, refreshMs,
      screen, screenLimit, screenConcurrency, maxListProxies, now, random, fetchImpl, download, log });
    this.probe = probe ?? (entry => probeProxy(entry, { timeoutMs: connectTimeoutMs }));
    this.routes = new Map();
    this.verified = [];
    this.lastRefresh = 0;
    this.refreshing = null;
    this.closed = false;
  }
  route(key) {
    if (!this.routes.has(key)) this.routes.set(key, new Route(this, key, this.routes.size));
    return this.routes.get(key);
  }
  setEntries(entries) {
    const previous = new Map([...this.routes].map(([key, route]) => [key, this.entries[route.index % (this.entries.length || 1)]?.key]));
    this.entries = entries;
    for (const [key, route] of this.routes) {
      const found = entries.findIndex(entry => entry.key === previous.get(key));
      if (found >= 0) route.index = found;
      else { route.index = 0; route.used = 0; route.errors = 0; }
    }
  }
  close() { this.closed = true; }
  refreshDue() {
    return !this.closed && !this.refreshing && (this.sources.length > 0 || this.listUrls.length > 0) && this.now() - this.lastRefresh >= this.refreshMs;
  }
  /** Download, screen and swap in a fresh pool. Safe to call without awaiting; overlapping calls share one run. */
  refresh() {
    if (this.refreshing) return this.refreshing;
    this.lastRefresh = this.now();
    this.refreshing = this.reload().catch(error => this.log.warn(`[proxy] refresh failed: ${error.message}`)).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
  async collect() {
    const found = [];
    if (this.sources.length) {
      try { found.push(...await this.download(this.sources, { fetchImpl: this.fetchImpl, log: this.log, countries: this.countries })); }
      catch (error) { this.log.warn(`[proxy] ${error.message}`); }
    }
    const lists = await Promise.allSettled(this.listUrls.map(async url => {
      const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return parseProxyList((await response.text()).slice(0, 5_000_000));
    }));
    for (const result of lists) {
      if (result.status === 'fulfilled') found.push(...result.value);
      else this.log.warn(`[proxy] list download failed: ${result.reason?.message ?? result.reason}`);
    }
    // Plain lists carry no country, so they drop out when a country filter is set.
    return this.countries.length ? found.filter(entry => this.countries.includes(entry.country)) : found;
  }
  async reload() {
    const downloaded = await this.collect();
    if (!downloaded.length) { this.log.warn('[proxy] no proxies downloaded; keeping the current pool'); return; }
    const taken = new Set(this.fixed.map(entry => entry.key));
    const fresh = downloaded.filter(entry => !taken.has(entry.key) && taken.add(entry.key));
    // Proxies that passed last time are re-checked first; a limit of 0 means every downloaded proxy.
    const known = new Set(this.verified.map(entry => entry.key));
    const ordered = [...this.verified, ...shuffle(fresh.filter(entry => !known.has(entry.key)), this.random)];
    const candidates = this.screenLimit > 0 ? ordered.slice(0, this.screenLimit) : ordered;
    const keep = list => (this.maxListProxies > 0 ? list.slice(0, this.maxListProxies) : list);
    let kept;
    if (this.screen) {
      this.log.info(`[proxy] screening ${candidates.length} candidates`);
      const alive = [];
      const byLatency = () => alive.slice().sort((a, b) => a.latency - b.latency);
      // With no verified pool yet, hand out proxies while the (long) first scan is still running.
      const early = this.verified.length === 0;
      let done = 0;
      await mapLimit(candidates, this.screenConcurrency, async entry => {
        const latency = await this.probe(entry);
        if (latency !== null && latency !== undefined) {
          alive.push({ entry, latency });
          if (early && (alive.length === 1 || alive.length % 25 === 0)) this.setEntries([...this.fixed, ...keep(byLatency()).map(item => item.entry)]);
        }
        if (++done % 10_000 === 0) this.log.info(`[proxy] screened ${done}/${candidates.length}, ${alive.length} work`);
      }, () => this.closed);
      kept = keep(byLatency()).map(item => item.entry);
      if (!kept.length) { this.log.warn(`[proxy] none of ${candidates.length} candidates work; keeping the current pool`); return; }
      this.log.info(`[proxy] ${alive.length}/${candidates.length} work; fastest ${byLatency()[0].latency} ms`);
    } else kept = keep(candidates);
    this.verified = kept;
    this.setEntries([...this.fixed, ...kept]);
    this.log.info(`[proxy] pool: ${this.fixed.length} configured + ${kept.length} downloaded`);
  }
}

/** Build a pool from validated `config.proxy`, or null when proxying is off. */
export function createProxyPool(proxy, { log, fetchImpl, download, probe } = {}) {
  if (!proxy?.enabled) return null;
  return new ProxyPool({ entries: proxy.entries, sources: proxy.sources, listUrls: proxy.listUrls, countries: proxy.countries, rotateEvery: proxy.rotateEvery,
    switchAfterErrors: proxy.switchAfterErrors, cooldownMs: proxy.cooldownSeconds * 1000, refreshMs: proxy.refreshMinutes * 60_000,
    screen: proxy.screen, screenLimit: proxy.screenLimit, screenConcurrency: proxy.screenConcurrency, maxListProxies: proxy.maxListProxies,
    connectTimeoutMs: proxy.connectTimeoutMs, log, fetchImpl, download, probe });
}
