import test from 'node:test';
import assert from 'node:assert/strict';
import { Control } from '../src/control.js';
import { Store } from '../src/store.js';
import { Monitor } from '../src/monitor.js';
import { validateFilters } from '../src/config.js';

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const config = {
    telegram: { chatIds: ['123', '456', '-100777'], adminChatIds: ['123'] },
    filters: validateFilters({}, { defaults: true }), pollIntervalSeconds: 120,
    sources: [
      { id: 'domria', kind: 'domria', enabled: true, searchUrls: ['https://dom.ria.com/rent'] },
      { id: 'lun', kind: 'lun', enabled: true, searchUrls: ['https://lun.ua/rent'] },
      { id: 'olx', kind: 'olx', enabled: true, searchUrls: ['https://www.olx.ua/rent'] },
    ],
  };
  const calls = [];
  const monitor = {
    health: new Map(),
    settings() { return Monitor.prototype.settings.call({ config, store }); },
    async deliver() { calls.push({ method: 'deliver' }); },
    async tick(options) { calls.push({ method: 'tick', options }); },
  };
  const telegram = { async call(method, data) { calls.push({ method, data }); return {}; } };
  const control = new Control({ config, store, telegram, monitor });
  return { control, config, store, monitor, calls };
}
const message = (text, actor = 123, chat = actor) => ({ message: { text, from: { id: actor, first_name: `User ${actor}` }, chat: { id: chat, type: chat < 0 ? 'supergroup' : 'private' } } });
const callback = (data, actor = 123, chat = actor) => ({ callback_query: { id: 'callback-1', data, from: { id: actor }, message: { chat: { id: chat } } } });
const lastText = f => f.calls.filter(call => call.method === 'sendMessage').at(-1)?.data.text;

test('unconfigured chats can obtain only their ID, not filters or administrative access', async t => {
  const f = fixture(t);
  await f.control.handle(message('/start', 999));
  assert.match(lastText(f), /999/);
  f.calls.length = 0;
  await f.control.handle(message('/filters', 999));
  await f.control.handle(message('/pause', 999));
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.get('paused', false), false);
});

test('recipient status does not grant administrative permission for messages or callbacks', async t => {
  const f = fixture(t);
  await f.control.handle(message('/interval 60', 456));
  assert.equal(f.monitor.settings().pollIntervalSeconds, 120);
  assert.match(lastText(f), /администратор/);
  await f.control.handle(callback('pause', 456));
  assert.equal(f.store.get('paused', false), false);
  assert.ok(f.calls.some(call => call.method === 'answerCallbackQuery'));
});

test('an allowed group does not grant authority to arbitrary group participants', async t => {
  const f = fixture(t);
  await f.control.handle(message('/pause', 999, -100777));
  assert.equal(f.store.get('paused', false), false);
  await f.control.handle(callback('pause', 999, -100777));
  assert.equal(f.store.get('paused', false), false);
  await f.control.handle(message('/pause', 123, -100777));
  assert.equal(f.store.get('paused', false), true);
  await f.control.handle(message('/resume', 123, -100888));
  assert.equal(f.store.get('paused', false), true);
});

test('prompt input is consumed only from an administrator and can clear a location filter', async t => {
  const f = fixture(t);
  await f.control.handle(callback('edit:jk', 123, -100777));
  assert.equal(f.store.get('input:-100777'), 'jk');
  await f.control.handle(message('Injected complex', 456, -100777));
  assert.ok(f.monitor.settings().filters.residentialComplexes.includes('Одесские традиции'));
  await f.control.handle(message('-', 123, -100777));
  assert.deepEqual(f.monitor.settings().filters.residentialComplexes, []);
  assert.equal(f.store.get('input:-100777'), null);
});

test('invalid intervals and currency ranges never replace valid runtime settings', async t => {
  const f = fixture(t);
  await f.control.handle(message('/interval 60'));
  await f.control.handle(message('/interval 5'));
  assert.equal(f.monitor.settings().pollIntervalSeconds, 60);
  assert.match(lastText(f), /Не сохранено/);
  await f.control.handle(message('/price 10000 20000 UAH'));
  await f.control.handle(message('/price 20000 10000 USD'));
  assert.equal(f.monitor.settings().filters.currency, 'UAH');
  assert.equal(f.monitor.settings().filters.minPrice, 10000);
  await f.control.handle(message('/price off'));
  assert.equal(f.monitor.settings().filters.currency, undefined);
});

test('unknown cities require matching explicit rental searches for every enabled provider', async t => {
  const f = fixture(t);
  await f.control.handle(message('/city Testtown'));
  assert.deepEqual(f.monitor.settings().filters.cities, ['Одесса']);
  assert.match(lastText(f), /Не сохранено/);
  await f.control.handle(message('/source domria Testtown | https://dom.ria.com/rental-test'));
  await f.control.handle(message('/source lun Testtown | https://lun.ua/rental-test'));
  await f.control.handle(message('/city Testtown'));
  assert.deepEqual(f.monitor.settings().filters.cities, ['Одесса']);
  await f.control.handle(message('/source olx Testtown | https://www.olx.ua/rental-test'));
  await f.control.handle(message('/city Testtown'));
  assert.deepEqual(f.monitor.settings().filters.cities, ['Testtown']);
});

test('source controls reject credentials and domains belonging to another provider', async t => {
  const f = fixture(t);
  for (const url of ['https://olx.ua.evil.example/rent', 'https://dom.ria.com/rent', 'https://name:secret@olx.ua/rent']) {
    await f.control.handle(message(`/source olx ${url}`));
    assert.match(lastText(f), /Не сохранено/);
    assert.deepEqual(f.monitor.settings().sources[2].searchUrls, ['https://www.olx.ua/rent']);
  }
});

test('rendered configuration escapes Telegram HTML from user-provided filter values', async t => {
  const f = fixture(t);
  await f.control.handle(message('/jk <b>unsafe</b> & complex'));
  assert.match(lastText(f), /&lt;b&gt;unsafe&lt;\/b&gt; &amp; complex/);
});

test('manual recent delivery respects pause and never repeats an already sent apartment', async t => {
  const f = fixture(t);
  const sent = [];
  f.control.monitor = new Monitor({ config: f.config, store: f.store,
    telegram: { async sendListing(chat, item) { sent.push([chat, item.id]); } },
    log: { info() {}, warn() {} },
  });
  const apartment = { source: 'olx', id: '1', title: 'ЖК Одесские традиции', city: 'Одеса', url: 'https://www.olx.ua/listing' };
  const [candidate] = f.store.register('scope', 'olx', [apartment], 'baseline');
  f.store.ingest(candidate, apartment, []);
  f.store.set('paused', true);
  await f.control.handle(message('/recent'));
  assert.equal(sent.length, 0);
  assert.equal(f.store.pending().length, 1);
  f.store.set('paused', false);
  await f.control.handle(message('/recent'));
  await f.control.handle(message('/recent'));
  assert.deepEqual(sent, [['123', '1']]);
});

test('ambiguous delivery retry needs explicit confirmation and administrator identity', async t => {
  const f = fixture(t);
  const apartment = { source: 'olx', id: '1', title: 'Квартира', url: 'https://www.olx.ua/listing' };
  const [candidate] = f.store.register('scope', 'olx', [apartment], 'notify');
  f.store.ingest(candidate, apartment, ['123']);
  f.store.updateDelivery(f.store.pending()[0], { status: 'unknown' });
  await f.control.handle(message('/retry_unknown confirm', 456));
  assert.equal(f.store.pending().length, 0);
  await f.control.handle(message('/retry_unknown'));
  assert.equal(f.store.pending().length, 0);
  await f.control.handle(message('/retry_unknown confirm'));
  assert.equal(f.store.pending().length, 1);
});

test('Start records a candidate without granting delivery access until an administrator selects them', async t => {
  const f = fixture(t);
  const request = message('/start', 999);
  request.message.from.first_name = 'Олена';
  request.message.from.last_name = 'Тест';
  request.message.from.username = 'olena_test';
  await f.control.handle(request);
  assert.deepEqual(f.store.get('users')['999'], { name: 'Олена Тест', username: 'olena_test' });
  assert.equal(f.control.isAllowed('999'), false);
  await f.control.handle(message('/users'));
  const menu = f.calls.filter(call => call.method === 'sendMessage').at(-1).data.reply_markup;
  const button = menu.inline_keyboard.flat().find(item => item.callback_data === 'user:add:999');
  assert.match(button.text, /Олена Тест/);
  assert.match(button.text, /@olena_test/);
  await f.control.handle(callback(button.callback_data));
  assert.equal(f.control.isAllowed('999'), true);
  assert.ok(f.store.get('recipients').includes('999'));
  await f.control.handle(callback('user:add:999'));
  assert.equal(f.monitor.settings().telegram.chatIds.filter(id => id === '999').length, 1);
});

test('recipient directory and selection buttons remain restricted to administrators', async t => {
  const f = fixture(t);
  await f.control.handle(message('/start', 999));
  for (const update of [message('/users', 456), callback('users', 456), callback('user:add:999', 456), message('/add 999', 456)]) {
    await f.control.handle(update);
    assert.equal(f.control.isAllowed('999'), false);
    assert.match(lastText(f), /администратор/);
    assert.equal(f.calls.filter(call => call.method === 'sendMessage').at(-1).data.reply_markup, undefined);
  }
});

test('only registered candidates can be selected and administrators cannot be removed', async t => {
  const f = fixture(t);
  await f.control.handle(callback('user:add:888'));
  assert.equal(f.control.isAllowed('888'), false);
  assert.match(lastText(f), /Start/);
  await f.control.handle(message('/add 888'));
  assert.equal(f.control.isAllowed('888'), false);
  await f.control.handle(message('/start'));
  await f.control.handle(callback('user:remove:123'));
  assert.equal(f.control.isAllowed('123'), true);
  assert.match(lastText(f), /Администратор/);
  await f.control.handle(message('/start', 999));
  await f.control.handle(callback('user:add:999'));
  await f.control.handle(callback('user:remove:999'));
  assert.equal(f.control.isAllowed('999'), false);
  assert.equal(f.control.isAllowed('123'), true);
});

test('group Start and mismatched private sender IDs cannot create selectable private candidates', async t => {
  const f = fixture(t);
  await f.control.handle(message('/start', 999, -100777));
  await f.control.handle(message('/start', 888, 999));
  assert.deepEqual(f.store.get('users', {}), {});
  await f.control.handle(callback('user:add:-100777'));
  assert.equal(f.store.get('recipients', null), null);
});

test('removing an initial configured recipient persists across controller and monitor recreation', async t => {
  const f = fixture(t);
  await f.control.handle(message('/start', 456));
  assert.ok(f.config.telegram.chatIds.includes('456'));
  await f.control.handle(message('/remove 456'));
  assert.equal(f.control.isAllowed('456'), false);
  assert.equal(f.store.get('recipients').includes('456'), false);
  const restartedMonitor = new Monitor({ config: f.config, store: f.store, telegram: {} });
  const restartedControl = new Control({ config: f.config, store: f.store, monitor: restartedMonitor, telegram: {} });
  assert.equal(restartedControl.isAllowed('456'), false);
  assert.equal(restartedControl.isAllowed('123'), true);
  // Saved recipient choices replace the initial list; administrator access is always retained.
  f.store.set('recipients', []);
  assert.deepEqual(restartedMonitor.settings().telegram.chatIds, ['123']);
});
