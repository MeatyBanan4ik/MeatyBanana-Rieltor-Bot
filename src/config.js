import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { countryCode, parseProxy } from './proxy-parse.js';
import { SOURCES, SOURCE_IDS } from './proxy-sources.js';

const SOURCE_HOSTS = {
  domria: ['dom.ria.com'],
  lun: ['lun.ua'],
  olx: ['olx.ua'],
};

const DEFAULT_FILTERS = {
  cities: ['Одесса'],
  streets: [],
  residentialComplexes: ['Одесские традиции', 'Одеські традиції'],
  locationMatch: 'any',
  excludeKeywords: [],
};

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be an object.`);
  }
  return value;
}

function integer(value, fallback, minimum, maximum, name) {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < minimum || result > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return result;
}

function choice(value, fallback, allowed, name) {
  const result = value ?? fallback;
  if (!allowed.includes(result)) throw new Error(`${name} must be ${allowed.join(' or ')}.`);
  return result;
}

function strings(value, fallback, name) {
  const result = value ?? fallback;
  if (!Array.isArray(result) || result.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${name} must be an array of nonempty strings.`);
  }
  return [...new Set(result.map(item => item.trim()))];
}

function ids(value, name) {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array of Telegram chat IDs.`);
  return [...new Set(value.map(item => {
    if ((typeof item !== 'string' && typeof item !== 'number') ||
        (typeof item === 'number' && !Number.isSafeInteger(item))) {
      throw new Error(`${name} must contain numeric Telegram chat IDs.`);
    }
    const id = String(item).trim();
    if (!/^-?[1-9]\d*$/.test(id) || BigInt(id) > BigInt(Number.MAX_SAFE_INTEGER) ||
        BigInt(id) < -BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${name} must contain nonzero, safe numeric Telegram chat IDs.`);
    }
    return id;
  }))];
}

function envIds(value, fallback, name) {
  return ids(typeof value === 'string' && value.trim() ? value.split(',').map(item => item.trim()) : fallback, name);
}

function flag(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(text)) return true;
  if (['false', '0', 'no', 'off'].includes(text)) return false;
  throw new Error(`${name} must be true or false.`);
}

export function normalizeCurrency(value) {
  if (typeof value !== 'string') return undefined;
  const currency = value.trim().toUpperCase().replaceAll('.', '');
  return ({ UAH: 'UAH', '₴': 'UAH', ГРН: 'UAH', USD: 'USD', '$': 'USD', EUR: 'EUR', '€': 'EUR' })[currency];
}

/** Runtime updates use defaults=false; explicitly empty arrays clear a constraint. */
export function validateFilters(raw = {}, { defaults = false } = {}) {
  object(raw, 'filters');
  const base = defaults ? DEFAULT_FILTERS : {};
  const filters = {
    cities: strings(raw.cities, base.cities ?? [], 'filters.cities'),
    streets: strings(raw.streets, base.streets ?? [], 'filters.streets'),
    residentialComplexes: strings(raw.residentialComplexes, base.residentialComplexes ?? [], 'filters.residentialComplexes'),
    locationMatch: choice(raw.locationMatch, 'any', ['any', 'all'], 'filters.locationMatch'),
    excludeKeywords: strings(raw.excludeKeywords, [], 'filters.excludeKeywords'),
  };
  for (const key of ['minPrice', 'maxPrice']) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] < 0) {
      throw new Error(`filters.${key} must be a nonnegative number.`);
    }
    filters[key] = raw[key];
  }
  if (filters.minPrice !== undefined && filters.maxPrice !== undefined && filters.minPrice > filters.maxPrice) {
    throw new Error('filters.minPrice cannot exceed filters.maxPrice.');
  }
  if (raw.currency !== undefined && raw.currency !== null && raw.currency !== '') {
    filters.currency = normalizeCurrency(raw.currency);
    if (!filters.currency) throw new Error('filters.currency must be UAH, USD, or EUR.');
  }
  if ((filters.minPrice !== undefined || filters.maxPrice !== undefined) && !filters.currency) {
    throw new Error('Set filters.currency (UAH, USD, or EUR) when using a price range. Prices are not converted.');
  }
  return filters;
}

function validateProxy(raw, env) {
  object(raw ?? {}, 'proxy');
  raw ??= {};
  const fromEnv = typeof env.PROXY_URLS === 'string' && env.PROXY_URLS.trim();
  const sources = fromEnv ? env.PROXY_URLS.split(/[\s,]+/).filter(Boolean) : strings(raw.urls, [], 'proxy.urls');
  const entries = [];
  sources.forEach((value, index) => {
    try { entries.push(parseProxy(value, { credentials: Boolean(fromEnv) })); }
    catch (error) { throw new Error(`${fromEnv ? 'PROXY_URLS' : 'proxy.urls'} entry ${index + 1}: ${error.message}`); }
  });
  const listUrls = strings(raw.listUrls, [], 'proxy.listUrls').map(value => {
    let url;
    try { url = new URL(value); } catch { throw new Error('proxy.listUrls contains an invalid URL.'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('proxy.listUrls must be HTTPS URLs without credentials.');
    return url.href;
  });
  const named = raw.sources === 'all' ? SOURCE_IDS : strings(raw.sources, [], 'proxy.sources');
  const unknown = named.find(id => !SOURCE_IDS.includes(id));
  if (unknown) throw new Error(`proxy.sources: unknown source "${unknown}"; use ${SOURCE_IDS.join(', ')} or "all".`);
  const countries = [...new Set(strings(raw.countries, [], 'proxy.countries').map(value => {
    const code = countryCode(value);
    if (!code) throw new Error(`proxy.countries: unknown country "${value}"; use ISO codes like UA, BG, MD, PL or English names.`);
    return code;
  }))];
  if (countries.length && named.length && !named.some(id => SOURCES[id].geo)) {
    throw new Error('proxy.countries needs a source that reports countries: proxifly, geonode or proxyscrape.');
  }
  const enabled = flag(raw.enabled, entries.length > 0 || listUrls.length > 0 || named.length > 0, 'proxy.enabled');
  if (enabled && !entries.length && !listUrls.length && !named.length) throw new Error('proxy.enabled needs proxy.urls, PROXY_URLS, proxy.sources or proxy.listUrls.');
  return {
    enabled, entries, listUrls, sources: [...new Set(named)], countries,
    rotateEvery: integer(raw.rotateEvery, 20, 0, 100000, 'proxy.rotateEvery'),
    switchAfterErrors: integer(raw.switchAfterErrors, 3, 1, 100, 'proxy.switchAfterErrors'),
    cooldownSeconds: integer(raw.cooldownSeconds, 600, 0, 86400, 'proxy.cooldownSeconds'),
    connectTimeoutMs: integer(raw.connectTimeoutMs, 8000, 1000, 60000, 'proxy.connectTimeoutMs'),
    refreshMinutes: integer(raw.refreshMinutes, 15, 5, 1440, 'proxy.refreshMinutes'),
    screen: flag(raw.screen, true, 'proxy.screen'),
    screenLimit: integer(raw.screenLimit, 300, 0, 1000000, 'proxy.screenLimit'),
    screenConcurrency: integer(raw.screenConcurrency, 40, 1, 200, 'proxy.screenConcurrency'),
    maxListProxies: integer(raw.maxListProxies, 50, 0, 1000000, 'proxy.maxListProxies'),
  };
}

function validateSource(raw, index) {
  const name = `sources[${index}]`;
  object(raw, name);
  const kind = choice(raw.kind, undefined, Object.keys(SOURCE_HOSTS), `${name}.kind`);
  const id = raw.id ?? kind;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    throw new Error(`${name}.id must contain 1-64 letters, numbers, underscores, or hyphens.`);
  }
  const enabled = raw.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new Error(`${name}.enabled must be true or false.`);
  const searchUrls = strings(raw.searchUrls, [], `${name}.searchUrls`).map(value => {
    let url;
    try { url = new URL(value); } catch { throw new Error(`${name}.searchUrls contains an invalid URL.`); }
    if (url.protocol !== 'https:' || url.username || url.password ||
        (url.port && url.port !== '443') ||
        !SOURCE_HOSTS[kind].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
      throw new Error(`${name}.searchUrls must use public ${SOURCE_HOSTS[kind].join('/')} HTTPS URLs without credentials.`);
    }
    url.hash = '';
    return url.href;
  });
  if (enabled && !searchUrls.length) throw new Error(`${name}.searchUrls needs at least one saved rental-search URL.`);
  return {
    id, kind, enabled, searchUrls,
    proxy: flag(raw.proxy, true, `${name}.proxy`),
    maxPages: integer(raw.maxPages, 3, 1, 10, `${name}.maxPages`),
    maxListings: integer(raw.maxListings, 60, 1, 200, `${name}.maxListings`),
    requestDelayMs: integer(raw.requestDelayMs, 1500, 500, 300000, `${name}.requestDelayMs`),
  };
}

/** Validate a config object; the bot token is read only from the provided environment. */
export function validateConfig(raw, { configPath = 'config.json', env = process.env, requireTelegram = true } = {}) {
  object(raw, 'config');
  const telegramRaw = object(raw.telegram ?? {}, 'telegram');
  if (telegramRaw.token) throw new Error('Remove telegram.token from the config file; use TELEGRAM_BOT_TOKEN in the environment.');
  const token = typeof env.TELEGRAM_BOT_TOKEN === 'string' ? env.TELEGRAM_BOT_TOKEN.trim() : '';
  const chatIds = envIds(env.TELEGRAM_CHAT_IDS, telegramRaw.chatIds ?? [], 'telegram.chatIds');
  const adminChatIds = envIds(env.TELEGRAM_ADMIN_CHAT_IDS, telegramRaw.adminChatIds ?? chatIds.slice(0, 1), 'telegram.adminChatIds');
  if (requireTelegram && !token) throw new Error('Set TELEGRAM_BOT_TOKEN before starting Telegram delivery.');
  if (requireTelegram && !chatIds.length) throw new Error('Set TELEGRAM_CHAT_IDS or telegram.chatIds before starting Telegram delivery.');
  if (adminChatIds.some(id => !chatIds.includes(id))) throw new Error('Every telegram.adminChatIds entry must also be present in telegram.chatIds.');
  if (!Array.isArray(raw.sources) || !raw.sources.length) throw new Error('sources must be a nonempty array of saved rental searches.');
  const sources = raw.sources.map(validateSource);
  if (new Set(sources.map(source => source.id)).size !== sources.length) throw new Error('Every sources entry must have a unique id.');
  if (!sources.some(source => source.enabled)) throw new Error('Enable at least one source.');
  const databasePath = raw.databasePath ?? 'data/bot.sqlite';
  if (typeof databasePath !== 'string' || !databasePath.trim()) throw new Error('databasePath must be a nonempty path.');
  return {
    pollIntervalSeconds: integer(raw.pollIntervalSeconds, 120, 60, 300, 'pollIntervalSeconds'),
    databasePath: resolve(dirname(resolve(configPath)), databasePath),
    firstRun: choice(raw.firstRun, 'baseline', ['baseline', 'notify'], 'firstRun'),
    requestTimeoutMs: integer(raw.requestTimeoutMs, 20000, 1000, 120000, 'requestTimeoutMs'),
    maxDeliveriesPerCycle: integer(raw.maxDeliveriesPerCycle, 30, 1, 1000, 'maxDeliveriesPerCycle'),
    telegram: { token, chatIds, adminChatIds, mode: choice(telegramRaw.mode, 'auto', ['auto', 'rich', 'classic'], 'telegram.mode'),
      healthAlerts: flag(env.TELEGRAM_HEALTH_ALERTS, flag(telegramRaw.healthAlerts, true, 'telegram.healthAlerts'), 'TELEGRAM_HEALTH_ALERTS') },
    filters: validateFilters(raw.filters ?? {}, { defaults: true }),
    proxy: validateProxy(raw.proxy, env),
    sources,
  };
}

export function loadConfig(configPath = 'config.json', env = process.env, options = {}) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Config file not found: ${configPath}. Copy config.example.json to config.json first.`);
    if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${configPath}.`);
    throw error;
  }
  return validateConfig(raw, { ...options, env, configPath });
}
