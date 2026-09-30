import { isIP } from 'node:net';
import { downloadPhoto, preparePhotoUpload } from './media.js';

// Bot API 10.3: https://core.telegram.org/bots/api#sendrichmessage
// RichText plain strings are literal, so scraped text is never parsed as HTML.
const SOURCE_NAMES = { domria: 'DOM.RIA', 'dom.ria': 'DOM.RIA', ria: 'DOM.RIA', lun: 'ЛУН', olx: 'OLX' };
const RICH_DESCRIPTION_CHUNK = 12_000;
const RICH_DESCRIPTION_BYTES = 20_000;
const CLASSIC_TEXT_CHUNK = 3_800;
const PHOTO_LIMIT = 10;

function string(value) {
  return value === undefined || value === null ? '' : String(value);
}

export function escapeHtml(value) {
  return string(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** Permit public HTTP(S) links only; no local paths, embedded credentials or script schemes. */
export function safeHttpUrl(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || !host.includes('.') || /(^|\.)(localhost|local|internal|test)$/u.test(host)) return null;
    if (isIP(host) === 4) {
      const [a, b] = host.split('.').map(Number);
      if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
          (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
          (a === 100 && b >= 64 && b <= 127) || (a === 198 && [18, 19].includes(b))) return null;
    }
    // Listings/CDNs use named hosts. IPv6 literals are deliberately not accepted.
    if (isIP(host) === 6 || host.includes(':')) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** UTF-16 bounded chunks; a surrogate pair is never cut in half. */
export function splitText(value, limit) {
  const input = string(value);
  if (!Number.isInteger(limit) || limit < 2) throw new TypeError('Text chunk limit must be at least 2');
  const chunks = [];
  for (let start = 0; start < input.length;) {
    let end = Math.min(start + limit, input.length);
    if (end < input.length && /[\uD800-\uDBFF]/u.test(input[end - 1])) end--;
    chunks.push(input.slice(start, end));
    start = end;
  }
  return chunks;
}

function splitUtf8Text(value, byteLimit) {
  const chunks = [];
  let chunk = '';
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > byteLimit) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += character;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function short(value, limit = 400) {
  const text = string(value).trim();
  return text.length > limit ? `${splitText(text, limit - 1)[0]}…` : text;
}

function photoUrls(listing) {
  return [...new Set((listing.photos || []).map(photo => safeHttpUrl(typeof photo === 'string' ? photo : photo?.url)).filter(Boolean))];
}

function locationText(listing) {
  const normalize = value => string(value).normalize('NFKC').toLocaleLowerCase('uk')
    .replace(/(?:^|[^\p{L}])(?:жк|ул|улица|вул|вулиця)(?=[^\p{L}]|$)/gu, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/gu, ' ')
    .replace(/(^| )одеса(?= |$)/gu, '$1одесса').replace(/(^| )київ(?= |$)/gu, '$1киев');
  const clean = value => string(value).trim().replace(/(?:жк\s+){2,}/giu, 'ЖК ')
    .split(/\s*,\s*/u).filter((part, index, parts) => part && parts.findIndex(other => normalize(other) === normalize(part)) === index).join(', ');
  const complex = clean(listing.residentialComplex).replace(/^(?:жк\s*)+/iu, '');
  const parts = [listing.city, listing.address, listing.street, listing.district, listing.subdistrict, complex && `ЖК ${complex}`]
    .map(clean).filter(Boolean);
  // An address often already contains city, street and complex. Keep the complete part once.
  const unique = parts.filter((part, index) => {
    const key = normalize(part);
    return !parts.some((other, otherIndex) => otherIndex !== index &&
      (` ${normalize(other)} `.includes(` ${key} `)) && (normalize(other) !== key || otherIndex < index));
  });
  return short(unique.join(', '), 900);
}

function featureValue(value) {
  if (Array.isArray(value)) return value.map(featureValue).filter(Boolean).join('; ');
  if (typeof value === 'boolean') return value ? 'Да' : 'Нет';
  return typeof value === 'string' || typeof value === 'number' ? string(value).trim() : '';
}

function listingFeatures(listing) {
  const features = (Array.isArray(listing.features) ? listing.features : []).map(feature => ({
    label: featureValue(feature?.label), value: featureValue(feature?.value), group: featureValue(feature?.group) || 'Характеристики',
  })).filter(feature => feature.label || feature.value);
  const hasStructuredFeatures = features.length > 0;
  // Also support the scalar fields used by older stored listings.
  const fallbacks = [
    ['Комнат', listing.rooms, /комнат|кімнат/iu], ['Общая площадь', listing.area, /(?:общая|загальна)\s+(?:площадь|площа)|^(?:площадь|площа)$/iu],
    ['Этаж', listing.floor, /^(?:этаж|поверх)$/iu], ['Этажность', listing.floors, /этажност|поверхов|всего этажей|всього поверхів/iu],
  ];
  for (const [label, raw, pattern] of fallbacks) {
    const value = featureValue(raw);
    if (value && !features.some(feature => pattern.test(feature.label))) features.push({ label, value, group: 'Характеристики' });
  }
  const amenities = [...new Set((Array.isArray(listing.amenities) ? listing.amenities : []).map(featureValue).filter(Boolean))];
  if (!hasStructuredFeatures) for (const value of amenities) features.push({ label: '', value, group: 'Особенности' });
  const seen = new Set();
  return features.filter(feature => {
    const key = JSON.stringify(feature);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function compactFacts(features) {
  const find = pattern => features.find(feature => pattern.test(feature.label) && feature.value.length <= 60)?.value;
  const rooms = find(/^(?:количество комнат|кількість кімнат|комнат|комнаты|кімнат|кімнати|комнатность)$/iu);
  const area = find(/^(?:(?:общая|загальна)\s+)?(?:площадь|площа)$/iu);
  const floor = find(/^(?:этаж|поверх)$/iu);
  const floors = find(/^(?:этажность|поверховість|всего этажей|всього поверхів)$/iu);
  const numeric = value => /^\d+(?:[.,]\d+)?$/u.test(value);
  return [
    rooms && (numeric(rooms) ? `${rooms} комн.` : rooms),
    area && (numeric(area) ? `${area} м²` : area),
    floor && (numeric(floor) ? `${floor}${floors && numeric(floors) ? `/${floors}` : ''} этаж` : `Этаж: ${floor}`),
  ].filter(Boolean).join(' · ');
}

function featuresText(features) {
  const groups = new Map();
  for (const feature of features) {
    if (!groups.has(feature.group)) groups.set(feature.group, []);
    const labelKey = feature.label.normalize('NFKC').toLocaleLowerCase('uk').trim();
    const valueKey = feature.value.normalize('NFKC').toLocaleLowerCase('uk').trim();
    const genericLabel = ['особливість', 'особенность', 'у квартирі є', 'в квартире есть', 'зручність', 'удобство'].includes(labelKey);
    const value = displayFeatureDate(feature.value);
    groups.get(feature.group).push(feature.label && value && !genericLabel && labelKey !== valueKey
      ? `${feature.label}: ${value}` : `• ${value || feature.label}`);
  }
  return [...groups].map(([group, lines]) => `${group}\n${lines.join('\n')}`).join('\n\n');
}

function displayFeatureDate(value) {
  // Rearrange the source's date fields without interpreting an offset-free timestamp in the host timezone.
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/u.exec(value);
  if (!match) return value;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  return `${day}.${month}.${year}${hour ? ` ${hour}:${minute}${second ? `:${second}${fraction || ''}` : ''}` : ''}${zone ? ` ${zone === 'Z' ? 'UTC' : zone}` : ''}`;
}

function richContentPages(listing, features) {
  const featureParts = splitText(featuresText(features), 4_000).flatMap(chunk => splitUtf8Text(chunk, 6_000));
  const descriptions = splitText(listing.description, RICH_DESCRIPTION_CHUNK).flatMap(chunk => splitUtf8Text(chunk, RICH_DESCRIPTION_BYTES));
  if (!descriptions.length) descriptions.push('Описание отсутствует на сайте.');
  const sections = [
    ...featureParts.map((text, index) => ({ type: 'details', summary: `Характеристики и удобства${featureParts.length > 1 ? ` · ${index + 1}/${featureParts.length}` : ` · ${features.length}`}`,
      blocks: [{ type: 'paragraph', text }] })),
    ...descriptions.map(text => ({ type: 'expandable_blockquote', text })),
  ];
  const pages = [[]];
  let bytes = 0;
  for (const section of sections) {
    // Conservative JSON budget covers labels, group names, nesting and text, leaving room for the card header/media.
    const size = Buffer.byteLength(JSON.stringify(section), 'utf8');
    if (pages.at(-1).length && bytes + size > 24_000) { pages.push([]); bytes = 0; }
    pages.at(-1).push(section);
    bytes += size;
  }
  return pages;
}

function coordinates(listing) {
  if (listing.latitude === null || listing.longitude === null || listing.latitude === '' || listing.longitude === '') return null;
  const latitude = Number(listing.latitude);
  const longitude = Number(listing.longitude);
  return Number.isFinite(latitude) && Number.isFinite(longitude) && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180
    ? { latitude, longitude } : null;
}

function listingInfo(listing) {
  const url = safeHttpUrl(listing.url);
  if (!url) throw new TypeError('Listing needs a public HTTP(S) source URL');
  const source = SOURCE_NAMES[string(listing.source).toLowerCase()] || short(listing.source, 80) || 'Объявление';
  const title = short(listing.title, 350) || 'Квартира в аренду';
  const price = [short(listing.price, 80), short(listing.currency, 20)].filter(Boolean).join(' ');
  const location = locationText(listing);
  const point = coordinates(listing);
  return { url, source, title, price, location, point, photos: photoUrls(listing) };
}

function replyMarkup(info) {
  const buttons = [{ text: 'Открыть объявление', url: info.url }];
  if (info.point) buttons.push({ text: 'На карте', url: `https://www.google.com/maps/search/?api=1&query=${info.point.latitude},${info.point.longitude}` });
  return { inline_keyboard: [buttons] };
}

/** Build inspectable Bot API requests without contacting Telegram or requiring a token. */
export function buildRichMessages(chatId, listing, { photoLinksOnly = false } = {}) {
  const info = listingInfo(listing);
  const features = listingFeatures(listing);
  const facts = compactFacts(features);
  // The API limits rich messages to 32768 UTF-8 characters and 50 media attachments.
  // Use a stricter byte budget, leaving ample room for metadata; preserve every chunk.
  const pages = richContentPages(listing, features);
  const count = pages.length;
  return Array.from({ length: count }, (_, index) => {
    const photos = index === 0 ? info.photos.slice(0, PHOTO_LIMIT) : [];
    const blocks = [
      { type: 'heading', size: 3, text: index ? `${info.title} · продолжение ${index + 1}/${count}` : info.title },
    ];
    if (index === 0) {
      if (info.price) blocks.push({ type: 'paragraph', text: { type: 'bold', text: info.price } });
      if (info.location) blocks.push({ type: 'paragraph', text: `📍 ${info.location}` });
      if (facts) blocks.push({ type: 'paragraph', text: facts });
    }
    if (photos.length && !photoLinksOnly) blocks.push({
      type: 'slideshow',
      blocks: photos.map(media => ({ type: 'photo', photo: { type: 'photo', media } })),
    });
    if (photos.length && photoLinksOnly) {
      blocks.push({ type: 'paragraph', text: 'Telegram не смог загрузить фото. Оригиналы:' });
      blocks.push({ type: 'paragraph', text: photos.flatMap((url, i) => [i ? ' · ' : '', { type: 'url', text: `Фото ${i + 1}`, url }]) });
    }
    if (index === 0 && info.photos.length > PHOTO_LIMIT) blocks.push({
      type: 'paragraph', text: [
        `${photoLinksOnly?'Доступны ссылки на первые':'Показаны первые'} ${PHOTO_LIMIT} из ${info.photos.length} фото. `,
        { type: 'url', text: 'Все фотографии — на сайте', url: info.url },
      ],
    });
    blocks.push(...pages[index]);
    if (index === 0 && info.point) blocks.push({ type: 'details', summary: 'Расположение на карте', blocks: [
      { type: 'map', location: info.point, zoom: 15, width: 640, height: 320 },
    ] });
    blocks.push({ type: 'paragraph', text: { type: 'url', text: `Открыть на ${info.source}`, url: info.url } });
    return {
      chat_id: chatId,
      rich_message: { blocks, skip_entity_detection: true },
      reply_markup: replyMarkup(info),
    };
  });
}

function buildClassicSteps(chatId, listing) {
  const info = listingInfo(listing);
  const features = listingFeatures(listing);
  const steps = [];
  for (let i = 0; i < Math.min(info.photos.length, PHOTO_LIMIT); i += 10) {
    const photos = info.photos.slice(i, i + PHOTO_LIMIT);
    const caption = `${info.title}${info.price ? `\n${info.price}` : ''}`;
    const common = { chat_id: chatId };
    const links = photos.map((url, j) => `<a href="${escapeHtml(url)}">Фото ${i + j + 1}</a>`).join(' · ');
    steps.push({
      key: `photos-${i}`,
      method: photos.length === 1 ? 'sendPhoto' : 'sendMediaGroup',
      payload: photos.length === 1 ? { ...common, photo: photos[0], caption } : {
        ...common, media: photos.map((media, j) => ({ type: 'photo', media, ...(j === 0 ? { caption } : {}) })),
      },
      fallback: { method: 'sendMessage', payload: { ...common, text: `Фото доступны по ссылкам:\n${links}`, parse_mode: 'HTML', link_preview_options: { is_disabled: true } } },
    });
  }
  const header = [info.title, info.price, info.location && `📍 ${info.location}`, compactFacts(features), info.source].filter(Boolean).join('\n');
  const photoNotice = info.photos.length > PHOTO_LIMIT
    ? `\n\nВ подборке первые ${PHOTO_LIMIT} из ${info.photos.length} фото. <a href="${escapeHtml(info.url)}">Все фотографии — на сайте</a>` : '';
  steps.push({ key: 'summary', method: 'sendMessage', payload: {
    chat_id: chatId, text: `${escapeHtml(header)}\n<a href="${escapeHtml(info.url)}">Открыть объявление</a>${photoNotice}`,
    parse_mode: 'HTML', reply_markup: replyMarkup(info), link_preview_options: { is_disabled: true },
  } });
  for (const [index, text] of splitText(featuresText(features), CLASSIC_TEXT_CHUNK).entries()) steps.push({
    key: `features-${index}`, method: 'sendMessage', payload: {
      chat_id: chatId, text: `<b>Характеристики и удобства</b>\n<blockquote expandable>${escapeHtml(text)}</blockquote>`,
      parse_mode: 'HTML', link_preview_options: { is_disabled: true },
    },
  });
  const descriptions = splitText(listing.description, CLASSIC_TEXT_CHUNK);
  if (!descriptions.length) descriptions.push('Описание отсутствует на сайте.');
  for (const [index, description] of descriptions.entries()) steps.push({
    key: `description-${index}`, method: 'sendMessage', payload: {
      chat_id: chatId, text: `<blockquote expandable>${escapeHtml(description)}</blockquote>`, parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    },
  });
  return steps;
}

function plans(chatId, listing, mode) {
  if (mode === 'classic') return buildClassicSteps(chatId, listing);
  const fallbacks = buildRichMessages(chatId, listing, { photoLinksOnly: true });
  return buildRichMessages(chatId, listing).map((payload, index) => ({
    key: `rich-${index}`, method: 'sendRichMessage', payload,
    ...(payload.rich_message.blocks.some(block => block.type === 'slideshow') ? { fallback: { method: 'sendRichMessage', payload: fallbacks[index] } } : {}),
  }));
}

export class TelegramError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'TelegramError';
    Object.assign(this, { transient: false, deliveryUnknown: false, ...details });
  }
}

function mediaRejected(error) {
  return error instanceof TelegramError && error.errorCode === 400 && /failed to get http|wrong (?:file|type of (?:the )?web)|file_reference|photo_(?:invalid|ext_invalid|content_type_invalid|invalid_dimensions)|image_process_failed|media_empty|media_invalid|webpage_(?:curl_failed|media_empty)|can't use file|cannot fetch|failed to (?:fetch|download)|invalid photo|photo.*too (?:large|small)/i.test(error.message);
}

function richUnsupported(error) {
  return error instanceof TelegramError && (
    (error.errorCode === 404 && /not found|method/i.test(error.message)) ||
    (error.errorCode === 400 && /method.*(?:unknown|unsupported|not (?:found|supported))|(?:unsupported|unknown|invalid).*(?:rich|block|slideshow|expandable_blockquote)|(?:rich|block|slideshow|expandable_blockquote).*(?:unsupported|not supported)/i.test(error.message))
  );
}

/**
 * Delivery checkpoints are JSON-safe and scoped by the caller to one chat/listing.
 * Persist each awaited onProgress callback. A pending step after a crash is ambiguous:
 * do not retry it automatically. Bot API does not expose an idempotency key for sends.
 */
export class TelegramClient {
  #token;

  constructor({ token, mode = 'rich', fetchImpl = globalThis.fetch, timeoutMs = 30_000, photoDownloader = downloadPhoto } = {}) {
    if (typeof token !== 'string' || !/^\d+:[\w-]+$/u.test(token)) throw new TypeError('Set a valid TELEGRAM_BOT_TOKEN');
    if (!['rich', 'classic', 'auto'].includes(mode)) throw new TypeError('Telegram mode must be rich, classic or auto');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be positive');
    this.#token = token;
    this.mode = mode;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.photoDownloader = photoDownloader;
  }

  #redact(value) {
    return string(value).replaceAll(this.#token, '[REDACTED]').replace(/bot\d+:[\w-]+/gu, 'bot[REDACTED]');
  }

  async call(method, payload = {}, { attachments = [] } = {}) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/u.test(method)) throw new TypeError('Invalid Telegram method');
    const mutating = !/^get/u.test(method);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    let body;
    let requestBody;
    if (attachments.length) {
      requestBody = new FormData();
      for (const [key, value] of Object.entries(payload)) {
        if (value !== undefined && value !== null) requestBody.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
      for (const { name, blob, filename } of attachments) requestBody.set(name, blob, filename);
    } else requestBody = JSON.stringify(payload);
    try {
      response = await this.fetchImpl(`https://api.telegram.org/bot${this.#token}/${method}`, {
        method: 'POST', ...(!attachments.length ? { headers: { 'Content-Type': 'application/json' } } : {}), body: requestBody, signal: controller.signal,
      });
      try {
        body = await response.json();
      } catch {
        throw new TelegramError(`Telegram ${method}: invalid response; delivery status is unknown`, {
          method, status: response.status, transient: true, deliveryUnknown: mutating,
        });
      }
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      // Do not retain fetch errors or their cause: these can include the token-bearing URL.
      throw new TelegramError(`Telegram ${method}: ${controller.signal.aborted ? 'request timed out' : 'network request failed'}${mutating ? '; delivery status is unknown' : ''}`, {
        method, transient: true, deliveryUnknown: mutating,
      });
    } finally {
      clearTimeout(timer);
    }
    if (body?.ok === true && response.ok) return body.result;
    if (body?.ok !== false) throw new TelegramError(`Telegram ${method}: unexpected response; delivery status is unknown`, {
      method, status: response.status, transient: true, deliveryUnknown: mutating,
    });
    const errorCode = Number(body.error_code || response.status);
    const retryAfter = Number(body.parameters?.retry_after);
    throw new TelegramError(`Telegram ${method}: ${this.#redact(body.description || `HTTP ${response.status}`)}`, {
      method, errorCode, status: response.status,
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfter } : {}),
      transient: errorCode === 429 || errorCode >= 500,
      // Treat a server error conservatively, even when a proxy returned a Bot API envelope.
      deliveryUnknown: mutating && errorCode >= 500,
    });
  }

  getMe() {
    return this.call('getMe');
  }

  getUpdates(options = {}) {
    return this.call('getUpdates', { timeout: 0, allowed_updates: ['message'], ...options });
  }

  async sendListing(chatId, listing, { onProgress = async () => {}, progress } = {}) {
    if (!(typeof chatId === 'number' && Number.isSafeInteger(chatId) && chatId !== 0) &&
        !(typeof chatId === 'string' && /^-?[1-9]\d*$|^@[A-Za-z0-9_]{5,}$/u.test(chatId))) {
      throw new TypeError('Telegram chat ID must be a numeric ID or a channel username');
    }
    const state = progress ? structuredClone(progress) : {
      version: 1, mode: this.mode === 'classic' ? 'classic' : 'rich', nextStep: 0, messageIds: [], pending: null, mediaFallbackSteps: [], photoLimit: PHOTO_LIMIT,
    };
    if (state.version !== 1 || !['rich', 'classic'].includes(state.mode) || !Number.isInteger(state.nextStep) || state.nextStep < 0 ||
        !Array.isArray(state.messageIds) || !Array.isArray(state.mediaFallbackSteps)) throw new TypeError('Invalid Telegram delivery progress');
    if (state.pending) throw new TelegramError('Previous Telegram delivery may have succeeded; manual review is required before retrying', { deliveryUnknown: true, progress: state });
    const save = async () => onProgress(structuredClone(state));
    state.mediaUploadSteps ??= [];
    if (!Array.isArray(state.mediaUploadSteps)) throw new TypeError('Invalid Telegram media upload progress');
    let steps = plans(chatId, listing, state.mode);
    if (state.photoLimit === undefined) {
      // Older plans sent every photo, potentially in several album steps/cards.
      // Preserve confirmed text progress while skipping the newly unwanted extra photos.
      const photoCount = photoUrls(listing).length;
      if (photoCount > PHOTO_LIMIT) {
        if (state.mode === 'classic' && state.nextStep > 0) {
          state.nextStep = Math.max(1, state.nextStep - Math.ceil(photoCount / 10) + 1);
        } else if (state.mode === 'rich') state.nextStep = Math.min(state.nextStep, steps.length);
      }
      state.photoLimit = PHOTO_LIMIT;
    }
    if (state.nextStep > steps.length) throw new TypeError('Delivery progress does not match the listing');
    while (state.nextStep < steps.length) {
      const step = steps[state.nextStep];
      const useFallback = state.mediaFallbackSteps.includes(step.key);
      const request = useFallback && step.fallback ? step.fallback : step;
      const useUpload = !useFallback && state.mediaUploadSteps.includes(step.key);
      let prepared;
      if (useUpload) {
        // No Telegram request has started yet: a failed CDN download is safe to fall back.
        try { prepared = await preparePhotoUpload(request.payload, { download: this.photoDownloader }); }
        catch {
          state.mediaFallbackSteps.push(step.key);
          await save();
          continue;
        }
      }
      state.pending = step.key;
      await save();
      let result;
      try {
        result = await this.call(request.method, prepared?.payload || request.payload, { attachments: prepared?.attachments });
      } catch (error) {
        if (error.deliveryUnknown) {
          error.progress = structuredClone(state);
          throw error;
        }
        state.pending = null;
        if (!useFallback && step.fallback && mediaRejected(error)) {
          // A definite media rejection means nothing was sent. Upload bytes before
          // degrading to links; ambiguous outcomes are never retried automatically.
          if (useUpload) state.mediaFallbackSteps.push(step.key);
          else state.mediaUploadSteps.push(step.key);
          await save();
          continue;
        }
        if (this.mode === 'auto' && state.mode === 'rich' && state.nextStep === 0 && richUnsupported(error)) {
          state.mode = 'classic';
          state.mediaFallbackSteps = [];
          state.mediaUploadSteps = [];
          steps = plans(chatId, listing, 'classic');
          await save();
          continue;
        }
        await save();
        error.progress = structuredClone(state);
        throw error;
      }
      state.messageIds.push(...(Array.isArray(result) ? result : [result]).map(item => item?.message_id).filter(Number.isSafeInteger));
      state.nextStep++;
      state.pending = null;
      try {
        await save();
      } catch {
        throw new TelegramError('Telegram delivery succeeded but its checkpoint could not be saved; manual review is required', {
          deliveryUnknown: true, progress: structuredClone(state),
        });
      }
    }
    return { mode: state.mode, messageIds: state.messageIds, photoFallback: state.mediaFallbackSteps.length > 0, progress: state };
  }
}
