import { normalizeCurrency } from './config.js';

const CITY_GROUPS = [
  ['київ', 'киев', 'kyiv', 'kiev'],
  ['одеса', 'одесса', 'odesa', 'odessa'],
  ['харків', 'харьков', 'kharkiv', 'kharkov'],
  ['львів', 'львов', 'lviv', 'lvov'],
  ['дніпро', 'днепр', 'dnipro', 'dnepr'],
  ['запоріжжя', 'запорожье', 'zaporizhzhia', 'zaporozhye'],
  ['івано франківськ', 'ивано франковск', 'ivano frankivsk'],
];

export function normalizeText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLocaleLowerCase('uk')
    .replace(/[’‘ʼ`´'\u02bc]/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/gu, ' ') : '';
}

function textValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textValue).join(' ');
  if (value && typeof value === 'object') return Object.values(value).map(textValue).join(' ');
  return '';
}

function contains(text, query) {
  const needle = normalizeText(query);
  return needle.length > 0 && ` ${text} `.includes(` ${needle} `);
}

function locationQuery(query) {
  return normalizeText(query).replace(/^(?:жк|житловий комплекс|жилой комплекс|вул|вулиця|ул|улица|street)\s+/u, '');
}

function cityAliases(city) {
  const normalized = normalizeText(city);
  return CITY_GROUPS.find(group => group.includes(normalized)) ?? [normalized];
}

function listingPrice(listing) {
  const structured = listing.price !== null && typeof listing.price === 'object' ? listing.price : undefined;
  const amount = structured ? structured.amount ?? structured.value : listing.price;
  const currency = normalizeCurrency(structured?.currency ?? listing.currency);
  return { amount: typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : undefined, currency };
}

/** Cities AND location AND price; alternatives within each list are OR. */
export function matchesFilters(listing, filters = {}) {
  if (!listing || typeof listing !== 'object') return false;
  const text = normalizeText([
    listing.title, listing.description, listing.address, listing.location,
    listing.city, listing.street, listing.residentialComplex,
  ].map(textValue).join(' '));
  if ((filters.excludeKeywords ?? []).some(keyword => contains(text, keyword))) return false;

  if (filters.cities?.length) {
    const structuredCity = normalizeText(textValue(listing.city));
    const cityText = structuredCity || text;
    if (!filters.cities.some(city => cityAliases(city).some(alias => contains(cityText, alias)))) return false;
  }

  const locationGroups = [filters.streets, filters.residentialComplexes].filter(group => group?.length);
  if (locationGroups.length) {
    const matched = locationGroups.map(group => group.some(query => contains(text, locationQuery(query))));
    if (filters.locationMatch === 'all' ? matched.some(value => !value) : matched.every(value => !value)) return false;
  }

  const hasPriceRange = filters.minPrice !== undefined || filters.maxPrice !== undefined;
  if (hasPriceRange || filters.currency) {
    const { amount, currency } = listingPrice(listing);
    const desiredCurrency = normalizeCurrency(filters.currency);
    if (!desiredCurrency || currency !== desiredCurrency) return false;
    if (hasPriceRange && amount === undefined) return false;
    if (filters.minPrice !== undefined && amount < filters.minPrice) return false;
    if (filters.maxPrice !== undefined && amount > filters.maxPrice) return false;
  }
  return true;
}
