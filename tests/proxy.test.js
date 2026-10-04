import test from 'node:test';
import assert from 'node:assert/strict';
import { DIRECT, ProxyPool, countryCode, createProxyPool, parseProxy, parseProxyList } from '../src/proxy.js';

const noLog = { info() {}, warn() {} };
const proxies = (...names) => names.map(name => parseProxy(`http://${name}:8080`));
const pool = (names, options = {}) => new ProxyPool({ entries: proxies(...names), log: noLog, ...options });
const labels = (route, count) => Array.from({ length: count }, () => route.acquire().proxy.label);

test('proxy entries parse schemes, credentials and the direct keyword without echoing secrets', () => {
  assert.deepEqual({ ...parseProxy('1.2.3.4:3128') }, { direct: false, protocol: 'http', host: '1.2.3.4', port: 3128, username: '', password: '', key: 'http://1.2.3.4:3128', label: '1.2.3.4:3128' });
  const socks = parseProxy('socks5h://us%40er:p%3Ass@proxy.example:1080');
  assert.equal(socks.protocol, 'socks5');
  assert.equal(socks.username, 'us@er');
  assert.equal(socks.password, 'p:ss');
  assert.equal(socks.label, 'proxy.example:1080');
  assert.ok(!socks.key.includes('p:ss') && !socks.label.includes('us@er'));
  assert.equal(parseProxy('socks4a://5.6.7.8:1080').protocol, 'socks4');
  assert.equal(parseProxy(' Direct '), DIRECT);
  assert.equal(parseProxy('[::1]:3128').host, '::1');
  for (const bad of ['', 'proxy.example', 'http://host', 'ftp://1.2.3.4:21', 'http://1.2.3.4:70000', 'https://1.2.3.4:443']) {
    assert.throws(() => parseProxy(bad), /Invalid proxy|Unsupported proxy|port/, bad);
  }
  assert.throws(() => parseProxy('http://user:hunter2@1.2.3.4:80', { credentials: false }), error =>
    /PROXY_URLS/.test(error.message) && !/hunter2/.test(error.message));
});

test('downloaded lists keep valid ip:port and protocol://ip:port lines and drop junk and duplicates', () => {
  const list = parseProxyList(['1.2.3.4:80', 'http://1.2.3.4:80', 'https://5.6.7.8:3128', 'socks5://9.9.9.9:1080', 'socks4://8.8.8.8:1080',
    '999.1.1.1:80', '1.2.3.4:99999', '# comment', 'not a proxy', '', 'ftp://1.1.1.1:21'].join('\r\n'));
  assert.deepEqual(list.map(entry => entry.key), ['http://1.2.3.4:80', 'http://5.6.7.8:3128', 'socks5://9.9.9.9:1080', 'socks4://8.8.8.8:1080']);
});

test('a source rotates to the next proxy every N requests and wraps around', () => {
  const route = pool(['a', 'b', 'c'], { rotateEvery: 2 }).route('olx');
  assert.deepEqual(labels(route, 7), ['a:8080', 'a:8080', 'b:8080', 'b:8080', 'c:8080', 'c:8080', 'a:8080']);
});

test('rotateEvery 0 keeps one proxy until it fails; sources start on different proxies and rotate independently', () => {
  const p = pool(['a', 'b', 'c'], { rotateEvery: 0 });
  const [x, y] = [p.route('x'), p.route('y')];
  assert.deepEqual(labels(x, 3), Array(3).fill('a:8080'));
  assert.deepEqual(labels(y, 3), Array(3).fill('b:8080'));
});

test('N consecutive errors switch proxy; a success resets the counter', () => {
  const route = pool(['a', 'b'], { rotateEvery: 0, switchAfterErrors: 3 }).route('lun');
  route.acquire().failure();
  route.acquire().failure();
  route.acquire().success();
  route.acquire().failure();
  route.acquire().failure();
  assert.equal(route.acquire().proxy.label, 'a:8080', 'two errors after a success are not enough');
  const last = route.acquire();
  last.failure();
  assert.equal(route.acquire().proxy.label, 'b:8080', 'the third consecutive error switches');
});

test('a failed proxy cools down for that source only and returns afterwards', () => {
  let clock = 1000;
  const p = pool(['a', 'b'], { rotateEvery: 0, switchAfterErrors: 1, cooldownMs: 5000, now: () => clock });
  const lun = p.route('lun');
  const olx = p.route('olx');
  lun.acquire().failure();                              // lun: a is bad -> b
  assert.equal(lun.acquire().proxy.label, 'b:8080');
  assert.equal(olx.acquire().proxy.label, 'b:8080', 'olx started on b (second route)');
  lun.acquire().failure();                              // lun: b is bad too, a still cooling -> picks soonest recovery (a)
  assert.equal(lun.acquire().proxy.label, 'a:8080', 'never stalls when everything is cooling');
  clock += 6000;
  lun.acquire().failure();                              // a fails again, b has recovered
  assert.equal(lun.acquire().proxy.label, 'b:8080');
});

test('a single proxy is retried rather than abandoned, and an empty pool means direct', () => {
  const route = pool(['only'], { rotateEvery: 1, switchAfterErrors: 1 }).route('olx');
  route.acquire().failure();
  assert.equal(route.acquire().proxy.label, 'only:8080');
  assert.equal(new ProxyPool({ log: noLog }).route('x').acquire().proxy, DIRECT);
});

test('leases report to the proxy they were issued for, not whatever is current later', () => {
  const route = pool(['a', 'b'], { rotateEvery: 0, switchAfterErrors: 2 }).route('olx');
  const stale = route.acquire();
  route.acquire().failure();
  route.acquire().failure();                            // switched to b
  route.acquire();
  stale.failure();                                      // late report about a must not penalise b
  stale.success();
  assert.equal(route.index, 1);
  assert.equal(route.errors, 0);
});

test('setEntries keeps each source on its proxy when it survives the reload', () => {
  const p = pool(['a', 'b', 'c'], { rotateEvery: 0 });
  const route = p.route('olx');
  route.acquire();
  route.advance('test');
  assert.equal(route.describe(), 'b:8080');
  p.setEntries(proxies('x', 'b', 'a'));
  assert.equal(route.describe(), 'b:8080');
  p.setEntries(proxies('x', 'y'));
  assert.equal(route.describe(), 'x:8080');
});

test('list refresh merges configured proxies first, dedupes, caps the list, and survives failed downloads', async () => {
  const warnings = [];
  const bodies = { 'https://lists.example/a.txt': '1.1.1.1:80\n2.2.2.2:80\n3.3.3.3:80\n', 'https://lists.example/b.txt': '3.3.3.3:80\n4.4.4.4:80\n' };
  const fetchImpl = async url => url in bodies ? new Response(bodies[url]) : new Response('no', { status: 500 });
  const p = new ProxyPool({ entries: [parseProxy('2.2.2.2:80'), DIRECT], listUrls: [...Object.keys(bodies), 'https://lists.example/dead.txt'],
    maxListProxies: 3, screen: false, random: () => 0, fetchImpl, log: { info() {}, warn: message => warnings.push(message) } });
  assert.equal(p.refreshDue(), true);
  await p.refresh();
  assert.equal(p.refreshDue(), false);
  const keys = p.entries.map(entry => entry.key);
  assert.deepEqual(keys.slice(0, 2), ['http://2.2.2.2:80', 'direct']);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.length, 2 + 3);
  assert.equal(warnings.length, 1);
  const before = p.entries;
  p.fetchImpl = async () => { throw new Error('offline'); };
  await p.refresh();
  assert.equal(p.entries, before, 'failed refresh keeps the previous pool');
});

test('createProxyPool is null unless enabled and converts config units', () => {
  assert.equal(createProxyPool({ enabled: false }), null);
  assert.equal(createProxyPool(undefined), null);
  const p = createProxyPool({ enabled: true, entries: [DIRECT], sources: ['monosans'], listUrls: [], rotateEvery: 5, switchAfterErrors: 2, cooldownSeconds: 30, refreshMinutes: 10, maxListProxies: 7, screen: true, screenLimit: 99, screenConcurrency: 4, connectTimeoutMs: 5000 }, { log: noLog });
  assert.deepEqual([p.rotateEvery, p.switchAfterErrors, p.cooldownMs, p.refreshMs, p.maxListProxies, p.screenLimit, p.screenConcurrency, p.sources], [5, 2, 30000, 600000, 7, 99, 4, ['monosans']]);
});

test('per-protocol list files take their protocol from the file, explicit schemes win', () => {
  const list = parseProxyList('1.1.1.1:1080\nsocks4://2.2.2.2:1080\n', 'socks5');
  assert.deepEqual(list.map(entry => entry.key), ['socks5://1.1.1.1:1080', 'socks4://2.2.2.2:1080']);
  assert.deepEqual(parseProxyList('3.3.3.3:80', 'http').map(entry => entry.protocol), ['http']);
});

const candidates = count => Array.from({ length: count }, (_, i) => parseProxy(`10.0.0.${i + 1}:80`));
const screened = (options = {}) => {
  const probed = [];
  const latency = options.latency ?? (entry => Number(entry.host.split('.')[3]) * 10);
  const p = new ProxyPool({ sources: ['x'], download: async () => options.downloaded ?? candidates(6), screen: true, random: () => 0, log: noLog,
    probe: async entry => { probed.push(entry.key); return latency(entry); }, ...options.pool });
  return { p, probed };
};

test('refresh screens downloaded proxies, keeps the fastest first and drops the dead', async () => {
  const { p } = screened({ latency: entry => entry.host.endsWith('.2') || entry.host.endsWith('.4') ? null : Number(entry.host.split('.')[3]) * 10, pool: { maxListProxies: 3 } });
  assert.equal(p.refreshDue(), true);
  await p.refresh();
  assert.deepEqual(p.entries.map(entry => entry.host), ['10.0.0.1', '10.0.0.3', '10.0.0.5']);
  assert.equal(p.refreshDue(), false);
});

test('screening honours the candidate budget and the concurrency limit', async () => {
  let running = 0;
  let peak = 0;
  const probed = [];
  const p = new ProxyPool({ sources: ['x'], download: async () => candidates(50), screenLimit: 12, screenConcurrency: 3, random: () => 0, log: noLog,
    probe: async entry => { probed.push(entry.key); peak = Math.max(peak, ++running); await new Promise(resolve => setTimeout(resolve, 2)); running--; return 5; } });
  await p.refresh();
  assert.equal(probed.length, 12);
  assert.ok(peak <= 3 && peak > 1, `peak concurrency ${peak}`);
});

test('proxies that passed before are re-screened first on the next refresh', async () => {
  const { p, probed } = screened({ pool: { screenLimit: 3, maxListProxies: 2, refreshMs: 0 } });
  await p.refresh();
  const passed = p.entries.map(entry => entry.key);
  assert.equal(passed.length, 2);
  probed.length = 0;
  p.download = async () => candidates(6).reverse();
  await p.refresh();
  assert.deepEqual(probed.slice(0, 2), passed);
});

test('a refresh that finds nothing keeps the old pool, and one run at a time is shared', async () => {
  const { p } = screened();
  await p.refresh();
  const before = p.entries;
  p.probe = async () => null;
  const first = p.refresh();
  assert.equal(p.refresh(), first, 'overlapping refreshes share one run');
  assert.equal(p.refreshDue(), false);
  await first;
  assert.equal(p.entries, before);
  p.download = async () => [];
  await p.refresh();
  assert.equal(p.entries, before);
  p.download = async () => { throw new Error('All proxy sources failed'); };
  await p.refresh();
  assert.equal(p.entries, before);
});

test('configured proxies stay ahead of downloaded ones and never get screened out', async () => {
  const fixed = [parseProxy('direct'), parseProxy('9.9.9.9:80')];
  const { p, probed } = screened({ pool: { entries: fixed }, downloaded: [...candidates(2), fixed[1]] });
  await p.refresh();
  assert.deepEqual(p.entries.map(entry => entry.key), ['direct', 'http://9.9.9.9:80', 'http://10.0.0.1:80', 'http://10.0.0.2:80']);
  assert.ok(!probed.includes('http://9.9.9.9:80'));
});

test('an empty pool means a single direct attempt, and close() stops screening and further refreshes', async () => {
  assert.equal(new ProxyPool({ log: noLog }).route('x').maxAttempts, 1);
  const probed = [];
  const p = new ProxyPool({ sources: ['x'], download: async () => candidates(30), screenConcurrency: 1, log: noLog, random: () => 0,
    probe: async entry => { probed.push(entry.key); if (probed.length === 2) p.close(); return 5; } });
  await p.refresh();
  assert.equal(probed.length, 2);
  assert.equal(p.refreshDue(), false);
});

test('limits of 0 screen every downloaded proxy and keep every working one', async () => {
  const probed = [];
  const p = new ProxyPool({ sources: ['x'], download: async () => candidates(40), screenLimit: 0, maxListProxies: 0, screenConcurrency: 8, random: () => 0, log: noLog,
    probe: async entry => { probed.push(entry.key); return Number(entry.host.split('.')[3]) % 4 === 0 ? null : 5 + Number(entry.host.split('.')[3]); } });
  await p.refresh();
  assert.equal(probed.length, 40);
  assert.equal(p.entries.length, 30);
  const latencies = p.entries.map(entry => Number(entry.host.split('.')[3]));
  assert.deepEqual(latencies, [...latencies].sort((a, b) => a - b), 'fastest first');
});

test('the first long scan publishes working proxies early; later scans swap only when finished', async () => {
  const sizes = [];
  const p = new ProxyPool({ sources: ['x'], download: async () => candidates(60), screenLimit: 0, maxListProxies: 0, screenConcurrency: 1, random: () => 0, log: noLog,
    probe: async () => { sizes.push(p.entries.length); return 5; } });
  await p.refresh();
  assert.ok(sizes[1] >= 1 && sizes.some(size => size >= 25), `pool grew during the scan: ${sizes.slice(0, 30)}`);
  assert.equal(p.entries.length, 60);
  sizes.length = 0;
  p.download = async () => candidates(60);
  await p.refresh();
  assert.ok(sizes.every(size => size === 60), 'a refresh with a verified pool keeps serving it until the swap');
});

test('country codes accept ISO codes and English names and reject unknowns', () => {
  assert.deepEqual(['UA', 'ua', 'Ukraine', 'bulgaria', ' Moldova ', 'POLAND'].map(countryCode), ['UA', 'UA', 'UA', 'BG', 'MD', 'PL']);
  assert.deepEqual(['ZZ', 'xx', 'bolgaria', '', 'U'].map(countryCode), [null, null, null, null, null]);
});

test('the pool asks downloads for its countries, drops uncountried list entries and leaves configured proxies alone', async () => {
  let asked;
  const withCountry = (host, country) => Object.freeze({ ...parseProxy(`${host}:80`), country });
  const fetchImpl = async () => new Response('7.7.7.7:80\n');
  const p = new ProxyPool({ entries: [parseProxy('9.9.9.9:80')], sources: ['x'], listUrls: ['https://lists.example/p.txt'], countries: ['UA', 'PL'],
    screen: false, random: () => 0, fetchImpl, log: noLog,
    download: async (ids, options) => { asked = options.countries; return [withCountry('1.1.1.1', 'UA'), withCountry('2.2.2.2', 'DE'), withCountry('3.3.3.3', 'PL')]; } });
  await p.refresh();
  assert.deepEqual(asked, ['UA', 'PL']);
  assert.deepEqual(p.entries.map(entry => entry.host).sort(), ['1.1.1.1', '3.3.3.3', '9.9.9.9']);
});
