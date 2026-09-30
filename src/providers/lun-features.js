import { featureBag } from './features.js';

// Display enums verified against LUN's public 2026-09-30 page bundles:
// 3ufx3mt5orwut.js (heating/house/wall) and 0l1tk__a9sigv.js (house details).
// These are semantic enum strings, never guesses from numerical IDs.
const heating = {
  autonomous: 'Автономне опалення', individual: 'Індивідуальне опалення', centralized: 'Централізоване опалення',
  no_heating: 'Без опалення', central: 'Центральне опалення', stove: 'Пічне опалення',
  solid_fuel_boiler: 'Котел твердопаливний', gas_boiler: 'Котел газовий', electric_boiler: 'Котел електричний',
  diesel_boiler: 'Котел рідкопаливний / дизельний', combined_boiler: 'Котел комбінований', heat_pump: 'Тепловий насос', solar_system: 'Геліосистема',
};
const house = {
  apps: 'АППС', apps_lux: 'АППС-люкс', bps: 'БПС', hostinka: 'Гостинка', pre_revolutionary: 'Дореволюційний',
  radmin: 'Совмін', special_project: 'Новобудова', stalinka: 'Сталінка', khrushchevka: 'Хрущівка',
  czech_project: 'Чеський проєкт', belgian_project: 'Бельгійський проєкт', polish_house: 'Польський будинок',
  austrian_lux: 'Австрійський люкс', polish_lux: 'Польський люкс', malosimeyka: 'Малосімейка', duplex: 'Дуплекс',
  house: 'Окремий будинок', dacha: 'Дача', part_of_house: 'Частина будинку', townhouse: 'Таунхаус', modular: 'Модульний будинок', wing: 'Флігель',
  series_134: 'Серія 134', series_87: 'Серія 87', series_96: 'Серія 96', series_es: 'Серія ЕС', series_kp: 'Серія КП',
  series_kt: 'Серія КТ', series_t: 'Серія Т', series_ks: 'Серія КС', series_215: 'Серія 215',
};
const walls = { brick: 'Цегляна технологія', panel: 'Панельна технологія', insulated_panel: 'Утеплена панель', monolithic_frame: 'Монолітно-каркасна', block: 'Блочна технологія' };
const householdFields = [
  ['hotWaterName', 'Гаряча вода', { gas_column: 'Газова колонка', centralized: 'Централізована гаряча вода', gas_boiler: 'Газовий котел', electric_boiler: 'Електричний бойлер', none: 'Немає гарячої води' }],
  ['coldWaterName', 'Холодна вода', { plumbing: 'Водопровід', delivered: 'Привозна вода', well: 'Колодязь', borehole: 'Свердловина', none: 'Немає холодної води' }],
  ['gasTypeName', 'Газопостачання', { natural: 'Природний газ', bottled: 'Балонний газ', centralized_on_plot: 'Централізований газ на ділянці', centralized_in_house: 'Централізований газ у будинку', none: 'Немає газу' }],
  ['internetTypeName', 'Інтернет', { wired: 'Дротовий (кабельний) інтернет', fiber: 'Оптоволоконний інтернет', wireless: 'Бездротовий інтернет', none: 'Немає інтернету' }],
  ['kitchenStoveName', 'Кухонна плита', { electric: 'Електрична кухонна плита', gas: 'Газова кухонна плита', combined: 'Комбінована кухонна плита' }],
  ['kitchenTypeName', 'Кухня', { studio: 'Кухня-студія', separate: 'Окрема кухня' }],
  ['sewerageName', 'Каналізація', { centralized: 'Централізована каналізація', own: 'Своя каналізація', outdoor: 'Зручності у дворі' }],
  ['materialTypeName', 'Матеріал будинку', { block_brick: 'Блочно-цегляний', brick: 'Цегляний', brick_monolithic: 'Цегляно-монолітний', red_brick: 'Червона цегла', monolithic_concrete: 'Монолітно-бетонний', foam_concrete: 'Пінобетон', shell_rock: 'Ракушняк', shell_rock_and_brick: 'Ракушняк і цегла', cinder_block: 'Шлакоблок', wooden: 'Дерев’яний', gas_block: 'Газоблок', ceramic_block: 'Керамблок' }],
  ['foundationTypeName', 'Фундамент', { blocks: 'Блоки', reinforced_concrete: 'Залізобетон', brick: 'Цегла' }],
  ['roofTypeName', 'Дах', { tile: 'Черепиця', slate: 'Шифер', metal_tile: 'Металочерепиця', other: 'Інше' }],
  ['accessRoadName', 'Під’їзна дорога', { asphalt: 'Асфальт', concrete: 'Бетон', dirt: 'Ґрунт' }],
];

export function lunFeatures(card) {
  const bag = featureBag();
  for (const [field, label, unit] of [
    ['roomCount', 'Кількість кімнат'], ['areaTotal', 'Загальна площа', 'м²'], ['areaLiving', 'Житлова площа', 'м²'],
    ['areaKitchen', 'Площа кухні', 'м²'], ['floor', 'Поверх'], ['floorCount', 'Поверховість'],
    ['ceilingHeight', 'Висота стелі', 'м'], ['builtYear', 'Рік будівництва'],
  ]) bag.numeric(label, card[field], unit);
  for (const [label, value] of [['Тип будинку', house[card.houseTypeName]], ['Тип стін', walls[card.wallTypeName]], ['Опалення', heating[card.heatingSystemName]]]) bag.add(label, value);
  if (typeof card.withoutRenovation === 'boolean') bag.add('Ремонт', card.withoutRenovation ? 'Без ремонту' : 'З ремонтом');
  if (typeof card.hasGas === 'boolean') {
    bag.add('Газ', card.hasGas ? 'Є' : 'Немає', 'Комунікації');
    if (card.hasGas) bag.amenities.add('Газ');
  }
  if (card.withoutCommission === true) { bag.add('Комісія', 'Без комісії', 'Условия'); bag.amenities.add('Без комиссии'); }
  else if (card.commissionRate !== undefined && card.commissionRate !== null) bag.add('Комісія', `${card.commissionRate}${card.commissionType || ''}`, 'Условия');
  if (card.isOwner === true) { bag.add('Оголошення', 'Від власника', 'Условия'); bag.amenities.add('От владельца'); }
  if (typeof card.childrenAllowed === 'boolean') {
    bag.add('Проживання з дітьми', card.childrenAllowed ? 'Можна з дітьми' : 'Без дітей', 'Условия');
    if (card.childrenAllowed) bag.amenities.add('Можно с детьми');
  }
  const pets = { yes: 'Можна з тваринами', some: 'Можна з деякими тваринами', no: 'Без тварин' }[card.petsAllowedFull];
  if (pets) { bag.add('Домашні тварини', pets, 'Условия'); bag.benefit(pets); }
  // False/null in these optional fields means the website makes no affirmative
  // claim, not proof that the service cannot work during an outage.
  for (const [field, label, amenity] of [
    ['autonomyPower', 'Резервне живлення', 'Резервное питание'], ['autonomyHeat', 'Опалення', 'Отопление без света'],
    ['autonomyWater', 'Водопостачання', 'Вода без света'], ['autonomyNet', 'Інтернет', 'Интернет без света'], ['autonomyLift', 'Ліфт', 'Лифт без света'],
  ]) if (card[field] === true) { bag.add(label, 'Працює без світла', 'Коли немає світла'); bag.amenities.add(amenity); }
  const shelter = (card.shelter || []).map(value => ({ underground_parking: 'Підземний паркінг', basement: 'Підвал', special: 'Спеціалізоване укриття' })[value]).filter(Boolean);
  if (shelter.length) { bag.add('Укриття', shelter, 'Безпека'); bag.amenities.add('Укрытие'); }
  for (const furnishing of card.furniture || []) {
    const value = typeof furnishing === 'string' ? furnishing : furnishing.name;
    bag.add('У квартирі є', value, 'Удобства'); bag.benefit(value);
  }
  const details = card.houseData || {};
  for (const [field, label, values] of householdFields) {
    const value = values[details[field]];
    if (value) { bag.add(label, value, 'Деталі'); bag.benefit(value); }
  }
  for (const [field, label] of [['bedroomCount', 'Спальні'], ['balconyCount', 'Балкони'], ['toiletsCount', 'Туалети'], ['parkingCount', 'Паркомісця']]) bag.numeric(label, details[field], '', 'Деталі');
  if (typeof details.basement === 'boolean') bag.add('Підвал', details.basement ? 'Є' : 'Немає', 'Деталі');
  // Relevant structured fields that already carry human-readable names.
  for (const feature of details.landFeatures || []) if (feature?.name) bag.phrase(feature.name, 'Ділянка');
  bag.add('Знайдено на ЛУН', card.insertTime, 'Дати оголошення');
  bag.add('Оновлено на ЛУН', card.downloadTime, 'Дати оголошення');
  return bag.result();
}
