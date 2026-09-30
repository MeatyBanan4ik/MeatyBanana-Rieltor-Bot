import { setTimeout as delay } from 'node:timers/promises';
import { discoverDomria, parseDomriaDetail } from './domria.js';
import { discoverLun, parseLunDetail } from './lun.js';
import { discoverOlx, parseOlxDetail } from './olx.js';

export { CITY_PRESETS, resolveCity } from './presets.js';
export { ProviderParseError } from './shared.js';

export function createProvider(config, { fetchPage, log = () => {} }) {
  if (typeof fetchPage !== 'function') throw new TypeError('fetchPage is required');
  const source = { maxPages: 3, maxListings: 60, requestDelayMs: 1500, ...config };
  if (!['domria', 'lun', 'olx'].includes(source.kind)) throw new TypeError(`Unsupported source kind: ${source.kind}`);
  const cache = new Map();
  let lastRequest = 0;
  const request = async url => {
    const remaining = source.requestDelayMs - (Date.now() - lastRequest);
    if (remaining > 0) await delay(remaining);
    lastRequest = Date.now();
    return fetchPage(url);
  };
  return {
    async discover() {
      cache.clear();
      if (source.kind === 'domria') return discoverDomria(source, request);
      if (source.kind === 'lun') return discoverLun(source, request, cache);
      return discoverOlx(source, request);
    },
    async hydrate(ref) {
      if (cache.has(String(ref.id))) return cache.get(String(ref.id));
      const html = await request(ref.url);
      if (source.kind === 'lun') return parseLunDetail(html, ref, source.id);
      return source.kind === 'domria' ? parseDomriaDetail(html, ref, source.id) : parseOlxDetail(html, ref, source.id);
    },
  };
}
