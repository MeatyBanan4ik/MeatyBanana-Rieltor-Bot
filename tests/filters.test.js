import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesFilters, normalizeText } from '../src/filters.js';

test('RU/UA city aliases and punctuation-normalized apartment complexes match', () => {
  assert.equal(matchesFilters({ city: 'Одеса', title: 'Квартира в ЖК «Одесские традиции»' }, {
    cities: ['Одесса'], residentialComplexes: ['Одесские традиции'],
  }), true);
  assert.equal(matchesFilters({ title: 'Киев, уютная квартира' }, { cities: ['Київ'] }), true);
  assert.equal(normalizeText('  СОЛОМ’ЯНСЬКА, 5  '), normalizeText("Солом'янська 5"));
});

test('city constraint ANDs with street/complex alternatives and respects structured city', () => {
  const filters = { cities: ['Одеса'], streets: ['Михайловская'], residentialComplexes: ['Одесские традиции'] };
  assert.equal(matchesFilters({ city: 'Одесса', address: 'Михайловская 18' }, filters), true);
  assert.equal(matchesFilters({ city: 'Одесса', description: 'Есть квартира в ЖК Одесские традиции' }, filters), true);
  assert.equal(matchesFilters({ city: 'Киев', description: 'Одесса, Одесские традиции' }, filters), false);
  assert.equal(matchesFilters({ city: 'Одесса', street: 'Дерибасовская' }, filters), false);
  assert.equal(matchesFilters({ title: 'Одесские традиции' }, filters), false);
});

test('all location mode requires one match in each configured category', () => {
  const filters = { streets: ['Михайловская', 'Дальницкая'], residentialComplexes: ['Одесские традиции'], locationMatch: 'all' };
  assert.equal(matchesFilters({ title: 'Одесские традиции', address: 'Дальницкая 50' }, filters), true);
  assert.equal(matchesFilters({ title: 'Одесские традиции', address: 'Другая улица' }, filters), false);
  assert.equal(matchesFilters({ address: 'Дальницкая 50' }, { streets: filters.streets, locationMatch: 'all' }), true);
});

test('street and complex filters search structured fields, title, description, and address', () => {
  for (const field of ['street', 'address', 'description', 'title']) {
    assert.equal(matchesFilters({ [field]: 'Квартира: вулиця Солом’янська, 5' }, { streets: ["вул. Солом'янська"] }), true);
  }
  assert.equal(matchesFilters({ residentialComplex: 'Одеські традиції' }, { residentialComplexes: ['ЖК Одеські традиції'] }), true);
  assert.equal(matchesFilters({ address: { street: 'Михайловская', city: 'Одеса' } }, { cities: ['Одесса'], streets: ['Михайловская'] }), true);
});

test('whole-word matching avoids tiny substring and similar-name false positives', () => {
  assert.equal(matchesFilters({ title: 'ул. Леси Украинки' }, { streets: ['Лес'] }), false);
  assert.equal(matchesFilters({ title: 'Большая Арнаутская' }, { streets: ['Малая Арнаутская'] }), false);
  assert.equal(matchesFilters({ city: 'Новокиевка' }, { cities: ['Киев'] }), false);
  assert.equal(matchesFilters({ title: 'Квартира посуточно' }, { excludeKeywords: ['посуточно'] }), false);
  assert.equal(matchesFilters({ title: 'Просуточное описание' }, { excludeKeywords: ['сутки'] }), true);
});

test('price filters never convert currencies and reject unknown prices or currencies', () => {
  const filters = { minPrice: 5000, maxPrice: 12000, currency: 'UAH' };
  assert.equal(matchesFilters({ price: 12000, currency: 'грн' }, filters), true);
  assert.equal(matchesFilters({ price: { amount: 5000, currency: 'UAH' } }, filters), true);
  assert.equal(matchesFilters({ price: 8000, currency: 'USD' }, filters), false);
  assert.equal(matchesFilters({ price: 8000 }, filters), false);
  assert.equal(matchesFilters({ currency: 'UAH' }, filters), false);
  assert.equal(matchesFilters({ price: '8000', currency: 'UAH' }, filters), false);
  assert.equal(matchesFilters({ price: 12001, currency: 'UAH' }, filters), false);
  assert.equal(matchesFilters({ price: 8000, currency: 'UAH' }, { maxPrice: 10000 }), false);
});

test('no filters accept incomplete listings and configured locations fail when unavailable', () => {
  assert.equal(matchesFilters({}, {}), true);
  assert.equal(matchesFilters(null, {}), false);
  assert.equal(matchesFilters({}, { cities: ['Одеса'] }), false);
  assert.equal(matchesFilters({}, { residentialComplexes: ['Одесские традиции'] }), false);
});
