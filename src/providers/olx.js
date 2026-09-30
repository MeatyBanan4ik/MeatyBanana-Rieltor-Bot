import { assertPage, cleanListing, currency, number, ProviderParseError, safeUrl, structured, text } from './shared.js';
import { olxFeatures } from './features.js';

export function olxState(html) {
  const match=html.match(/window\.__PRERENDERED_STATE__\s*=\s*("(?:[^"\\]|\\.)*")/s);
  if(!match) return undefined;
  try { return JSON.parse(JSON.parse(match[1])); } catch { return undefined; }
}

export function olxRef(href, baseUrl) {
  const value = safeUrl(href, baseUrl);
  if (!value) return undefined;
  const url = new URL(value);
  if (!/(^|\.)olx\.ua$/.test(url.hostname)) return undefined;
  const match = url.pathname.match(/\/obyavlenie\/[^/]*-ID([A-Za-z\d]+)\.html$/);
  if (!match) return undefined;
  url.hash = '';
  url.search = '';
  return { id: match[1], url: url.href };
}

export function parseOlxSearch(html, baseUrl, source) {
  const $ = assertPage(html, source);
  const refs = new Map();
  // Scope to real search cards; sidebar recommendations are not search results.
  $('[data-cy="l-card"] a[href], [data-testid="listing-grid"] a[href]').each((_, element) => {
    const ref = olxRef($(element).attr('href'), baseUrl);
    if (ref) refs.set(ref.id, ref);
  });
  if (!refs.size) {
    const explicitEmpty = $('[data-testid="no-results"], [data-cy="no-results"]').length
      || /(?:Ми знайшли|Мы нашли)\s+0\s+(?:оголошень|объявлений)|(?:Нічого не знайдено|Ничего не найдено)/i.test($('main').text());
    if (!explicitEmpty) throw new ProviderParseError(`${source}: OLX search cards missing; blocked response or site markup changed`);
  }
  const next = $('a[data-testid="pagination-forward"], a[data-cy="pagination-forward"], a[rel="next"]').first().attr('href');
  return { refs: [...refs.values()], next: safeUrl(next, baseUrl) };
}

export function parseOlxDetail(html, ref, source) {
  const $ = assertPage(html, source);
  const ad=olxState(html)?.ad?.ad;
  if(ad?.isActive===false) throw new ProviderParseError(`${source}: listing ${ref.id} is inactive`);
  if(ad?.category?.id!==undefined && Number(ad.category.id)!==1760) throw new ProviderParseError(`${source}: listing ${ref.id} is not a long-term apartment rental`);
  const all = structured($);
  const ld = all.find(item => ['Product', 'Apartment', 'RealEstateListing'].some(type => [].concat(item['@type']).includes(type))) || {};
  const offer = Array.isArray(ld.offers) ? ld.offers[0] : ld.offers || {};
  const title = text(ad?.title || $('[data-cy="ad_title"], [data-testid="ad-title"]').first().text() || $('h1').first().text() || ld.name);
  const desc = $('[data-cy="ad_description"], [data-testid="ad-description"]').first().clone();
  desc.find('h2, h3').remove();
  const description = text(ad?.description || desc.html() || ld.description);
  if (!title || !description) throw new ProviderParseError(`${source}: OLX detail has no title/description; it may be removed or blocked`);
  const canonical = $('link[rel="canonical"]').attr('href') || ref.url;
  const canonicalRef = olxRef(canonical, ref.url);
  if (!canonicalRef || canonicalRef.id !== String(ref.id)) throw new ProviderParseError(`${source}: OLX redirected away from listing ${ref.id}`);
  if(ad?.url && olxRef(ad.url,ref.url)?.id!==String(ref.id)) throw new ProviderParseError(`${source}: OLX listing data has an unexpected ID`);
  const photoUrls = Array.isArray(ad?.photos)?ad.photos.filter(p=>typeof p==='string'):[];
  if(!photoUrls.length) {
  $('[data-cy="adPhotos"] img, [data-testid="swiper-image"], .swiper-zoom-container img').each((_, el) => {
    const image = $(el);
    const srcset = image.attr('srcset');
    photoUrls.push(srcset ? srcset.split(',').at(-1).trim().split(/\s+/)[0] : image.attr('src') || image.attr('data-src'));
  });
  }
  const image = ld.image || $('meta[property="og:image"]').attr('content');
  if (!photoUrls.length) photoUrls.push(...[].concat(image || []));
  const priceText = $('[data-testid="ad-price-container"], [data-testid="ad-price"], [data-cy="ad_price"]').first().text();
  const priceValue = number(offer.price) ?? number(priceText.match(/[\d\s.,]+/)?.[0]?.trim());
  const address = ld.address || ld.itemOffered?.address || {};
  const city=text(ad?.location?.cityName || address.addressLocality);
  const approximate=ad?.map?.show_detailed===false;
  const mapAddress=[city,ad?.location?.districtName].filter(Boolean).join(', ');
  return cleanListing({
    id: ref.id, source, url: canonicalRef.url, title, description,
    price: priceValue, currency: currency(offer.priceCurrency || priceText),
    city, street: text(address.streetAddress),
    district: text(ad?.location?.districtName),
    ...olxFeatures(ad),
    address: (typeof address === 'string' ? address : [address.addressLocality, address.streetAddress].filter(Boolean).join(', ')) || (mapAddress ? `${mapAddress}${approximate?' (местоположение приблизительное)':''}` : ''),
    latitude: number(ad?.map?.lat ?? ld.geo?.latitude), longitude: number(ad?.map?.lon ?? ld.geo?.longitude),
    photos: photoUrls, publishedAt: ad?.createdTime || ld.datePosted || ld.datePublished, updatedAt: ad?.lastRefreshTime,
  });
}

export async function discoverOlx(source, request) {
  const refs = new Map();
  for (const searchUrl of source.searchUrls) {
    const url = new URL(searchUrl);
    if (!url.pathname.includes('/dolgosrochnaya-arenda-kvartir/')) throw new ProviderParseError(`${source.id}: use an OLX long-term apartment rental search`);
    url.searchParams.set('search[order]', 'created_at:desc');
    for (let page = 1; page <= source.maxPages; page++) {
      if (page === 1) url.searchParams.delete('page'); else url.searchParams.set('page', String(page));
      const parsed = parseOlxSearch(await request(url.href), url.href, source.id);
      for (const ref of parsed.refs) {
        refs.set(ref.id, ref);
        if (refs.size >= source.maxListings) return [...refs.values()];
      }
      if (!parsed.refs.length || !parsed.next) break;
    }
  }
  return [...refs.values()];
}
