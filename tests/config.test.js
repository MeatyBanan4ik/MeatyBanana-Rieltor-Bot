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
