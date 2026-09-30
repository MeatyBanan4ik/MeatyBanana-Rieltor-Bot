import { assertPage, cleanListing, currency, jsonAt, number, ProviderParseError, safeUrl, structured, text } from './shared.js';
import { lunFeatures } from './lun-features.js';

export function flightText(html) {
  return [...html.matchAll(/self\.__next_f\.push\((\[1,"(?:[^"\\]|\\.)*"\])\)/g)].map(match => {
    try { return JSON.parse(match[1])[1]; } catch { return ''; }
  }).join('');
}

function resolveFlightString(value, flight) {
  if (typeof value !== 'string') return '';
  const ref = value.match(/^\$([\da-f]+)$/);
  if (!ref) return value;
  const marker = `${ref[1]}:T`;
  const start = flight.indexOf(marker);
  if (start < 0) return '';
  const rest = flight.slice(start + marker.length);
  const length = rest.match(/^([\da-f]+),/);
  if (!length) return '';
  return Buffer.from(rest.slice(length[0].length), 'utf8').subarray(0, parseInt(length[1], 16)).toString('utf8');
}

function normalizeCard(card, ld, source, baseUrl, flight) {
  if (card.sectionId !== undefined && Number(card.sectionId) !== 2) return undefined;
  if (card.groupPageStatus && card.groupPageStatus !== 'active') return undefined;
  if (!card.id) throw new ProviderParseError(`${source}: LUN card has no ID`);
  const geo = type => card.geoEntities?.find(entry => entry.type === type)?.name;
  const city = geo('city') || ld.address?.addressLocality;
  const street = geo('street') || ld.address?.streetAddress;
  const rawHouse = geo('house');
  const house = /^(?:будинок|дом|буд\.?|house)$/i.test(text(rawHouse)) ? undefined : rawHouse;
  const residentialComplex = geo('residential_complex');
  const address = [city, [street, house].filter(Boolean).join(', ') || residentialComplex].filter(Boolean).join(', ');
  const url = safeUrl(card.urlRaw, baseUrl) || `https://lun.ua/realty/${card.id}`;
  const photos = (Array.isArray(ld.image) && ld.image.length) ? ld.image : (card.images || []).map(p => `https://market-images.lunstatic.net/lun-ua/1200/1200/images/${p.imageId}.jpg${p.version ? `?v=${p.version}` : ''}`);
  const id = String(card.groupId || card.id);
  return {
    ref: { id, url: `https://lun.ua/realty/${card.id}` },
    listing: cleanListing({
      id, source, url, title: card.header || ld.name || address,
      description: ld.description || resolveFlightString(card.text, flight),
      price: number(card.price ?? ld.offers?.price), currency: currency(card.currency || ld.offers?.priceCurrency),
      city: text(city), street: text(street), residentialComplex: text(residentialComplex), address,
      district: text(geo('district')), subdistrict: text(geo('microdistrict')),
      ...lunFeatures(card),
      // LUN's September 2026 JSON-LD has reversed lat/lon. The card's location
      // is GeoJSON order [longitude, latitude]; use the authoritative card data.
      longitude: number(card.location?.[0]), latitude: number(card.location?.[1]),
      photos, sourceFoundAt: card.insertTime || ld.offers?.availabilityStarts, updatedAt: card.downloadTime,
    }),
  };
}

export function parseLunDetail(html, ref, source) {
  assertPage(html, source);
  const flight = flightText(html);
  for (const match of flight.matchAll(/"data":(?=\{"id":)/g)) {
    const card = jsonAt(flight, match.index + match[0].length);
    if (String(card?.groupId || card?.id) !== String(ref.id)) continue;
    const result = normalizeCard(card, {}, source, ref.url, flight);
    if (result) return result.listing;
  }
  throw new ProviderParseError(`${source}: LUN listing ${ref.id} is removed, unavailable or changed its group`);
}

export function parseLunSearch(html, source, baseUrl) {
  const $ = assertPage(html, source);
  const flight = flightText(html);
  const marker = '"realties":';
  const offset = flight.indexOf(marker);
  const data = offset < 0 ? undefined : jsonAt(flight, offset + marker.length);
  if (!data || !Array.isArray(data.cards) || !Number.isFinite(Number(data.totalGroupedCount))) {
    throw new ProviderParseError(`${source}: LUN rental search data missing; site markup may have changed`);
  }
  const schema = structured($).find(x => Array.isArray(x.itemListElement) && x.itemListElement.some(y => y.item?.offers));
  const entries = schema?.itemListElement || [];
  if (!data.cards.length && Number(data.totalGroupedCount) > 0 && !new URL(baseUrl).searchParams.has('page')) {
    throw new ProviderParseError(`${source}: LUN reported listings but returned no cards`);
  }
  const listings = [];
  data.cards.forEach((card, index) => {
    const result = normalizeCard(card, entries[index]?.item || {}, source, baseUrl, flight);
    if (result) listings.push(result);
  });
  return { listings, total: Number(data.totalGroupedCount), pageSize: data.cards.length };
}

export async function discoverLun(source, request, cache) {
  const refs = new Map();
  for (const searchUrl of source.searchUrls) {
    const url = new URL(searchUrl);
    if (!url.pathname.startsWith('/rent/')) throw new ProviderParseError(`${source.id}: use a current lun.ua/rent/... search URL`);
    url.searchParams.set('sort', 'insert_time');
    let firstPageSize;
    for (let page = 1; page <= source.maxPages; page++) {
      if (page === 1) url.searchParams.delete('page'); else url.searchParams.set('page', String(page));
      const parsed = parseLunSearch(await request(url.href), source.id, url.href);
      firstPageSize ||= parsed.pageSize;
      for (const { ref, listing } of parsed.listings) {
        if (!refs.has(ref.id)) {
          refs.set(ref.id, ref);
          cache.set(ref.id, listing);
        }
        if (refs.size >= source.maxListings) return [...refs.values()];
      }
      if (!parsed.pageSize || page * firstPageSize >= parsed.total) break;
    }
  }
  return [...refs.values()];
}
