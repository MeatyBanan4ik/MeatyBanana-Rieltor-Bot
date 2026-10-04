import { parseProxy, parseProxyList } from './proxy-parse.js';

// Public proxy lists, the same registry the proxy-extension uses (sources.js).
// Every fetcher resolves to entries shaped like parseProxy() plus { country, source }.
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BODY_CHARS = 20_000_000;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);

async function fetchText(fetchImpl, url) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${new URL(url).host}`);
  const text = await response.text();
  if (text.length > MAX_BODY_CHARS) throw new Error(`List from ${new URL(url).host} is too large`);
  return text;
}

// Remote lists end up in socket calls, so anything but a strict IPv4 and a port is dropped.
function entry({ ip, port, protocol, country = '??', source }) {
  const scheme = ({ http: 'http', https: 'http', socks4: 'socks4', socks5: 'socks5' })[String(protocol).toLowerCase()];
  if (!scheme || !IPV4.test(String(ip)) || !/^\d{1,5}$/.test(String(port))) return null;
  try {
    return Object.freeze({ ...parseProxy(`${scheme}://${ip}:${port}`), country: /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : '??', source });
  } catch { return null; }
}

const tag = (entries, source) => entries.map(item => Object.freeze({ ...item, country: '??', source }));

async function proxifly(fetchImpl) {
  const list = JSON.parse(await fetchText(fetchImpl, 'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json'));
  return list.map(p => entry({ ip: p.ip, port: p.port, protocol: p.protocol, country: p.geolocation?.country, source: 'proxifly' })).filter(Boolean);
}

// Both APIs filter by country server-side; asking for just the wanted countries returns far more of them
// than filtering the default (recent-first, capped) page afterwards.
async function geonode(fetchImpl, { countries = [] } = {}) {
  const base = { protocols: 'http,https,socks4,socks5', filterUpTime: '90', limit: '500', page: '1', sort_by: 'lastChecked', sort_type: 'desc' };
  const results = await Promise.allSettled((countries.length ? countries : [null]).map(async country => {
    const params = new URLSearchParams(country ? { ...base, country } : base);
    const json = JSON.parse(await fetchText(fetchImpl, `https://proxylist.geonode.com/api/proxy-list?${params}`));
    return (json.data ?? []).flatMap(p => (p.protocols ?? []).map(protocol => entry({ ip: p.ip, port: p.port, protocol, country: p.country, source: 'geonode' }))).filter(Boolean);
  }));
  const ok = results.filter(result => result.status === 'fulfilled');
  if (!ok.length) throw results[0].reason;
  return ok.flatMap(result => result.value);
}

async function proxyscrape(fetchImpl, { countries = [] } = {}) {
  const filter = countries.length ? `&country=${countries.join(',').toLowerCase()}` : '';
  const json = JSON.parse(await fetchText(fetchImpl, `https://api.proxyscrape.com/v4/free-proxy-list/get?request=displayproxies&format=json&limit=1000${filter}`));
  return (json.proxies ?? []).map(p => entry({ ip: p.ip, port: p.port, protocol: p.protocol, country: p.ip_data?.countryCode, source: 'proxyscrape' })).filter(Boolean);
}

async function monosans(fetchImpl) {
  return tag(parseProxyList(await fetchText(fetchImpl, 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/all.txt')), 'monosans');
}

// Several per-protocol files; one failing file does not sink the source.
async function files(fetchImpl, list, source) {
  const results = await Promise.allSettled(list.map(async ([url, protocol]) => parseProxyList(await fetchText(fetchImpl, url), protocol)));
  const ok = results.filter(result => result.status === 'fulfilled');
  if (!ok.length) throw results[0].reason;
  return tag(ok.flatMap(result => result.value), source);
}

const SPEEDX = 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master';
const ROOSTERKID = 'https://raw.githubusercontent.com/roosterkid/openproxylist/main';
const VAKHOV = 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master';

// geo: the source reports a country. Geo-aware sources go first when merging so their entries win.
export const SOURCES = {
  proxifly: { geo: true, fetch: proxifly },
  geonode: { geo: true, fetch: geonode },
  proxyscrape: { geo: true, fetch: proxyscrape },
  monosans: { geo: false, fetch: monosans },
  speedx: { geo: false, fetch: fetchImpl => files(fetchImpl, [[`${SPEEDX}/http.txt`, 'http'], [`${SPEEDX}/socks4.txt`, 'socks4'], [`${SPEEDX}/socks5.txt`, 'socks5']], 'speedx') },
  openproxylist: { geo: false, fetch: fetchImpl => files(fetchImpl, [[`${ROOSTERKID}/HTTPS_RAW.txt`, 'http'], [`${ROOSTERKID}/SOCKS4_RAW.txt`, 'socks4'], [`${ROOSTERKID}/SOCKS5_RAW.txt`, 'socks5']], 'openproxylist') },
  vakhov: { geo: false, fetch: fetchImpl => files(fetchImpl, [[`${VAKHOV}/http.txt`, 'http'], [`${VAKHOV}/https.txt`, 'http'], [`${VAKHOV}/socks4.txt`, 'socks4'], [`${VAKHOV}/socks5.txt`, 'socks5']], 'vakhov') },
};
export const SOURCE_IDS = Object.keys(SOURCES);

/**
 * Download the named sources in parallel and merge them; duplicates keep the first (geo-aware) hit.
 * With `countries` (ISO codes) only sources that report a country are used, and only matching proxies are kept.
 */
export async function fetchSources(ids, { fetchImpl = globalThis.fetch, log = console, countries = [] } = {}) {
  const usable = countries.length ? ids.filter(id => SOURCES[id].geo) : ids;
  if (!usable.length) throw new Error('No selected proxy source reports countries; use proxifly, geonode or proxyscrape');
  const ordered = [...usable].sort((a, b) => Number(SOURCES[b].geo) - Number(SOURCES[a].geo));
  const results = await Promise.allSettled(ordered.map(id => SOURCES[id].fetch(fetchImpl, { countries })));
  const seen = new Set();
  const merged = [];
  const counts = [];
  results.forEach((result, index) => {
    if (result.status !== 'fulfilled') { log.warn(`[proxy] source ${ordered[index]} failed: ${result.reason?.message ?? result.reason}`); return; }
    const list = countries.length ? result.value.filter(item => countries.includes(item.country)) : result.value;
    counts.push(`${ordered[index]} ${list.length}`);
    for (const item of list) if (!seen.has(item.key)) { seen.add(item.key); merged.push(item); }
  });
  if (!merged.length && results.every(result => result.status === 'rejected')) throw new Error('All proxy sources failed');
  log.info(`[proxy] downloaded ${merged.length} unique proxies (${counts.join(', ')})${countries.length ? ` in ${countries.join(', ')}` : ''}`);
  return merged;
}
