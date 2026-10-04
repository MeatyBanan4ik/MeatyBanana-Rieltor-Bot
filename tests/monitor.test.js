import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor, sourceScope } from '../src/monitor.js';
import { Store } from '../src/store.js';

const noLog = { info() {}, warn() {} };
const apartment = (id = '1', extra = {}) => ({ source: 'olx', id, url: `https://www.olx.ua/d/obyavlenie/${id}.html`, title: 'Квартира', city: 'Одеса', ...extra });
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(t, overrides = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const config = {
    firstRun: 'notify', pollIntervalSeconds: 60, requestTimeoutMs: 1000, maxDeliveriesPerCycle: 30,
    filters: { cities: ['Одеса'] }, telegram: { chatIds: ['123', '456'] },
    sources: [{ id: 'olx', kind: 'olx', enabled: true, searchUrls: ['https://www.olx.ua/rent'], maxListings: 60, requestDelayMs: 500 }],
  };
  const sent = [];
  const telegram = { async sendListing(chat, item) { sent.push([chat, item.id]); } };
  const provider = { async discover() { return [apartment()]; }, async hydrate(ref) { return apartment(ref.id); } };
  const monitor = new Monitor({ config, store, telegram, providerFactory: () => provider, fetcherFactory: () => () => {}, log: noLog, ...overrides });
  return { store, config, sent, telegram, provider, monitor };
}
function enqueue(store, item, chats = ['123', '456']) {
  const [candidate] = store.register('seed', item.source, [item], 'notify').filter(row => row.id === item.id);
  store.ingest(candidate, item, chats);
}

test('successful recipients are not resent when another recipient temporarily fails', async t => {
  const f = fixture(t);
  let failed = false;
  f.telegram.sendListing = async (chat, item) => {
    f.sent.push([chat, item.id]);
    if (chat === '456' && !failed) { failed = true; throw new Error('temporary network error'); }
  };
  await f.monitor.tick();
  assert.deepEqual(f.sent, [['123', '1'], ['456', '1']]);
  const retry = f.store.db.prepare("SELECT * FROM deliveries WHERE chat_id='456'").get();
  assert.equal(retry.status, 'pending');
  assert.equal(retry.attempts, 1);
  f.store.updateDelivery(retry, { next_attempt: 0 });
  await f.monitor.tick();
  assert.deepEqual(f.sent, [['123', '1'], ['456', '1'], ['456', '1']]);
  assert.equal(f.store.pending().length, 0);
});

test('baseline hydration failures retry without presenting old apartments as new', async t => {
  const f = fixture(t);
  f.config.firstRun = 'baseline';
  let cycle = 0;
  f.provider.discover = async () => ++cycle === 1 ? [apartment('old')] : [apartment('old'), apartment('new')];
  f.provider.hydrate = async ref => {
    if (cycle === 1) throw new Error('temporary detail error');
    return apartment(ref.id);
  };
  await f.monitor.tick();
  assert.equal(f.sent.length, 0);
  await f.monitor.tick();
  assert.deepEqual(f.sent, [['123', 'new'], ['456', 'new']]);
});

test('deleted historical candidates cannot starve new discoveries behind a listing limit', async t => {
  const f = fixture(t);
  f.config.sources[0].maxListings = 1;
  let cycle = 0;
  f.provider.discover = async () => [apartment(++cycle === 1 ? 'deleted' : 'new')];
  f.provider.hydrate = async ref => {
    if (ref.id === 'deleted') throw Object.assign(new Error('Listing removed'), { status: 404 });
    return apartment(ref.id);
  };
  await f.monitor.tick();
  await f.monitor.tick();
  assert.deepEqual(f.sent, [['123', 'new'], ['456', 'new']]);
});

test('queued listings are checked against current filters before sending', async t => {
  const f = fixture(t);
  enqueue(f.store, apartment('old'));
  f.store.set('runtime', { filters: { cities: ['Київ'] } });
  await f.monitor.tick({ scan: false });
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.counts().find(row => row.status === 'skipped').count, 2);
});

test('filters changed during an awaited send are applied to the next queued row', async t => {
  const f = fixture(t);
  enqueue(f.store, apartment('1'), ['123']);
  enqueue(f.store, apartment('2'), ['123']);
  f.telegram.sendListing = async (chat, item) => {
    f.sent.push([chat, item.id]);
    f.store.set('runtime', { filters: { cities: ['Київ'] } });
  };
  await f.monitor.deliver();
  assert.deepEqual(f.sent, [['123', '1']]);
});

test('overlapping delivery triggers cannot send the same queued row twice', async t => {
  const f = fixture(t);
  enqueue(f.store, apartment('1'), ['123']);
  const entered = deferred();
  const finish = deferred();
  f.telegram.sendListing = async (chat, item) => {
    f.sent.push([chat, item.id]); entered.resolve(); await finish.promise;
  };
  const first = f.monitor.deliver();
  await entered.promise;
  const second = f.monitor.deliver();
  finish.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(f.sent, [['123', '1']]);
});

test('pause prevents direct delivery triggers as well as scheduled scans', async t => {
  const f = fixture(t);
  enqueue(f.store, apartment('1'), ['123']);
  f.store.set('paused', true);
  await f.monitor.deliver();
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.pending().length, 1);
});

test('obsolete source searches cannot enqueue notifications after a source switch', async t => {
  const f = fixture(t);
  const entered = deferred();
  const finish = deferred();
  f.provider.hydrate = async ref => { entered.resolve(); await finish.promise; return apartment(ref.id); };
  const tick = f.monitor.tick();
  await entered.promise;
  const changed = { ...f.config.sources[0], searchUrls: ['https://www.olx.ua/a-different-rental-search'] };
  f.store.set('runtime', { sources: [changed] });
  finish.resolve();
  await tick;
  assert.equal(f.sent.length, 0);
  assert.notEqual(sourceScope(f.config.sources[0]), sourceScope(changed));
});

test('source rate limits schedule backoff and do not interrupt other sources', async t => {
  const f = fixture(t);
  let otherChecks = 0;
  f.config.sources.push({ ...f.config.sources[0], id: 'other' });
  f.monitor.providerFactory = source => source.id === 'olx' ? f.provider : {
    async discover() { otherChecks++; return []; }, async hydrate(ref) { return apartment(ref.id); },
  };
  const before = Date.now();
  const error = Object.assign(new Error('rate limited'), { status: 429, retryAfter: 600 });
  f.provider.discover = async () => { throw error; };
  await f.monitor.tick();
  const health = f.monitor.health.get('olx');
  assert.equal(health.consecutiveFailures, 1);
  assert.ok(health.nextAttempt >= before + 600000);
  assert.equal(otherChecks, 1);
  let attempts = 0;
  f.provider.discover = async () => { attempts++; return []; };
  await f.monitor.tick();
  assert.equal(attempts, 0);
  assert.equal(otherChecks, 2);
});

test('Telegram flood cooldown applies to other queued rows and subsequent delivery triggers', async t => {
  const f = fixture(t);
  enqueue(f.store, apartment('1'), ['123']);
  enqueue(f.store, apartment('2'), ['123']);
  f.telegram.sendListing = async (chat, item) => {
    f.sent.push([chat, item.id]);
    throw Object.assign(new Error('Too many requests'), { code: 429, retryAfter: 60 });
  };
  await f.monitor.deliver();
  await f.monitor.deliver();
  assert.deepEqual(f.sent, [['123', '1']]);
});

test('queued items from an obsolete search scope or removed recipient are skipped', async t => {
  const f = fixture(t);
  enqueue(f.store, apartment('old-scope', { searchScope: 'obsolete' }), ['123']);
  enqueue(f.store, apartment('removed-recipient'), ['999']);
  await f.monitor.deliver();
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.counts().find(row => row.status === 'skipped').count, 2);
});

test('ambiguous Telegram results are held for manual retry while permanent denials fail', async t => {
  const f = fixture(t);
  enqueue(f.store, apartment('1'));
  f.telegram.sendListing = async chat => {
    throw chat === '123' ? Object.assign(new Error('result unknown'), { deliveryUnknown: true }) : Object.assign(new Error('blocked'), { code: 403 });
  };
  await f.monitor.deliver();
  assert.deepEqual(f.store.counts().map(row => [row.status, row.count]).sort(), [['failed', 1], ['unknown', 1]]);
});

test('each source scans through its own proxy route and sources can opt out', async t => {
  const calls = [];
  const proxyPool = { route: id => ({ id }) };
  const f = fixture(t, { proxyPool, fetcherFactory: options => { calls.push(options); return () => {}; } });
  f.config.proxy = { connectTimeoutMs: 4321 };
  f.config.sources.push({ id: 'lun', kind: 'lun', enabled: true, proxy: false, searchUrls: ['https://lun.ua/rent'], maxListings: 60, requestDelayMs: 500 });
  await f.monitor.tick();
  assert.deepEqual(calls.map(call => call.proxy), [{ id: 'olx' }, null]);
  assert.ok(calls.every(call => call.connectTimeoutMs === 4321));
});
