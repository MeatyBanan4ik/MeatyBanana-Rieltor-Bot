// Proxy entry parsing shared by the config, the downloaded lists and the pool.
const ENTRY = /^(?:(https?|socks4a?|socks5h?):\/\/)?(?:([^:@/]*)(?::([^@/]*))?@)?(\[[0-9a-f:.]+\]|[^\s:/@]+):(\d{1,5})\/?$/i;
const LIST_ENTRY = /^(?:(https?|socks4|socks5):\/\/)?((?:\d{1,3}\.){3}\d{1,3}):(\d{2,5})$/i;
const KINDS = { http: 'http', socks4: 'socks4', socks4a: 'socks4', socks5: 'socks5', socks5h: 'socks5' };

export const DIRECT = Object.freeze({ direct: true, key: 'direct', label: 'direct' });

/** Parse `[scheme://][user:pass@]host:port` or `direct`. Errors never echo the input (it may hold credentials). */
export function parseProxy(value, { credentials = true } = {}) {
  const text = String(value).trim();
  if (/^direct$/i.test(text)) return DIRECT;
  const match = ENTRY.exec(text);
  if (!match) throw new Error('Invalid proxy entry; use http://host:port, socks5://host:port or direct.');
  const [, scheme = 'http', username = '', password = '', rawHost, rawPort] = match;
  const protocol = KINDS[scheme.toLowerCase()];
  if (!protocol) throw new Error(`Unsupported proxy scheme ${scheme}; use http, socks4 or socks5.`);
  const port = Number(rawPort);
  if (port < 1 || port > 65535) throw new Error('Proxy port must be between 1 and 65535.');
  if ((username || password) && !credentials) throw new Error('Proxy credentials belong in PROXY_URLS, not in config.json.');
  const host = rawHost.replace(/^\[|\]$/g, '');
  const safe = value => { try { return decodeURIComponent(value); } catch { return value; } };
  return Object.freeze({ direct: false, protocol, host, port, username: safe(username), password: safe(password),
    key: `${protocol}://${host}:${port}`, label: `${host}:${port}` });
}

const OCTETS = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** Plain-text lists in the proxy-extension format: `ip:port` or `protocol://ip:port`, one per line. */
export function parseProxyList(text, protocol = 'http') {
  const seen = new Set();
  const entries = [];
  for (const line of String(text).split(/\r?\n/)) {
    const match = LIST_ENTRY.exec(line.trim());
    if (!match || !OCTETS.test(match[2]) || Number(match[3]) < 1 || Number(match[3]) > 65535) continue;
    // Lists label CONNECT-capable HTTP proxies "https"; they are still reached over plain TCP.
    const scheme = /^https?$/i.test(match[1] ?? protocol) ? 'http' : (match[1] ?? protocol).toLowerCase();
    const entry = parseProxy(`${scheme}://${match[2]}:${match[3]}`);
    if (!seen.has(entry.key)) { seen.add(entry.key); entries.push(entry); }
  }
  return entries;
}

let regions;
function loadRegions() {
  if (regions) return regions;
  regions = { codes: new Set(), names: new Map() };
  try {
    const display = new Intl.DisplayNames(['en'], { type: 'region' });
    for (const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') for (const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      const name = display.of(a + b);
      if (name && name !== a + b && name !== 'Unknown Region') { regions.codes.add(a + b); regions.names.set(name.toLowerCase(), a + b); }
    }
  } catch { /* no ICU region data: fall back to accepting any two-letter code */ }
  return regions;
}

/** ISO 3166-1 alpha-2 code from `UA`, `ua` or an English name such as `Ukraine`; null when unknown. */
export function countryCode(value) {
  const text = String(value).trim();
  const { codes, names } = loadRegions();
  if (/^[a-z]{2}$/i.test(text)) return !codes.size || codes.has(text.toUpperCase()) ? text.toUpperCase() : null;
  return names.get(text.toLowerCase()) ?? null;
}
