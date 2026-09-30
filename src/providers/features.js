import { number, text } from './shared.js';

/** Only called with a site's structured attribute, never a whole description. */
export function confirmedAmenity(value, group = '') {
  const phrase = text(value).toLocaleLowerCase('uk');
  if (/^(?:без комісії|без комиссии)$/.test(phrase)) return ['Без комиссии'];
  if (/^(?:без посередник(?:а|ів)|від власника|от собственника|от владельца)$/.test(phrase)) return ['От владельца'];
  if (/^(?:можна|можно) з?\s*(?:деякими|некоторыми) (?:тваринами|животными)$/.test(phrase)) return ['Можно с некоторыми животными'];
  if (/^(?:можна з тваринами|можно с животными)$/.test(phrase)) return ['Можно с животными'];
  // A negative feature remains in features, but never becomes an affirmative tag.
  if (/^(?:ні(?:\s|$)|нет(?:\s|$)|без\s|немає\s|нет\s|не\s|відсут|отсутств)/.test(phrase)
    || /(?:^|[\s:,(])(?:немає|нет|відсутн\S*|отсутств\S*)(?:\s|$|[,.])/.test(phrase)
    || /(?:^|\s)не\s+(?:прац\S*|работ\S*|дозвол\S*|разреш\S*|підключ\S*|подключ\S*|можна|можно|має)(?:\s|$|[,.])/.test(phrase)) return [];
  const blackout = /немає світла|без світла|блекаут|без света/i.test(group);
  const result = [];
  if (/генератор/.test(phrase)) result.push('Генератор');
  if (/резервн(?:е|ое|е) (?:живлення|питание)|резервного живлення/.test(phrase)) result.push('Резервное питание');
  if (blackout) {
    if (/ліфт|лифт/.test(phrase)) result.push('Лифт без света');
    if (/вод[аоиу]|водопостач|водопопостач/.test(phrase)) result.push('Вода без света');
    if (/опалення|отопление/.test(phrase)) result.push('Отопление без света');
    if (/інтернет|интернет|wi-?fi/i.test(phrase)) result.push('Интернет без света');
  }
  const known = [
    [/укриття|бомбосховище|бомбоубежище|укрытие/, 'Укрытие'],
    [/кондиціонер|кондиционер/, 'Кондиционер'],
    [/пральна машина|пральну машину|стиральная машина/, 'Стиральная машина'],
    [/посудомийна машина|посудомоечная машина/, 'Посудомоечная машина'],
    [/холодильник/, 'Холодильник'],
    [/бойлер/, 'Бойлер'],
    [/оптоволокон|fiber/, 'Оптоволоконный интернет'],
    [/wi-?fi|вай.?фай/i, 'Wi-Fi'],
    [/балкон|лоджі|лоджи/, 'Балкон'],
    [/підігрів підлог|тепла підлог|подогрев пола|теплый пол/, 'Тёплый пол'],
    [/підземн(?:ий|а) парк|подземн(?:ый|ая) парк/, 'Подземный паркинг'],
    [/закрит(?:а територія|ий двір)|закрыт(?:ая территория|ый двор)/, 'Закрытая территория'],
    [/територія під охороною|охорона території|охраняемая территория/, 'Охрана'],
    [/консьєрж|консьерж/, 'Консьерж'],
    [/^газ$|природний газ|централізований газ|газова (?:плита|кухонна плита)/, 'Газ'],
    [/^з меблями$|^с мебелью$/, 'С мебелью'],
    [/можна з дітьми|можно с детьми/, 'Можно с детьми'],
    [/можна студентам|можно студентам/, 'Можно студентам'],
  ];
  for (const [pattern, label] of known) if (pattern.test(phrase)) result.push(label);
  return [...new Set(result)];
}

export function featureBag() {
  const features = [], amenities = new Set(), seen = new Set();
  const add = (label, value, group = 'Характеристики') => {
    const name = text(label), content = text(Array.isArray(value) ? value.join(', ') : value), section = text(group);
    if (!name || !content) return;
    const key = `${section}|${name}|${content}`.toLocaleLowerCase('uk');
    if (!seen.has(key)) { seen.add(key); features.push({ label: name, value: content, group: section }); }
  };
  const benefit = (value, group = '') => confirmedAmenity(value, group).forEach(label => amenities.add(label));
  const phrase = (value, group = 'Характеристики', inferBenefits = false) => {
    const content = text(value);
    if (!content) return;
    const colon = content.indexOf(':');
    if (colon > 0 && colon < 75 && !content.includes('://')) add(content.slice(0, colon), content.slice(colon + 1), group);
    else add('Особливість', content, group);
    if (inferBenefits) benefit(content, group);
  };
  const numeric = (label, value, unit = '', group = 'Характеристики') => {
    const parsed = number(value);
    if (parsed !== undefined && parsed >= 0) add(label, `${parsed}${unit ? ` ${unit}` : ''}`, group);
  };
  return { features, amenities, add, phrase, numeric, benefit, result: () => ({ features, amenities: [...amenities] }) };
}

export function domriaFeatures(item, data) {
  const bag = featureBag();
  for (const [key, label, unit] of [
    ['rooms_count', 'Кількість кімнат'], ['total_square_meters', 'Загальна площа', 'м²'],
    ['living_square_meters', 'Житлова площа', 'м²'], ['kitchen_square_meters', 'Площа кухні', 'м²'],
    ['floor', 'Поверх'], ['floors_count', 'Поверховість'],
  ]) bag.numeric(label, item[key], unit);
  const represented = new Set([
    `${item.rooms_count} кімната`, `${item.rooms_count} кімнати`, `${item.rooms_count} кімнат`,
    `${item.floor} поверх з ${item.floors_count}`, `Загальна площа ${item.total_square_meters} м²`,
    `житлова ${item.living_square_meters} м²`, `кухня ${item.kitchen_square_meters} м²`,
  ]);
  const characteristics = (values, group = 'Характеристики') => {
    for (const entry of values || []) {
      for (const phrase of [].concat(entry?.value || entry?.label || (typeof entry === 'string' ? entry : []) || [])) {
        if (!represented.has(text(phrase))) bag.phrase(phrase, group, true);
      }
    }
  };
  characteristics(item.mainCharacteristics?.chars);
  characteristics(item.mainCharacteristics?.additional);
  characteristics(item.mainCharacteristics?.dashes);
  // These blocks carry their own localized names. Never decode numeric characteristic IDs.
  for (const section of item.secondaryParams || []) {
    for (const entry of section.items || []) bag.phrase(entry.label, section.groupName || 'Характеристики', true);
  }
  const comfortLabels = {
    animals: 'Домашні тварини', heating: 'Опалення', boiler: 'Гаряча вода', internet: 'Інтернет',
    washingMachine: 'Пральна машина', dishwasher: 'Посудомийна машина', refrigerator: 'Холодильник',
    airConditioning: 'Кондиціонер', backupPower: 'Резервне живлення', elevator: 'Ліфт', balcony: 'Балкон / лоджія',
  };
  for (const entry of item.comfortList || []) {
    bag.add(comfortLabels[entry.iconName] || 'Зручність', entry.title, 'Удобства');
    bag.benefit(entry.title);
  }
  for (const entry of item.utpParams || []) bag.phrase(entry.label, 'Переваги', true);
  // inspectedTitle in mainCharacteristics is a generic template, even on unverified ads.
  // Only actual inspection objects count as a verification claim.
  for (const key of ['videoInspection', 'digitalInspection', 'geoInspection', 'documentInspection', 'techPassportInspection', 'inspection']) {
    const inspection = item[key];
    if (!inspection || typeof inspection !== 'object') continue;
    if (inspection.inspectedTitle) bag.add('Статус перевірки', inspection.inspectedTitle, 'Перевірка');
    if (inspection.inspectedAt) bag.add('Дата перевірки', inspection.inspectedAt, 'Перевірка');
    characteristics(inspection.chars, 'Перевірка');
  }
  // Building facts belong to this property's identified building, not similar listings.
  for (const section of data.buildingInfo?.sections || []) {
    for (const row of section.sub || []) bag.phrase(row.title, `Будинок: ${section.header || 'Деталі'}`);
  }
  // newbuildDataOptionsArr advertises the developer's entire project (including
  // sale contracts and generic dimensions), not the rental's actual attributes.
  bag.add('Опубліковано', item.publishing_date, 'Дати оголошення');
  bag.add('Оновлено', item.updated_at, 'Дати оголошення');
  if (item.actualized_at !== item.updated_at) bag.add('Актуалізовано', item.actualized_at, 'Дати оголошення');
  return bag.result();
}

export function olxFeatures(ad) {
  const bag = featureBag();
  const groups = {
    blackout_autonomy: 'Коли немає світла', appliances_2: 'Удобства', multimedia_2: 'Удобства', comfort: 'Удобства',
    communications: 'Комунікації', infrastructure_500_m: 'Інфраструктура', ecosystem_1_km: 'Оточення',
    inclusiveness: 'Інклюзивність', pets: 'Условия', additional: 'Условия', commission: 'Условия',
    cooperate: 'Условия', joint_lease: 'Условия',
  };
  for (const param of ad?.params || []) {
    const label = text(param.name);
    let value = text(param.value);
    if (!value && param.type === 'checkbox' && [true, 1, '1', 'true'].includes(param.normalizedValue)) value = 'Так';
    // Unknown numeric select IDs cannot be turned into human-readable facts.
    if (!label || !value) continue;
    const group = groups[param.key] || 'Характеристики';
    bag.add(label, value, group);
    if (param.key === 'commission' && value === 'Так') bag.amenities.add('Без комиссии');
    else if (param.key === 'pets') {
      if (!/^(?:ні|нет|без|не можна)/i.test(value)) {
        if (/(?:так|можна|да|можно)/i.test(value)) bag.amenities.add('Можно с некоторыми животными');
      }
    } else if (['blackout_autonomy', 'appliances_2', 'multimedia_2', 'comfort', 'communications', 'furnish', 'additional'].includes(param.key)) {
      for (const part of value.split(/[,;]+/)) bag.benefit(part, group);
    }
  }
  bag.add('Опубліковано', ad?.createdTime, 'Дати оголошення');
  bag.add('Оновлено', ad?.lastRefreshTime, 'Дати оголошення');
  return bag.result();
}
