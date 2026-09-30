import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { parseDomriaDetail } from '../src/providers/domria.js';
import { parseLunDetail, flightText } from '../src/providers/lun.js';
import { parseOlxDetail, olxRef, olxState } from '../src/providers/olx.js';
import { initialState, jsonAt } from '../src/providers/shared.js';
import { confirmedAmenity, domriaFeatures, olxFeatures } from '../src/providers/features.js';
import { lunFeatures } from '../src/providers/lun-features.js';

// Reduced live 2026-09-30 source structures; contact/account data removed.
// DOM: /uk/realty-34978875.html, /uk/realty-34953006.html
// LUN: /realty/4727417064
// OLX: /d/uk/obyavlenie/sdaetsya-3komnatnaya-vorontsovskiy-pereulok-evropeyskaya-ploschad-ID10cuGZ.html
const fixture = name => fs.readFile(new URL(`fixtures/${name}.html`, import.meta.url), 'utf8');
const getValue = (listing, label) => listing.features.find(feature => feature.label === label)?.value;

test('DOM.RIA keeps each translated feature group, utility costs, amenities and district names', async () => {
  const html = await fixture('domria-features');
  const listing = parseDomriaDetail(html, { id: '34978875', url: 'https://dom.ria.com/uk/realty-34978875.html' }, 'domria');
  const raw = initialState(html).listing.data.realty;
  assert.equal(getValue(listing, 'Загальна площа'), '42 м²');
  assert.equal(getValue(listing, 'Поверх'), '16');
  assert.equal(getValue(listing, 'Поверховість'), '17');
  assert.equal(getValue(listing, 'Домашні тварини'), 'Без тварин');
  assert.equal(listing.district, 'Київський');
  assert.equal(listing.subdistrict, 'Південний');
  for (const section of raw.secondaryParams) {
    for (const entry of section.items) {
      assert.ok(listing.features.some(feature => feature.group === section.groupName &&
        (feature.value === entry.label || `${feature.label}: ${feature.value}` === entry.label)), entry.label);
    }
  }
  assert.ok(listing.features.some(feature => feature.value.includes('Комунальні 2200')));
  assert.ok(listing.features.some(feature => feature.group === 'Переваги' && feature.value === 'Територія під охороною'));
  assert.ok(listing.amenities.includes('Лифт без света'));
  assert.ok(!listing.amenities.some(value => /животными/.test(value)));
  assert.ok(!listing.features.some(feature => feature.label === 'Статус перевірки'));
  assert.ok(!listing.features.some(feature => /Договір купівлі-продажу|3233 квартири|2\.7 м/.test(feature.value)), 'developer sale specifications are not rental attributes');
  assert.equal(listing.updatedAt, '2026-09-29 21:01:28');
});

test('DOM.RIA verification comes from an actual inspection and preserves its date', async () => {
  const listing = parseDomriaDetail(await fixture('domria-verification'), { id: '34953006', url: 'https://dom.ria.com/uk/realty-34953006.html' }, 'domria');
  assert.equal(getValue(listing, 'Статус перевірки'), 'Перевірено по відеодзвінку');
  assert.equal(getValue(listing, 'Дата перевірки'), '2026-09-24 10:40:02');
  assert.ok(listing.amenities.includes('Можно с животными'));
  assert.ok(listing.amenities.includes('Резервное питание'));
  assert.ok(!listing.amenities.includes('Генератор'), 'backup power alone is not proof of a generator');
});

test('LUN extracts all apartment details with verified enum labels and blackout claims', async () => {
  const html = await fixture('lun-features');
  const listing = parseLunDetail(html, { id: '102092465423833102', url: 'https://lun.ua/realty/4727417064' }, 'lun');
  assert.equal(getValue(listing, 'Загальна площа'), '40 м²');
  assert.equal(getValue(listing, 'Житлова площа'), '20 м²');
  assert.equal(getValue(listing, 'Площа кухні'), '10 м²');
  assert.equal(getValue(listing, 'Гаряча вода'), 'Електричний бойлер');
  assert.equal(getValue(listing, 'Інтернет'), 'Оптоволоконний інтернет');
  assert.equal(getValue(listing, 'Кухонна плита'), 'Електрична кухонна плита');
  assert.equal(getValue(listing, 'Кухня'), 'Окрема кухня');
  assert.equal(getValue(listing, 'Спальні'), '1');
  assert.equal(getValue(listing, 'Комісія'), '50%');
  assert.equal(getValue(listing, 'Домашні тварини'), 'Без тварин');
  assert.equal(listing.features.filter(feature => feature.label === 'У квартирі є').length, 7);
  assert.equal(listing.features.filter(feature => feature.group === 'Коли немає світла').length, 3);
  assert.ok(!listing.amenities.includes('Интернет без света'));
  assert.ok(!listing.amenities.includes('Генератор'));
  assert.equal(listing.district, 'Пересипський');
  assert.equal(listing.subdistrict, 'Слобідка');
  assert.equal(listing.sourceFoundAt, '2026-09-30T13:56:43');
  assert.equal(listing.updatedAt, '2026-09-30T13:56:44');
  assert.equal(listing.publishedAt, undefined, 'source discovery is not a publication date');
});

test('LUN suppresses house-name placeholders while preserving a real house number', async () => {
  const html = await fixture('lun-features');
  const flight = flightText(html);
  const card = jsonAt(flight, flight.indexOf('"data":') + 7);
  const house = card.geoEntities.find(geo => geo.type === 'house');
  for (const value of ['Будинок', 'Дом', '45']) {
    house.name = value;
    const record = '1:["$","$L1",null,' + JSON.stringify({ data: card }) + ']';
    const changed = `<script>self.__next_f.push(${JSON.stringify([1, record])})</script>`;
    const listing = parseLunDetail(changed, { id: card.groupId, url: `https://lun.ua/realty/${card.id}` }, 'lun');
    assert.equal(listing.address.includes(value), value === '45');
  }
});

test('OLX preserves every published parameter including complete comma-separated lists', async () => {
  const html = await fixture('olx-features');
  const raw = olxState(html).ad.ad;
  const listing = parseOlxDetail(html, olxRef(raw.url), 'olx');
  for (const param of raw.params) assert.equal(getValue(listing, param.name), param.value, param.name);
  assert.equal(getValue(listing, 'Побутова техніка'), 'Посудомийна машина, Електрочайник, Холодильник, Мікрохвильова піч, Духова шафа, Плита, Пральна машина');
  assert.equal(getValue(listing, 'Ландшафт (до 1 км.)'), 'Парк');
  assert.equal(listing.district, 'Приморський');
  assert.ok(listing.amenities.includes('Вода без света'));
  assert.ok(listing.amenities.includes('Посудомоечная машина'));
  assert.equal(getValue(listing, 'Оновлено'), raw.lastRefreshTime);
});

test('structured checkbox labels survive, while unknown numeric select IDs do not become facts', () => {
  const listing = olxFeatures({ params: [
    { key: 'commission', name: 'Без комісії', type: 'checkbox', value: null, normalizedValue: '1' },
    { key: 'additional', name: 'Додатково', type: 'checkboxes', value: 'Можна студентам, Тільки сім’ям', normalizedValue: ['students', 'families'] },
    { key: 'pets', name: 'Домашні улюбленці', type: 'checkboxes', value: 'Ні 🥺', normalizedValue: ['no'] },
    { key: 'unknown', name: 'Невідома характеристика', type: 'select', value: null, normalizedValue: '8472' },
  ] });
  assert.equal(getValue(listing, 'Без комісії'), 'Так');
  assert.equal(getValue(listing, 'Домашні улюбленці'), 'Ні 🥺');
  assert.ok(listing.amenities.includes('Без комиссии'));
  assert.ok(!listing.amenities.some(value => /животными/.test(value)));
  assert.ok(!listing.features.some(feature => feature.value.includes('8472')));
  assert.deepEqual(domriaFeatures({ characteristics_values: { 8472: 8473 } }, {}).features, []);
  assert.deepEqual(lunFeatures({ heatingSystemName: '8472', houseData: { internetTypeName: '1234' } }).features, []);
});

test('negative or unknown amenities never become affirmative claims', () => {
  for (const value of ['Ліфт не працює', 'Укриття відсутнє', 'Генератора немає', 'Кондиционер отсутствует', 'Нет газа', 'Без тварин', 'Не можна з тваринами']) {
    assert.deepEqual(confirmedAmenity(value, 'Коли немає світла'), [], value);
  }
  const result = lunFeatures({ petsAllowedFull: 'unknown', autonomyPower: null, autonomyHeat: false, withoutCommission: null, hasGas: null });
  assert.deepEqual(result.amenities, []);
  const restrictedPets = lunFeatures({ petsAllowedFull: 'some', autonomyPower: true });
  assert.ok(restrictedPets.amenities.includes('Можно с некоторыми животными'));
  assert.ok(!restrictedPets.amenities.includes('Можно с животными'));
  assert.ok(!restrictedPets.amenities.includes('Генератор'));
});
