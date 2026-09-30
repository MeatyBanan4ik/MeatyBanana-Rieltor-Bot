import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClient, TelegramError, buildRichMessages, escapeHtml, safeHttpUrl, splitText } from '../src/telegram.js';

const listing = {
  id: '123', source: 'domria', url: 'https://dom.ria.com/uk/realty-test-123.html',
  title: 'Квартира <простора> & світла', price: 16000, currency: 'UAH',
  city: 'Київ', street: 'вул. Січових Стрільців', residentialComplex: 'Тест',
  description: 'Опис <script> & "цитата"\nДругий рядок. 🏡',
  latitude: 50.45, longitude: 30.523,
  photos: ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'],
};

function mockFetch(responses = []) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ method: url.split('/').at(-1), body: JSON.parse(options.body), signal: options.signal });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    const body = response || { ok: true, result: { message_id: calls.length } };
    return { ok: body.ok === true, status: body.error_code || 200, json: async () => body };
  };
  return { calls, fetchImpl };
}

test('native rich card uses correct slideshow, expandable quotation, map, source and literal text schema', () => {
  const [payload] = buildRichMessages('12345', listing);
  assert.equal(payload.chat_id, '12345');
  assert.equal(payload.rich_message.skip_entity_detection, true);
  const blocks = payload.rich_message.blocks;
  assert.deepEqual(blocks[0], { type: 'heading', size: 3, text: listing.title });
  assert.deepEqual(blocks.find(block => block.type === 'slideshow').blocks, listing.photos.map(media => ({
    type: 'photo', photo: { type: 'photo', media },
  })));
  assert.equal(blocks.find(block => block.type === 'expandable_blockquote').text, listing.description);
  const mapDetails = blocks.find(block => block.type === 'details' && block.summary === 'Расположение на карте');
  assert.equal(mapDetails.is_open, undefined);
  assert.deepEqual(mapDetails.blocks[0].location, { latitude: 50.45, longitude: 30.523 });
  assert.equal(payload.reply_markup.inline_keyboard[0][0].url, listing.url);
  assert.ok(blocks.some(block => typeof block.text === 'string' && block.text.includes('ЖК Тест')));
});

test('missing photos or coordinates do not invent content', () => {
  const [payload] = buildRichMessages(123, { ...listing, photos: [], latitude: null, longitude: undefined, description: '' });
  assert.ok(!payload.rich_message.blocks.some(block => ['map', 'slideshow'].includes(block.type)));
  assert.equal(payload.reply_markup.inline_keyboard[0].length, 1);
  assert.equal(payload.rich_message.blocks.find(block => block.type === 'expandable_blockquote').text, 'Описание отсутствует на сайте.');
});

test('rich messages preserve the entire long description with Unicode characters', () => {
  const description = '😺<>&\nЖК '.repeat(6_000);
  const payloads = buildRichMessages(123, { ...listing, description });
  assert.ok(payloads.length > 1);
  assert.equal(payloads.flatMap(payload => payload.rich_message.blocks.filter(block => block.type === 'expandable_blockquote').map(block => block.text)).join(''), description);
  assert.equal(payloads.flatMap(payload => payload.rich_message.blocks).filter(block => block.type === 'slideshow').length, 1);
});

test('native rich cards show only the first ten photos and preserve all description text', () => {
  const photos = Array.from({ length: 123 }, (_, i) => `https://cdn.example.com/${i}.jpg`);
  const description = '文'.repeat(40_000);
  const payloads = buildRichMessages(123, { ...listing, photos, description });
  const blocks = payloads.flatMap(payload => payload.rich_message.blocks);
  assert.deepEqual(blocks.filter(block => block.type === 'slideshow').flatMap(block => block.blocks.map(photo => photo.photo.media)), photos.slice(0,10));
  assert.equal(blocks.filter(block=>block.type==='slideshow').length,1);
  const notice=blocks.find(block=>Array.isArray(block.text)&&block.text[0]==='Показаны первые 10 из 123 фото. ');
  assert.equal(notice.text[1].url,listing.url);
  assert.equal(blocks.filter(block => block.type === 'expandable_blockquote').map(block => block.text).join(''), description);
  for (const payload of payloads) {
    const media = payload.rich_message.blocks.reduce((count, block) => count + (block.type === 'slideshow' ? block.blocks.length : Number(block.type === 'map')), 0);
    assert.ok(media <= 50);
    // JSON includes URLs and formatting overhead too, so this is stricter than the text cap.
    assert.ok(Buffer.byteLength(JSON.stringify(payload.rich_message), 'utf8') < 32768);
  }
});

test('safe URLs reject script schemes, credentials and private network destinations', () => {
  for (const url of ['javascript:alert(1)', 'data:image/png;base64,AAA', 'file:///C:/secrets', 'https://user:pass@example.com',
    'http://localhost/image.jpg', 'http://127.1/a', 'http://10.0.0.1/a', 'http://192.168.1.3/a', 'http://172.16.0.1/a',
    'http://[::1]/a', 'http://0x7f000001/a', 'https://example.com/\nimage']) assert.equal(safeHttpUrl(url), null, url);
  assert.equal(safeHttpUrl('https://cdn.example.com/a.jpg?a=1&b=2'), 'https://cdn.example.com/a.jpg?a=1&b=2');
  assert.throws(() => buildRichMessages(123, { ...listing, url: 'javascript:alert(1)' }), /public HTTP/);
});

test('photo URLs are validated and duplicates removed before building slideshow', () => {
  const [payload] = buildRichMessages(123, { ...listing, photos: [listing.photos[0], listing.photos[0], 'javascript:bad', { url: listing.photos[1] }] });
  assert.equal(payload.rich_message.blocks.find(block => block.type === 'slideshow').blocks.length, 2);
});

test('sendListing uses native rich method by default and checkpoints pending and complete states', async () => {
  const mock = mockFetch();
  const client = new TelegramClient({ token: '123:TEST', ...mock });
  const checkpoints = [];
  const result = await client.sendListing(123, listing, { onProgress: async state => { checkpoints.push(state); } });
  assert.equal(mock.calls[0].method, 'sendRichMessage');
  assert.equal(checkpoints.length, 2);
  assert.equal(checkpoints[0].pending, 'rich-0');
  assert.equal(checkpoints[0].nextStep, 0);
  assert.equal(checkpoints[1].pending, null);
  assert.equal(checkpoints[1].nextStep, 1);
  assert.deepEqual(result.messageIds, [1]);
  assert.equal(result.mode, 'rich');
});

test('native photo rejection degrades the unsent card to original photo links', async () => {
  const mock = mockFetch([{ ok: false, error_code: 400, description: 'Bad Request: failed to get HTTP URL content' }]);
  const client = new TelegramClient({ token: '123:TEST', ...mock });
  const result = await client.sendListing(123, listing);
  assert.equal(mock.calls.length, 2);
  assert.ok(mock.calls.every(call => call.method === 'sendRichMessage'));
  const blocks = mock.calls[1].body.rich_message.blocks;
  assert.ok(!blocks.some(block => block.type === 'slideshow'));
  assert.ok(JSON.stringify(blocks).includes(listing.photos[0]));
  assert.equal(blocks.find(block => block.type === 'expandable_blockquote').text, listing.description);
  assert.equal(result.photoFallback, true);
});

test('auto mode falls back only when rich method is explicitly unavailable', async () => {
  const mock = mockFetch([{ ok: false, error_code: 404, description: 'Not Found' }]);
  const client = new TelegramClient({ token: '123:TEST', mode: 'auto', ...mock });
  const result = await client.sendListing(123, listing);
  assert.equal(mock.calls[0].method, 'sendRichMessage');
  assert.equal(mock.calls[1].method, 'sendMediaGroup');
  assert.equal(result.mode, 'classic');
});

test('rich mode surfaces unsupported rich API instead of silently choosing classic output', async () => {
  const mock = mockFetch([{ ok: false, error_code: 404, description: 'Not Found' }]);
  const client = new TelegramClient({ token: '123:TEST', ...mock });
  await assert.rejects(client.sendListing(123, listing), error => error.errorCode === 404 && !error.deliveryUnknown);
  assert.equal(mock.calls.length, 1);
});

test('auto mode does not fallback or resend after unknown network delivery', async () => {
  const mock = mockFetch([new Error('secret URL https://api.telegram.org/bot123:TEST/sendRichMessage')]);
  const client = new TelegramClient({ token: '123:TEST', mode: 'auto', ...mock });
  const checkpoints = [];
  await assert.rejects(client.sendListing(123, listing, { onProgress: state => checkpoints.push(state) }), error => {
    assert.equal(error.deliveryUnknown, true);
    assert.equal(error.progress.pending, 'rich-0');
    assert.ok(!String(error).includes('123:TEST'));
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(mock.calls.length, 1);
  assert.equal(checkpoints.at(-1).pending, 'rich-0');
});

test('a pending delivery from a previous run is held without another API request', async () => {
  const mock = mockFetch();
  const client = new TelegramClient({ token: '123:TEST', ...mock });
  await assert.rejects(client.sendListing(123, listing, { progress: {
    version: 1, mode: 'rich', nextStep: 0, messageIds: [], pending: 'rich-0', mediaFallbackSteps: [],
  } }), error => error.deliveryUnknown);
  assert.equal(mock.calls.length, 0);
});

test('429 preserves retry_after and clears pending so the caller can safely retry', async () => {
  const mock = mockFetch([{ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 17 } }]);
  const client = new TelegramClient({ token: '123:TEST', mode: 'auto', ...mock });
  const checkpoints = [];
  await assert.rejects(client.sendListing(123, listing, { onProgress: state => checkpoints.push(state) }), error => {
    assert.equal(error.retryAfter, 17);
    assert.equal(error.transient, true);
    assert.equal(error.deliveryUnknown, false);
    assert.equal(error.progress.pending, null);
    return true;
  });
  assert.equal(mock.calls.length, 1);
  assert.equal(checkpoints.at(-1).pending, null);
});

test('permission and authentication errors never cause fallback or a duplicate send', async () => {
  for (const error_code of [400, 401, 403]) {
    const mock = mockFetch([{ ok: false, error_code, description: 'Forbidden: bot was blocked by the user' }]);
    const client = new TelegramClient({ token: '123:TEST', mode: 'auto', ...mock });
    await assert.rejects(client.sendListing(123, listing), error => !error.transient && !error.deliveryUnknown);
    assert.equal(mock.calls.length, 1);
  }
});

test('5xx and non-JSON responses are held as unknown delivery', async () => {
  for (const fetchImpl of [
    mockFetch([{ ok: false, error_code: 502, description: 'Bad Gateway' }]).fetchImpl,
    async () => ({ ok: false, status: 502, json: async () => { throw new Error('not JSON'); } }),
  ]) {
    const client = new TelegramClient({ token: '123:TEST', fetchImpl });
    await assert.rejects(client.sendListing(123, listing), error => error.deliveryUnknown && error.transient);
  }
});

test('a timeout does not resend and never leaks credentials', async () => {
  let calls = 0;
  const client = new TelegramClient({ token: '123:SECRET', timeoutMs: 5, fetchImpl: async (_, { signal }) => {
    calls++;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('123:SECRET')), { once: true }));
  } });
  await assert.rejects(client.sendListing(123, listing), error => error.deliveryUnknown && /timed out/.test(error.message) && !error.message.includes('SECRET'));
  assert.equal(calls, 1);
});

test('a checkpoint failure after successful send is reported as unknown and does not resend', async () => {
  const mock = mockFetch();
  const client = new TelegramClient({ token: '123:TEST', ...mock });
  await assert.rejects(client.sendListing(123, listing, { onProgress: async state => {
    if (state.nextStep === 1) throw new Error('disk full');
  } }), error => error.deliveryUnknown && /checkpoint/.test(error.message));
  assert.equal(mock.calls.length, 1);
});

test('classic output sends one ten-photo album and preserves the full description without generated hashtags', async () => {
  const photos = Array.from({ length: 23 }, (_, i) => `https://cdn.example.com/${i}.jpg`);
  const description = '<>&"😺\n'.repeat(2_000);
  const mock = mockFetch();
  const client = new TelegramClient({ token: '123:TEST', mode: 'classic', ...mock });
  await client.sendListing(123, { ...listing, photos, description });
  const groups = mock.calls.filter(call => call.method === 'sendMediaGroup');
  assert.deepEqual(groups.map(call => call.body.media.length), [10]);
  assert.deepEqual(groups.flatMap(call => call.body.media.map(item => item.media)), photos.slice(0,10));
  assert.ok(mock.calls.some(call=>call.body.text?.includes('В подборке первые 10 из 23 фото')));
  const quotes = mock.calls.filter(call => call.body.text?.startsWith('<blockquote expandable>'));
  const decoded = quotes.map(call => call.body.text.slice('<blockquote expandable>'.length, call.body.text.indexOf('</blockquote>'))
    .replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&'));
  assert.equal(decoded.join(''), description);
  assert.ok(decoded.every(text => text.length <= 4096));
  assert.ok(quotes.every(call => !call.body.text.includes('<>&')));
  assert.ok(quotes.every(call => !call.body.text.includes('#DOMRIA')));
  assert.ok(quotes.every(call=>call.body.text.replace(/<[^>]+>/g,'').replaceAll('&quot;','"').replaceAll('&gt;','>').replaceAll('&lt;','<').replaceAll('&amp;','&').length<=4096));
});

test('rich cards do not generate hashtags for location or amenities',()=>{
  const payload=buildRichMessages(123,{...listing,amenities:['Можно с животными','Генератор','Без комиссии']})[0];
  assert.ok(!JSON.stringify(payload).includes('"type":"hashtag"'));
  assert.ok(!payload.rich_message.blocks.some(block=>block.type==='footer'));
  assert.ok(!JSON.stringify(payload).includes('#DOMRIA'));
  assert.ok(JSON.stringify(payload).includes('Можно с животными'));
  assert.equal(payload.rich_message.skip_entity_detection,true);
});

test('structured facts stay compact while full groups stay closed and duplicate amenity aliases are omitted', () => {
  const features = [
    { label: 'Кількість кімнат', value: '2', group: 'Характеристики' },
    { label: 'Загальна площа', value: '64', group: 'Характеристики' },
    { label: 'Поверх', value: '5', group: 'Характеристики' },
    { label: 'Поверховість', value: '16', group: 'Характеристики' },
    { label: 'Домашні улюбленці', value: 'Без тварин', group: 'Условия' },
    { label: 'Перевірка', value: 'Перевірено інспектором', group: 'Перевірка' },
    { label: 'Меблі', value: '<диван> & шафа', group: 'Удобства' },
    { label: 'Комфорт', value: 'Генератор', group: 'Удобства' },
    { label: 'Комісія', value: 'Без комісії', group: 'Условия' },
  ];
  const [payload] = buildRichMessages(123, { ...listing, features, amenities: ['Генератор', 'Без комиссии'] });
  const blocks = payload.rich_message.blocks;
  assert.ok(blocks.some(block => block.text === '2 комн. · 64 м² · 5/16 этаж'));
  const details = blocks.filter(block => block.type === 'details' && block.summary.startsWith('Характеристики'));
  assert.equal(details.length, 1);
  assert.equal(details[0].is_open, undefined);
  const full = details.flatMap(block => block.blocks.map(child => child.text)).join('');
  for (const feature of features) { assert.ok(full.includes(feature.label)); assert.ok(full.includes(feature.value)); assert.ok(full.includes(feature.group)); }
  assert.ok(full.includes('Генератор'));
  assert.ok(full.includes('Без комісії'));
  assert.ok(!full.includes('Без комиссии'));
  assert.ok(!full.includes('Особенности'));
  assert.ok(!full.includes('Можно с животными'));
  assert.ok(!blocks.some(block => block.type === 'paragraph' && typeof block.text === 'string' && block.text.includes('Домашні улюбленці')));
});

test('large structured sections and descriptions preserve their entire content within rich budgets', () => {
  const value = 'Деталь <>& 😺 '.repeat(4000);
  const description = 'Описание '.repeat(7000);
  const payloads = buildRichMessages(123, { ...listing, features: [{ label: 'Полный параметр', value, group: 'Все данные' }], description });
  const full = payloads.flatMap(payload => payload.rich_message.blocks)
    .filter(block => block.type === 'details' && block.summary.startsWith('Характеристики'))
    .flatMap(block => block.blocks.map(child => child.text)).join('');
  assert.equal(full, `Все данные\nПолный параметр: ${value.trim()}`);
  assert.equal(payloads.flatMap(payload => payload.rich_message.blocks).filter(block => block.type === 'expandable_blockquote').map(block => block.text).join(''), description);
  assert.ok(payloads.every(payload => Buffer.byteLength(JSON.stringify(payload.rich_message), 'utf8') < 32768));
});

test('location removes duplicate city and street details and repeated complex prefix', () => {
  const [payload] = buildRichMessages(123, { ...listing, city: 'Одеса', street: 'вул. Академіка Воробйова, 1',
    address: 'Одесса, Одесса, вул. Академіка Воробйова, 1, ЖК ЖК Тест', residentialComplex: 'ЖК Тест' });
  const location = payload.rich_message.blocks.find(block => typeof block.text === 'string' && block.text.startsWith('📍')).text;
  assert.equal(location, '📍 Одесса, вул. Академіка Воробйова, 1, ЖК Тест');
  assert.ok(!location.includes('ЖК ЖК'));
});

test('classic structured sections are escaped, collapsed and complete without generated tags', async () => {
  const value = '<value>& 😺 '.repeat(1200);
  const mock = mockFetch();
  const client = new TelegramClient({ token: '123:TEST', mode: 'classic', ...mock });
  await client.sendListing(123, { ...listing, photos: [], features: [{ group: 'Параметры', label: 'Значение', value }], amenities: ['Без комиссии'] });
  const parts = mock.calls.filter(call => call.body.text?.startsWith('<b>Характеристики'));
  const decoded = parts.map(call => call.body.text.match(/<blockquote expandable>([\s\S]*)<\/blockquote>/u)[1]
    .replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&')).join('');
  assert.equal(decoded, `Параметры\nЗначение: ${value.trim()}`);
  assert.ok(parts.every(call => !call.body.text.includes('<value>')));
  assert.ok(mock.calls.every(call => !call.body.text?.includes('#DOMRIA')));
});

test('address leads with the city-containing full address before district and subdistrict', () => {
  const [payload] = buildRichMessages(123, { ...listing, city: 'Одеса', street: 'проспект Князя Ярослава Мудрого',
    address: 'Одеса, проспект Князя Ярослава Мудрого, 1', district: 'Київський', subdistrict: 'Таїрова' });
  const location = payload.rich_message.blocks.find(block => typeof block.text === 'string' && block.text.startsWith('📍')).text;
  assert.equal(location, '📍 Одеса, проспект Князя Ярослава Мудрого, 1, Київський, Таїрова, ЖК Тест');
});

test('generic feature labels and repeated values become readable bullets and dates retain source timezone', () => {
  const [payload] = buildRichMessages(123, { ...listing, features: [
    { label: 'Особливість', value: 'Підземний паркінг', group: 'Зручності' },
    { label: 'У квартирі є', value: 'Пральна машина', group: 'Зручності' },
    { label: 'Генератор', value: 'Генератор', group: 'Зручності' },
    { label: 'Знайдено', value: '2026-09-30T13:05:16', group: 'Дати' },
    { label: 'Оновлено', value: '2026-09-30T13:05:16+03:00', group: 'Дати' },
    { label: 'Перевірено', value: '2026-09-30T10:05:16.123Z', group: 'Дати' },
  ], amenities: ['Паркинг', 'Стиральная машина', 'Генератор'] });
  const full = payload.rich_message.blocks.filter(block => block.type === 'details' && block.summary.startsWith('Характеристики'))
    .flatMap(block => block.blocks.map(child => child.text)).join('');
  assert.ok(full.includes('• Підземний паркінг\n• Пральна машина\n• Генератор'));
  assert.ok(!full.includes('Особливість:'));
  assert.ok(!full.includes('У квартирі є:'));
  assert.ok(!full.includes('Генератор: Генератор'));
  assert.ok(full.includes('Знайдено: 30.09.2026 13:05:16\n'));
  assert.ok(full.includes('Оновлено: 30.09.2026 13:05:16 +03:00'));
  assert.ok(full.includes('Перевірено: 30.09.2026 10:05:16.123 UTC'));
  assert.ok(!full.includes('Стиральная машина'));
});

test('amenity facts remain available when no structured features exist', () => {
  const [payload] = buildRichMessages(123, { ...listing, rooms: 2, amenities: ['Генератор', 'Можно с некоторыми животными'] });
  const full = payload.rich_message.blocks.filter(block => block.type === 'details' && block.summary.startsWith('Характеристики'))
    .flatMap(block => block.blocks.map(child => child.text)).join('');
  assert.ok(full.includes('Особенности\n• Генератор\n• Можно с некоторыми животными'));
});

test('small galleries have no overflow notice and failed large galleries offer only ten photo links',()=>{
  assert.ok(!JSON.stringify(buildRichMessages(123,listing)[0]).includes('Показаны первые'));
  const photos=Array.from({length:24},(_,i)=>`https://cdn.example.com/${i}.jpg`);
  const fallback=buildRichMessages(123,{...listing,photos},{photoLinksOnly:true})[0];
  assert.ok(!fallback.rich_message.blocks.some(b=>b.type==='slideshow'));
  const links=fallback.rich_message.blocks.flatMap(b=>Array.isArray(b.text)?b.text:[]).filter(v=>typeof v==='object'&&v.text?.startsWith('Фото '));
  assert.equal(links.length,10);
  assert.match(JSON.stringify(fallback),/Доступны ссылки на первые 10 из 24 фото/);
  assert.equal(fallback.rich_message.blocks.at(-1).type,'paragraph');
});

test('legacy classic checkpoints skip extra photo albums without skipping unsent text',async()=>{
  const photos=Array.from({length:23},(_,i)=>`https://cdn.example.com/${i}.jpg`);
  const mock=mockFetch();
  const client=new TelegramClient({token:'123:TEST',mode:'classic',...mock});
  await client.sendListing(123,{...listing,photos},{progress:{version:1,mode:'classic',nextStep:2,messageIds:[1,2],pending:null,mediaFallbackSteps:[]}});
  assert.ok(mock.calls.every(c=>c.method==='sendMessage'));
  assert.ok(mock.calls[0].body.text.includes('Открыть объявление'));
  assert.ok(mock.calls[1].body.text.startsWith('<blockquote expandable>'));
});

test('classic delivery resumes after the last confirmed step without resending photos', async () => {
  const mock = mockFetch([
    { ok: true, result: [{ message_id: 10 }, { message_id: 11 }] },
    { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1 } },
  ]);
  const client = new TelegramClient({ token: '123:TEST', mode: 'classic', ...mock });
  let progress;
  await assert.rejects(client.sendListing(123, listing, { onProgress: state => { progress = state; } }), TelegramError);
  assert.equal(progress.nextStep, 1);
  await client.sendListing(123, listing, { progress });
  assert.equal(mock.calls.filter(call => call.method === 'sendMediaGroup').length, 1);
  assert.equal(mock.calls[2].method, 'sendMessage');
});

test('classic failed album becomes links while the rest of the listing is still delivered', async () => {
  const mock = mockFetch([{ ok: false, error_code: 400, description: 'Bad Request: wrong type of the web page content' }]);
  const client = new TelegramClient({ token: '123:TEST', mode: 'classic', ...mock });
  const result = await client.sendListing(123, listing);
  assert.equal(mock.calls[1].method, 'sendMessage');
  assert.ok(mock.calls[1].body.text.includes('Фото 1'));
  assert.equal(result.photoFallback, true);
});

test('read helpers and generic calls expose Bot API without token-bearing errors', async () => {
  const mock = mockFetch([{ ok: true, result: { id: 1 } }, { ok: true, result: [] }, { ok: true, result: true }]);
  const client = new TelegramClient({ token: '123:TEST', ...mock });
  assert.deepEqual(await client.getMe(), { id: 1 });
  assert.deepEqual(await client.getUpdates({ offset: 42, timeout: 25 }), []);
  assert.equal(mock.calls[1].body.offset, 42);
  assert.equal(mock.calls[1].body.timeout, 25);
  assert.equal(await client.call('answerCallbackQuery', { callback_query_id: 'query' }), true);
  const failed = new TelegramClient({ token: '123:TEST', ...mockFetch([{ ok: false, error_code: 400, description: 'Rejected 123:TEST and bot999:ABC' }]) });
  await assert.rejects(failed.getMe(), error => !error.message.includes('123:TEST') && !error.message.includes('999:ABC'));
});

test('splitting preserves surrogate pairs and HTML escaping handles scraped content', () => {
  assert.deepEqual(splitText('abc😺def', 4), ['abc', '😺de', 'f']);
  assert.equal(escapeHtml('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
});
