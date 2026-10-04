import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, validateConfig, validateFilters } from '../src/config.js';

const env = { TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_IDS: '123,-100456' };
const source = { kind: 'olx', searchUrls: ['https://www.olx.ua/uk/nedvizhimost/kvartiry/dolgosrochnaya-arenda-kvartir/odessa/'] };
const config = (overrides = {}) => ({ sources: [{ ...source }], ...overrides });

test('config provides bounded polling, Odessa filters, private admin, and file-relative storage defaults', () => {
  const actual = validateConfig(config(), { env, configPath: resolve('settings', 'config.json') });
  assert.equal(actual.pollIntervalSeconds, 120);
  assert.equal(actual.firstRun, 'baseline');
  assert.equal(actual.databasePath, resolve('settings', 'data', 'bot.sqlite'));
  assert.deepEqual(actual.telegram.chatIds, ['123', '-100456']);
  assert.deepEqual(actual.telegram.adminChatIds, ['123']);
  assert.equal(actual.telegram.mode, 'auto');
  assert.deepEqual(actual.filters.cities, ['Одесса']);
  assert.ok(actual.filters.residentialComplexes.includes('Одеські традиції'));
  assert.equal(actual.sources[0].maxPages, 3);
  assert.equal(actual.sources[0].requestDelayMs, 1500);
});

test('dry run does not require Telegram credentials, normal start does', () => {
  assert.equal(validateConfig(config(), { env: {}, requireTelegram: false }).telegram.token, '');
  assert.throws(() => validateConfig(config(), { env: {} }), /TELEGRAM_BOT_TOKEN/);
  assert.throws(() => validateConfig(config(), { env: { TELEGRAM_BOT_TOKEN: 'test' } }), /TELEGRAM_CHAT_IDS/);
  assert.throws(() => validateConfig(config({ telegram: { token: 'do-not-print-me' } }), { env }), /Remove telegram.token/);
});

test('Telegram IDs preserve group signs, reject malformed input, and constrain admins', () => {
  const actual = validateConfig(config({ telegram: { chatIds: [123, '-100456'] } }), { env: { TELEGRAM_BOT_TOKEN: 'test' } });
  assert.deepEqual(actual.telegram.chatIds, ['123', '-100456']);
  assert.throws(() => validateConfig(config(), { env: { ...env, TELEGRAM_CHAT_IDS: '123,' } }), /numeric Telegram chat IDs/);
  assert.throws(() => validateConfig(config({ telegram: { adminChatIds: ['777'] } }), { env }), /must also be present/);
  assert.throws(() => validateConfig(config({ telegram: { chatIds: [Number.MAX_SAFE_INTEGER + 1] } }), { env: { TELEGRAM_BOT_TOKEN: 'test' } }), /numeric Telegram chat IDs/);
});

test('polling and crawling limits reject risky or accidental configurations', () => {
  for (const value of [0, 59, 301, 1.5, '120']) {
    assert.throws(() => validateConfig(config({ pollIntervalSeconds: value }), { env }), /pollIntervalSeconds/);
  }
  for (const [key, value] of [['maxPages', 11], ['maxListings', 201], ['requestDelayMs', 499]]) {
    assert.throws(() => validateConfig(config({ sources: [{ ...source, [key]: value }] }), { env }), new RegExp(key));
  }
});

test('provider URLs cannot use arbitrary hosts, deceptive suffixes, credentials, or unsupported protocols', () => {
  for (const url of ['http://127.0.0.1/path', 'https://olx.ua.evil.example/path', 'https://evil-olx.ua/path', 'file:///tmp/search', 'https://user:password@olx.ua/path', 'https://olx.ua:1234/path', 'https://dom.ria.com/search']) {
    assert.throws(() => validateConfig(config({ sources: [{ kind: 'olx', searchUrls: [url] }] }), { env }), /public olx.ua/);
  }
  assert.throws(() => validateConfig(config({ sources: [{ kind: 'olx', searchUrls: [] }] }), { env }), /saved rental-search URL/);
  assert.throws(() => validateConfig(config({ sources: [{ ...source, enabled: false }] }), { env }), /Enable at least one/);
  assert.throws(() => validateConfig(config({ sources: [source, source] }), { env }), /unique id/);
});

test('runtime filter validation preserves explicit clearing and requires explicit price units', () => {
  assert.deepEqual(validateFilters().cities, []);
  assert.deepEqual(validateFilters({ cities: [], residentialComplexes: [] }, { defaults: true }).cities, []);
  assert.deepEqual(validateFilters({ cities: [' Одеса ', 'Одеса'] }).cities, ['Одеса']);
  assert.equal(validateFilters({ minPrice: 5000, currency: 'грн.' }).currency, 'UAH');
  assert.throws(() => validateFilters({ maxPrice: 5000 }), /Set filters.currency/);
  assert.throws(() => validateFilters({ minPrice: 6000, maxPrice: 5000, currency: 'UAH' }), /cannot exceed/);
  assert.throws(() => validateFilters({ minPrice: -1, currency: 'UAH' }), /nonnegative/);
  assert.throws(() => validateFilters({ currency: 'unknown' }), /UAH, USD, or EUR/);
  assert.throws(() => validateFilters({ streets: [''] }), /nonempty strings/);
});

test('JSON loader handles BOM, missing files, and parse errors without exposing config contents', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rieltor-config-'));
  try {
    const file = join(directory, 'config.json');
    assert.throws(() => loadConfig(file, env), /Config file not found/);
    writeFileSync(file, '\ufeff' + JSON.stringify(config()));
    assert.equal(loadConfig(file, env).databasePath, join(directory, 'data', 'bot.sqlite'));
    writeFileSync(file, '{ "token": "secret-value",');
    assert.throws(() => loadConfig(file, env), error => error.message === `Invalid JSON in ${file}.`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('health alerts default on, can be disabled in config or env, and reject junk', () => {
  assert.equal(validateConfig(config(), { env }).telegram.healthAlerts, true);
  assert.equal(validateConfig(config({ telegram: { healthAlerts: false } }), { env }).telegram.healthAlerts, false);
  assert.equal(validateConfig(config(), { env: { ...env, TELEGRAM_HEALTH_ALERTS: 'false' } }).telegram.healthAlerts, false);
  assert.equal(validateConfig(config({ telegram: { healthAlerts: false } }), { env: { ...env, TELEGRAM_HEALTH_ALERTS: 'true' } }).telegram.healthAlerts, true);
  assert.throws(() => validateConfig(config(), { env: { ...env, TELEGRAM_HEALTH_ALERTS: 'maybe' } }), /TELEGRAM_HEALTH_ALERTS must be true or false/);
});

test('proxy is off by default and every source may use it', () => {
  const actual = validateConfig(config(), { env });
  assert.equal(actual.proxy.enabled, false);
  assert.deepEqual(actual.proxy.entries, []);
  assert.equal(actual.proxy.rotateEvery, 20);
  assert.equal(actual.proxy.switchAfterErrors, 3);
  assert.equal(actual.proxy.cooldownSeconds, 600);
  assert.equal(actual.sources[0].proxy, true);
});

test('proxy pool is configured from config.json, with credentials only allowed from PROXY_URLS', () => {
  const fromFile = validateConfig(config({ proxy: { urls: ['direct', 'socks5://1.2.3.4:1080'], rotateEvery: 5, switchAfterErrors: 2, listUrls: ['https://lists.example/p.txt'] } }), { env });
  assert.equal(fromFile.proxy.enabled, true);
  assert.deepEqual(fromFile.proxy.entries.map(entry => entry.key), ['direct', 'socks5://1.2.3.4:1080']);
  assert.deepEqual([fromFile.proxy.rotateEvery, fromFile.proxy.switchAfterErrors], [5, 2]);
  assert.throws(() => validateConfig(config({ proxy: { urls: ['http://user:secret@1.2.3.4:80'] } }), { env }), error => /PROXY_URLS/.test(error.message) && !/secret/.test(error.message));
  const fromEnv = validateConfig(config({ proxy: { urls: ['9.9.9.9:80'] } }), { env: { ...env, PROXY_URLS: 'http://u:p@1.1.1.1:80, socks5://2.2.2.2:1080\nhttp://3.3.3.3:81' } });
  assert.deepEqual(fromEnv.proxy.entries.map(entry => entry.label), ['1.1.1.1:80', '2.2.2.2:1080', '3.3.3.3:81']);
  assert.equal(fromEnv.proxy.entries[0].username, 'u');
});

test('proxy settings are validated and a source can opt out', () => {
  assert.throws(() => validateConfig(config({ proxy: { enabled: true } }), { env }), /proxy\.enabled needs/);
  assert.throws(() => validateConfig(config({ proxy: { urls: ['nonsense'] } }), { env }), /proxy\.urls entry 1: Invalid proxy/);
  assert.throws(() => validateConfig(config(), { env: { ...env, PROXY_URLS: '1.1.1.1:80,bogus' } }), /PROXY_URLS entry 2/);
  assert.throws(() => validateConfig(config({ proxy: { urls: ['direct'], switchAfterErrors: 0 } }), { env }), /proxy\.switchAfterErrors/);
  assert.throws(() => validateConfig(config({ proxy: { urls: ['direct'], rotateEvery: -1 } }), { env }), /proxy\.rotateEvery/);
  assert.throws(() => validateConfig(config({ proxy: { listUrls: ['http://lists.example/p.txt'] } }), { env }), /HTTPS/);
  assert.equal(validateConfig(config({ proxy: { urls: ['direct'], enabled: false } }), { env }).proxy.enabled, false);
  assert.equal(validateConfig(config({ sources: [{ ...source, proxy: false }] }), { env }).sources[0].proxy, false);
  assert.throws(() => validateConfig(config({ sources: [{ ...source, proxy: 'maybe' }] }), { env }), /sources\[0\]\.proxy/);
});

test('proxy sources: all or by name, with screening defaults modelled on the proxy-extension', () => {
  const all = validateConfig(config({ proxy: { sources: 'all' } }), { env });
  assert.equal(all.proxy.enabled, true);
  assert.equal(all.proxy.sources.length, 7);
  assert.deepEqual([all.proxy.screen, all.proxy.screenLimit, all.proxy.screenConcurrency, all.proxy.maxListProxies, all.proxy.refreshMinutes, all.proxy.connectTimeoutMs], [true, 300, 40, 50, 15, 8000]);
  assert.deepEqual(validateConfig(config({ proxy: { sources: ['monosans', 'monosans', 'speedx'] } }), { env }).proxy.sources, ['monosans', 'speedx']);
  assert.throws(() => validateConfig(config({ proxy: { sources: ['nope'] } }), { env }), /unknown source "nope"/);
  assert.throws(() => validateConfig(config({ proxy: { sources: ['monosans'], screenLimit: -1 } }), { env }), /proxy\.screenLimit/);
  assert.equal(validateConfig(config({ proxy: { sources: 'all', screen: false } }), { env }).proxy.screen, false);
  assert.equal(validateConfig(config({ proxy: { sources: 'all', enabled: false } }), { env }).proxy.enabled, false);
});

test('screening limits accept 0 for "everything" and refresh can be set to 90 minutes', () => {
  const actual = validateConfig(config({ proxy: { sources: 'all', screenLimit: 0, maxListProxies: 0, screenConcurrency: 200, refreshMinutes: 90 } }), { env }).proxy;
  assert.deepEqual([actual.screenLimit, actual.maxListProxies, actual.screenConcurrency, actual.refreshMinutes], [0, 0, 200, 90]);
  assert.throws(() => validateConfig(config({ proxy: { sources: 'all', screenLimit: -1 } }), { env }), /proxy\.screenLimit/);
  assert.throws(() => validateConfig(config({ proxy: { sources: 'all', screenConcurrency: 201 } }), { env }), /proxy\.screenConcurrency/);
});

test('proxy countries accept codes and names, are deduplicated, and need a geo-aware source', () => {
  const actual = validateConfig(config({ proxy: { sources: 'all', countries: ['UA', 'bulgaria', 'Moldova', 'pl', 'ua'] } }), { env }).proxy;
  assert.deepEqual(actual.countries, ['UA', 'BG', 'MD', 'PL']);
  assert.deepEqual(validateConfig(config({ proxy: { sources: 'all' } }), { env }).proxy.countries, []);
  assert.throws(() => validateConfig(config({ proxy: { sources: 'all', countries: ['bolgaria'] } }), { env }), /unknown country "bolgaria"/);
  assert.throws(() => validateConfig(config({ proxy: { sources: ['monosans', 'speedx'], countries: ['UA'] } }), { env }), /reports countries/);
  assert.equal(validateConfig(config({ proxy: { sources: ['geonode', 'monosans'], countries: ['UA'] } }), { env }).proxy.countries[0], 'UA');
});
