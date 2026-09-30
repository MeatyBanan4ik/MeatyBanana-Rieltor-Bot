import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createProvider, resolveCity } from '../src/providers/index.js';
import { parseDomriaDetail } from '../src/providers/domria.js';
import { parseLunSearch, parseLunDetail } from '../src/providers/lun.js';
import { olxRef, olxState, parseOlxSearch, parseOlxDetail } from '../src/providers/olx.js';
import { matchesFilters } from '../src/filters.js';
import { jsonAt } from '../src/providers/shared.js';

const fixture = name => fs.readFile(new URL(`fixtures/${name}`, import.meta.url), 'utf8');

test('DOM.RIA derives real scope and uses public newest search, preserving filters across pages', async () => {
  const html = await fixture('domria-search.html');
  const requested = [];
  const provider = createProvider({ id: 'domria', kind: 'domria', searchUrls: ['https://dom.ria.com/uk/arenda-kvartir/odessa/?newbuild_id=4790&price_from=10000'], requestDelayMs: 0, maxPages: 2 }, {
    fetchPage: async url => {
      requested.push(new URL(url));
      if (!url.includes('/node/')) return html;
      return JSON.stringify({ count: 30, items: new URL(url).searchParams.get('page') === '0' ? [34953006, 34953007] : [34953007, 34953008] });
    },
  });
  const refs = await provider.discover();
  assert.deepEqual(refs.map(x => x.id), ['34953006', '34953007', '34953008']);
  for (const url of requested.slice(1)) {
    assert.equal(url.searchParams.get('city_id'), '12');
    assert.equal(url.searchParams.get('newbuild_id'), '4790');
    assert.equal(url.searchParams.get('price_from'), '10000');
    assert.equal(url.searchParams.get('sort'), 'created_at');
    assert.equal(url.searchParams.get('excludeSold'), '1');
  }
  assert.deepEqual(requested.slice(1).map(x => x.searchParams.get('page')), ['0', '1']);
});

test('DOM.RIA normalizes detail photos, price, address and coordinates', async () => {
  const listing = parseDomriaDetail(await fixture('domria-detail.html'), { id: '34953006', url: 'https://dom.ria.com/uk/realty-34953006.html' }, 'ria');
  assert.equal(listing.city, 'Київ');
  assert.equal(listing.price, 2000);
  assert.equal(listing.currency, 'USD');
  assert.equal(listing.photos.length, 3);
  assert.match(listing.photos[0], /cdn\.riastatic\.com\/photosnew\/.*f\.jpg$/);
  assert.equal(listing.latitude, 50.42892125);
  assert.match(listing.description, /генератор/);
  assert.throws(() => parseDomriaDetail('<h1>Removed</h1>', { id: '34953006' }, 'ria'), /missing/);
});

test('LUN uses stable grouped IDs, complete gallery and correct coordinate order', async () => {
  const result = parseLunSearch(await fixture('lun-search.html'), 'lun', 'https://lun.ua/rent/odesa/flats');
  assert.equal(result.listings.length, 2);
  const { listing, ref } = result.listings[0];
  assert.equal(ref.id, '102092465423833102');
  assert.equal(listing.city, 'Одеса');
  assert.equal(listing.currency, 'UAH');
  assert.equal(listing.photos.length, 3);
  assert.equal(listing.latitude, 46.48234939575195);
  assert.equal(listing.longitude, 30.689382553100586);
  assert.equal(listing.description, 'Світла квартира. Є меблі та побутова техніка.');
});

test('LUN discovery hydrates from public search data without one request per apartment', async () => {
  let calls = 0;
  const provider = createProvider({ id: 'lun', kind: 'lun', searchUrls: ['https://lun.ua/rent/odesa/odeski-tradytsii?price_max=15000'], requestDelayMs: 0 }, { fetchPage: async url => {
    calls++;
    assert.equal(new URL(url).searchParams.get('sort'), 'insert_time');
    assert.equal(new URL(url).searchParams.get('price_max'), '15000');
    return fixture('lun-search.html');
  } });
  const refs = await provider.discover();
  const listing = await provider.hydrate(refs[0]);
  assert.equal(calls, 1);
  assert.equal(listing.id, refs[0].id);
});

test('a pending LUN reference survives a new process and resolves Flight text records', async () => {
  const html = await fixture('lun-detail.html');
  const ref = { id: '102092465423833102', url: 'https://lun.ua/realty/4727417064' };
  const provider = createProvider({ id: 'lun', kind: 'lun', searchUrls: [], requestDelayMs: 0 }, { fetchPage: async () => html });
  const listing = await provider.hydrate(ref);
  assert.equal(listing.id, ref.id);
  assert.equal(listing.description, 'Повний довгий опис квартири. Є генератор та опалення.');
  assert.equal(listing.photos.length, 3);
  assert.throws(() => parseLunDetail(html, { ...ref, id: 'other-apartment' }, 'lun'), /removed/);
});

test('DOM.RIA falls back to visible property facts if the seller supplied no description', async () => {
  const original = await fixture('domria-detail.html');
  const html = original.replace(/"description_uk":"(?:[^"\\]|\\.)*"/, '"description_uk":""').replace('</html>', '<div id="mainDescription">Повний опис\nТип двору: внутрішній</div></html>');
  const result = parseDomriaDetail(html, { id: '34953006', url: 'https://dom.ria.com/uk/realty-34953006.html' }, 'ria');
  assert.equal(result.description, 'Тип двору: внутрішній');
});

test('OLX discovery strips tracking, deduplicates and excludes recommendations', async () => {
  const result = parseOlxSearch(await fixture('olx-search.html'), 'https://www.olx.ua/uk/nedvizhimost/kvartiry/dolgosrochnaya-arenda-kvartir/odessa/', 'olx');
  assert.equal(result.refs.length, 1);
  assert.equal(result.refs[0].id, '11jmYP');
  assert.equal(new URL(result.refs[0].url).search, '');
  assert.equal(olxRef('https://evil.example/d/uk/obyavlenie/test-ID123.html'), undefined);
});

test('OLX detail escapes no content away and selects full-size gallery', async () => {
  const listing = parseOlxDetail(await fixture('olx-detail.html'), { id: '11jmYP', url: 'https://www.olx.ua/d/uk/obyavlenie/orenda-kvartiri-ID11jmYP.html' }, 'olx');
  assert.equal(listing.price, 12000);
  assert.equal(listing.city, 'Одеса');
  assert.equal(listing.description, 'Світла квартира.\nЄ генератор.');
  assert.equal(listing.photos.length, 2);
  assert.equal(listing.photos[0], 'https://images.olx.com.ua/apartment-a.jpg');
});

test('OLX public SSR data provides city, complete gallery and full description absent from JSON-LD', async () => {
  const ref={id:'11jmYP',url:'https://www.olx.ua/d/uk/obyavlenie/orenda-kvartiri-ID11jmYP.html'};
  const original=await fixture('olx-detail.html');
  const ad={url:ref.url,title:'ЖК Одесские традиции',description:'Світла квартира.<br>Є генератор.',category:{id:1760},isActive:true,
    location:{cityName:'Одеса',districtName:'Хаджибейський'},map:{lat:46.48,lon:30.69,show_detailed:false},
    photos:['https://ireland.apollo.olxcdn.com/v1/files/example/image;s=1600x1200']};
  // The real site serializes JSON into a JavaScript string, not a JSON-LD object.
  const html=original.replace(/"address"\s*:\s*\{[^}]+\},?/,'')+`<script>window.__PRERENDERED_STATE__= ${JSON.stringify(JSON.stringify({ad:{ad}}))};</script>`;
  const listing=parseOlxDetail(html,ref,'olx');
  assert.equal(listing.city,'Одеса');
  assert.equal(listing.description,'Світла квартира.\nЄ генератор.');
  assert.deepEqual(listing.photos,ad.photos);
  assert.equal(listing.latitude,46.48);
  assert.match(listing.address,/приблизительное/);
  assert.equal(matchesFilters(listing,{cities:['Одесса'],residentialComplexes:['Одесские традиции']}),true);
});

test('OLX rejects inactive, non-rental and mismatched SSR listings', async () => {
  const original=await fixture('olx-detail.html');
  const ref={id:'11jmYP',url:'https://www.olx.ua/d/uk/obyavlenie/orenda-kvartiri-ID11jmYP.html'};
  for(const ad of [{isActive:false},{category:{id:1758}},{url:'https://www.olx.ua/d/uk/obyavlenie/other-IDother.html'}]) {
    const html=original+`<script>window.__PRERENDERED_STATE__=${JSON.stringify(JSON.stringify({ad:{ad}}))};</script>`;
    assert.throws(()=>parseOlxDetail(html,ref,'olx'),/inactive|not a long-term|unexpected ID/);
  }
});

test('OLX SSR parser reads quoted JSON without evaluating page JavaScript',()=>{
  assert.equal(olxState('window.__PRERENDERED_STATE__ = process.exit(1);'),undefined);
  assert.equal(olxState('window.__PRERENDERED_STATE__ = "not json";'),undefined);
  assert.deepEqual(olxState(`window.__PRERENDERED_STATE__=${JSON.stringify(JSON.stringify({safe:'text \\" end'}))};throw new Error('not executed')`),{safe:'text \\" end'});
});

test('parse failures and access challenges are never silently empty searches', async () => {
  assert.throws(() => parseOlxSearch('<title>Just a moment...</title>', 'https://www.olx.ua/', 'olx'), /challenge/);
  assert.throws(() => parseOlxSearch('<html><main>New layout</main></html>', 'https://www.olx.ua/', 'olx'), /missing/);
  assert.throws(() => parseLunSearch('<html>New layout</html>', 'lun', 'https://lun.ua/rent/odesa/flats'), /missing/);
  const provider = createProvider({ id: 'ria', kind: 'domria', requestDelayMs: 0, searchUrls: ['https://dom.ria.com/uk/search/?operation=3&realty_type=2'] }, { fetchPage: async () => '{"count":1,"items":[]}' });
  await assert.rejects(provider.discover(), /positive result count/);
});

test('explicit empty OLX results and DOM zero count are valid', async () => {
  assert.equal(parseOlxSearch('<main><div data-testid="no-results"></div></main>', 'https://www.olx.ua/', 'olx').refs.length, 0);
  const provider = createProvider({ id: 'ria', kind: 'domria', requestDelayMs: 0, searchUrls: ['https://dom.ria.com/uk/search/?operation=3&realty_type=2'] }, { fetchPage: async () => '{"count":0,"items":[]}' });
  assert.deepEqual(await provider.discover(), []);
});

test('embedded JSON decoding never evaluates executable scripts', () => {
  assert.deepEqual(jsonAt('{"text":"closing } and \\\" quotes","array":[1,2]};alert(1)', 0), { text: 'closing } and " quotes', array: [1, 2] });
  assert.equal(jsonAt('{evil: process.exit(1)}', 0), undefined);
});

test('city aliases resolve to URL scope as well as display aliases', () => {
  const city = resolveCity('Одесса');
  assert.equal(city.name, 'Одеса');
  assert.ok(city.searchUrls.lun[0].includes('/odesa/'));
  assert.equal(resolveCity('unconfigured-city'), null);
});
