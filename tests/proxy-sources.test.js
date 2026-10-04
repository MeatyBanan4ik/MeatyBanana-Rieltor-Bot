import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCES, SOURCE_IDS, fetchSources } from '../src/proxy-sources.js';

const noLog = { info() {}, warn() {} };
const json = value => new Response(JSON.stringify(value));
const keys = entries => entries.map(entry => entry.key);

test('the registry matches the proxy-extension sources', () => {
  assert.deepEqual(SOURCE_IDS, ['proxifly', 'geonode', 'proxyscrape', 'monosans', 'speedx', 'openproxylist', 'vakhov']);
  assert.deepEqual(SOURCE_IDS.filter(id => SOURCES[id].geo), ['proxifly', 'geonode', 'proxyscrape']);
});

test('JSON sources are normalised: protocol mapping, country, one entry per geonode protocol, junk dropped', async () => {
  const fetchImpl = async url => {
    if (url.includes('proxifly')) return json([
      { ip: '1.1.1.1', port: 80, protocol: 'http', geolocation: { country: 'ua' } },
      { ip: '2.2.2.2', port: '1080', protocol: 'socks5' },
      { ip: '3.3.3.3;evil', port: 80, protocol: 'http' },
      { ip: '4.4.4.4', port: 'abc', protocol: 'http' },
      { ip: '5.5.5.5', port: 80, protocol: 'ftp' },
      { ip: '999.1.1.1', port: 80, protocol: 'http' },
    ]);
    if (url.includes('geonode')) return json({ data: [{ ip: '6.6.6.6', port: '3128', protocols: ['http', 'https', 'socks4'], country: 'DE' }] });
    return json({ proxies: [{ ip: '7.7.7.7', port: 8080, protocol: 'https', ip_data: { countryCode: 'PL' } }] });
  };
  const entries = await fetchSources(['proxifly', 'geonode', 'proxyscrape'], { fetchImpl, log: noLog });
  assert.deepEqual(keys(entries), ['http://1.1.1.1:80', 'socks5://2.2.2.2:1080', 'http://6.6.6.6:3128', 'socks4://6.6.6.6:3128', 'http://7.7.7.7:8080']);
  assert.deepEqual(entries.map(entry => [entry.country, entry.source]), [['UA', 'proxifly'], ['??', 'proxifly'], ['DE', 'geonode'], ['DE', 'geonode'], ['PL', 'proxyscrape']]);
  assert.ok(entries.every(entry => Object.isFrozen(entry)));
});

test('text sources use their file protocol, merge duplicates (geo sources win) and tolerate failing files', async () => {
  const fetchImpl = async url => {
    if (url.includes('proxifly')) return json([{ ip: '1.1.1.1', port: 80, protocol: 'http', geolocation: { country: 'UA' } }]);
    if (url.includes('monosans')) return new Response('http://1.1.1.1:80\nsocks5://8.8.8.8:1080\n');
    if (url.endsWith('/http.txt')) return new Response('9.9.9.9:80\n1.1.1.1:80\n');
    if (url.endsWith('/socks5.txt')) return new Response('9.9.9.9:1080\n');
    return new Response('nope', { status: 404 });
  };
  const entries = await fetchSources(['speedx', 'monosans', 'proxifly'], { fetchImpl, log: noLog });
  assert.deepEqual(keys(entries), ['http://1.1.1.1:80', 'http://9.9.9.9:80', 'socks5://9.9.9.9:1080', 'socks5://8.8.8.8:1080'], 'geo sources first, then in the order requested');
  assert.equal(entries[0].country, 'UA', 'the geo-aware duplicate wins');
  assert.equal(entries[0].source, 'proxifly');
});

test('one failing source is reported and skipped; all failing is an error', async () => {
  const warnings = [];
  const log = { info() {}, warn: message => warnings.push(message) };
  const entries = await fetchSources(['monosans', 'vakhov'], { log, fetchImpl: async url => url.includes('monosans') ? new Response('1.2.3.4:80') : new Response('x', { status: 503 }) });
  assert.deepEqual(keys(entries), ['http://1.2.3.4:80']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /vakhov failed/);
  await assert.rejects(fetchSources(['monosans'], { log: noLog, fetchImpl: async () => { throw new Error('offline'); } }), /All proxy sources failed/);
});

test('with countries only geo sources are fetched, the country is sent to the APIs and other countries are dropped', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    if (url.includes('proxifly')) return json([
      { ip: '1.1.1.1', port: 80, protocol: 'http', geolocation: { country: 'UA' } },
      { ip: '2.2.2.2', port: 80, protocol: 'http', geolocation: { country: 'US' } },
      { ip: '3.3.3.3', port: 80, protocol: 'http' },
    ]);
    if (url.includes('geonode')) {
      const country = new URL(url).searchParams.get('country');
      return json({ data: [{ ip: country === 'PL' ? '4.4.4.4' : '5.5.5.5', port: '80', protocols: ['http'], country }] });
    }
    return json({ proxies: [{ ip: '6.6.6.6', port: 80, protocol: 'http', ip_data: { countryCode: 'PL' } }, { ip: '7.7.7.7', port: 80, protocol: 'http', ip_data: { countryCode: 'DE' } }] });
  };
  const entries = await fetchSources(['monosans', 'proxifly', 'geonode', 'proxyscrape'], { fetchImpl, log: noLog, countries: ['UA', 'PL'] });
  assert.deepEqual(keys(entries).sort(), ['http://1.1.1.1:80', 'http://4.4.4.4:80', 'http://5.5.5.5:80', 'http://6.6.6.6:80'].sort());
  assert.ok(!urls.some(url => url.includes('monosans')), 'sources without country data are not even downloaded');
  assert.deepEqual(urls.filter(url => url.includes('geonode')).map(url => new URL(url).searchParams.get('country')).sort(), ['PL', 'UA']);
  assert.equal(new URL(urls.find(url => url.includes('proxyscrape'))).searchParams.get('country'), 'ua,pl');
});

test('countries need at least one source that reports them, and one failing country request is tolerated', async () => {
  await assert.rejects(fetchSources(['monosans', 'speedx'], { fetchImpl: async () => new Response(''), log: noLog, countries: ['UA'] }), /reports countries/);
  const fetchImpl = async url => {
    if (new URL(url).searchParams.get('country') === 'UA') return new Response('x', { status: 500 });
    return json({ data: [{ ip: '4.4.4.4', port: '80', protocols: ['http'], country: 'PL' }] });
  };
  assert.deepEqual(keys(await fetchSources(['geonode'], { fetchImpl, log: noLog, countries: ['UA', 'PL'] })), ['http://4.4.4.4:80']);
});
