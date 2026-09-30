import { load } from 'cheerio';

export class ProviderParseError extends Error {
  constructor(message) { super(message); this.name = 'ProviderParseError'; }
}

export function text(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const $ = load(`<div>${String(value).replace(/<br\s*\/?\s*>/gi, '\n').replace(/<\/p>/gi, '\n')}</div>`);
  return $('div').text().replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function number(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const result = Number(String(value).replace(/[\s\u00a0]/g, '').replace(',', '.'));
  return Number.isFinite(result) ? result : undefined;
}

export function currency(value) {
  const raw = String(value || '').toUpperCase();
  if (/UAH|ГРН|₴/.test(raw)) return 'UAH';
  if (/USD|\$/.test(raw)) return 'USD';
  if (/EUR|€/.test(raw)) return 'EUR';
  return /^[A-Z]{3}$/.test(raw) ? raw : undefined;
}

export function safeUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    return url.href;
  } catch { return undefined; }
}

export function photos(values, base) {
  return [...new Set((Array.isArray(values) ? values : [values]).map(x => safeUrl(typeof x === 'string' ? x : x?.url || x?.contentUrl, base)).filter(Boolean))];
}

// Reads a JSON literal, never executes JavaScript from a listing.
export function jsonAt(source, start) {
  while (/\s/.test(source[start] || '') && start < source.length) start++;
  if (!['{', '['].includes(source[start])) return undefined;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) {
      try { return JSON.parse(source.slice(start, i + 1)); } catch { return undefined; }
    }
  }
  return undefined;
}

export function initialState(html) {
  const marker = 'window.__INITIAL_STATE__=';
  const position = html.indexOf(marker);
  return position < 0 ? undefined : jsonAt(html, position + marker.length);
}

export function structured($) {
  const results = [];
  $('script[type="application/ld+json"]').each((_, e) => {
    try {
      const data = JSON.parse($(e).text());
      for (const item of Array.isArray(data) ? data : [data]) results.push(...(item?.['@graph'] || [item]));
    } catch { /* Other valid blocks can still be used. */ }
  });
  return results;
}

export function assertPage(html, source) {
  if (typeof html !== 'string' || !html.trim()) throw new ProviderParseError(`${source}: empty response`);
  const $ = load(html);
  const title = $('title').text();
  if (/just a moment|access denied|verify you are human|attention required|captcha|доступ заборонено/i.test(title)
    || $('#challenge-running, #challenge-form, .g-recaptcha').length) {
    throw new ProviderParseError(`${source}: access challenge/CAPTCHA; no bypass attempted`);
  }
  return $;
}

export function cleanListing(listing) {
  const result = Object.fromEntries(Object.entries(listing).filter(([, value]) => value !== undefined && value !== null && value !== ''));
  result.id = String(listing.id);
  result.description = text(listing.description || '');
  result.title = text(listing.title || listing.address || 'Квартира в оренду');
  result.photos = photos(listing.photos || [], listing.url);
  if (!result.url || !result.id) throw new ProviderParseError('Listing has no stable ID or URL');
  return result;
}
