const cities = [
  ['Одеса', ['Одесса', 'Odessa', 'Odesa'], 'odessa', 'odesa'],
  ['Київ', ['Киев', 'Kyiv', 'Kiev'], 'kiev', 'kyiv'],
  ['Львів', ['Львов', 'Lviv', 'Lvov'], 'lvov', 'lviv'],
  ['Дніпро', ['Днепр', 'Днепропетровск', 'Dnipro'], 'dnepr', 'dnipro'],
  ['Харків', ['Харьков', 'Kharkiv', 'Kharkov'], 'kharkov', 'kharkiv'],
];

export const CITY_PRESETS = cities.map(([name, aliases, slug, lunSlug]) => ({
  name, aliases: [name, ...aliases], cities: [name, ...aliases],
  searchUrls: {
    domria: [`https://dom.ria.com/uk/arenda-kvartir/${slug}/`],
    lun: [`https://lun.ua/rent/${lunSlug}/flats?sort=insert_time`],
    olx: [`https://www.olx.ua/uk/nedvizhimost/kvartiry/dolgosrochnaya-arenda-kvartir/${slug === 'dnepr' ? 'dnepr' : slug}/?search%5Border%5D=created_at%3Adesc`],
  },
}));

export function resolveCity(input) {
  const value = String(input).trim().toLocaleLowerCase();
  return CITY_PRESETS.find(city => city.aliases.some(alias => alias.toLocaleLowerCase() === value)) || null;
}
