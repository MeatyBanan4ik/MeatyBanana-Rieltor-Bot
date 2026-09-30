import { assertPage, initialState, cleanListing, currency, number, photos, ProviderParseError, structured, text } from './shared.js';
import { domriaFeatures } from './features.js';

export function parseDomriaDetail(html, ref, source) {
  const $ = assertPage(html, source);
  const state = initialState(html);
  const data = state?.listing?.data;
  const item = data?.realty;
  if (!item || String(item.realty_id) !== String(ref.id)) throw new ProviderParseError(`${source}: listing ${ref.id} missing or redirected to another property`);
  if (item.advert_type_id !== undefined && Number(item.advert_type_id) !== 3) throw new ProviderParseError(`${source}: listing ${ref.id} is not a long-term rental`);
  if (item.realty_type_id !== undefined && Number(item.realty_type_id) !== 2) throw new ProviderParseError(`${source}: listing ${ref.id} is not an apartment`);
  const ld = structured($).find(v => v['@type'] === 'Product') || {};
  const url = $('link[rel="canonical"]').attr('href') || ld['@id'] || ref.url;
  const city = text(item.city_name_uk || item.city_name);
  const street = item.is_show_street === 0 ? '' : text(item.street_name_uk || item.street_name);
  const house = item.is_show_building_no === 0 ? '' : text(item.building_number_str);
  const administrativeDistrict = text(data.breadcrumbs?.h1Items?.adminDistrict?.linkTitle || item.admin_district_name_uk || item.admin_district_name).replace(/^район\s+/i, '');
  const localDistrict = text(item.district_name_uk || item.district_name);
  const images = (item.photos || []).sort((a, b) => (a.ordering || 0) - (b.ordering || 0)).map(photo => {
    if (photo.beautifulUrl) return `https://cdn.riastatic.com/photosnew/${photo.beautifulUrl.replace(/\.jpg$/, 'f.jpg')}`;
    if (photo.file) return `https://cdn.riastatic.com/photos/${photo.file.replace(/\.jpg$/, 'f.jpg')}`;
    return photo.url;
  });
  return cleanListing({
    id: item.realty_id, source, url,
    title: $('h1').first().text() || ld.name || item.advert_title,
    description: item.description_uk || item.description || ld.description || $('#mainDescription').text().replace(/^\s*Повний опис\s*/, ''),
    city, street, address: [city, [street, house].filter(Boolean).join(' ')].filter(Boolean).join(', '),
    district: administrativeDistrict || localDistrict,
    subdistrict: administrativeDistrict && administrativeDistrict !== localDistrict ? localDistrict : undefined,
    residentialComplex: text(item.user_newbuild_name_uk || item.user_newbuild_name || data.newbuildName?.name || data.newbuildName),
    ...domriaFeatures(item, data),
    latitude: number(item.latitude), longitude: number(item.longitude),
    price: number(item.price_total ?? item.price), currency: currency(item.currency_type_uk || item.currency_type || ld.offers?.priceCurrency),
    photos: photos(images.length ? images : ld.image, url), publishedAt: item.publishing_date || item.created_at,
    updatedAt: item.updated_at, refreshedAt: item.actualized_at,
  });
}

export async function discoverDomria(source, request) {
  const refs = new Map();
  for (const searchUrl of source.searchUrls) {
    const url = new URL(searchUrl);
    let params;
    if (/\/search\/?$/.test(url.pathname)) params = new URLSearchParams(url.search);
    else {
      const html = await request(url.href);
      assertPage(html, source.id);
      const catalog = initialState(html)?.catalog;
      const nativeQuery = catalog?.parsedParamsCatalog?.queryStrNewDesign;
      if (typeof nativeQuery !== 'string' || !nativeQuery.includes('operation=')) throw new ProviderParseError(`${source.id}: catalog search parameters missing; site markup may have changed`);
      params = new URLSearchParams(nativeQuery);
      // Catalog HTML ignores sort and some query filters. The same public endpoint
      // used by the site's search UI accepts these parameters server-side.
      for (const [key, value] of url.searchParams) if (key !== 'page') params.set(key, value);
    }
    if (Number(params.get('operation') || params.get('operation_type')) !== 3 || Number(params.get('realty_type')) !== 2) throw new ProviderParseError(`${source.id}: configure a long-term apartment rental search URL`);
    params.set('sort', 'created_at');
    params.set('excludeSold', '1');
    params.set('limit', '20');
    for (let page = 0; page < source.maxPages; page++) {
      params.set('page', String(page));
      const apiUrl = new URL('/node/searchEngine/v2/', url.origin);
      apiUrl.search = params.toString();
      let payload;
      try { payload = JSON.parse(await request(apiUrl.href)); } catch (error) {
        if (error.name !== 'SyntaxError') throw error;
        throw new ProviderParseError(`${source.id}: public search endpoint did not return JSON`);
      }
      if (!Array.isArray(payload.items) || !Number.isFinite(Number(payload.count))) throw new ProviderParseError(`${source.id}: unrecognized search response`);
      if (!payload.items.length && Number(payload.count) > page * 20) throw new ProviderParseError(`${source.id}: search returned empty items despite a positive result count`);
      for (const item of payload.items) {
        const id = String(typeof item === 'object' ? item.realty_id || item.id : item);
        if (!/^\d+$/.test(id)) throw new ProviderParseError(`${source.id}: invalid listing ID`);
        refs.set(id, { id, url: `https://dom.ria.com/uk/realty-${id}.html` });
        if (refs.size >= source.maxListings) return [...refs.values()];
      }
      if ((page + 1) * 20 >= Number(payload.count)) break;
    }
  }
  return [...refs.values()];
}
