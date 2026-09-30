import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';

const listing = (id = '1') => ({ source: 'olx', id, url: `https://www.olx.ua/d/obyavlenie/${id}.html`, title: 'Квартира', city: 'Одеса' });
function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}
function ingest(store, id = '1', chats = ['123', '456'], scope = 'first') {
  const item = listing(id);
  const [candidate] = store.register(scope, 'olx', [{ id, url: item.url }], 'notify').filter(row => row.id === id);
  store.ingest(candidate, item, chats);
  return item;
}

test('store deduplicates each recipient independently and remembers already sent listings', t => {
  const store = fixture(t);
  const item = ingest(store);
  assert.deepEqual(store.pending().map(row => row.chat_id), ['123', '456']);
  store.updateDelivery(store.pending()[0], { status: 'sent' });
  store.enqueue('123', item);
  store.enqueue('456', item);
  store.enqueue('789', item);
  assert.deepEqual(store.pending().map(row => row.chat_id), ['456', '789']);
  assert.deepEqual(store.counts().map(row => [row.status, row.count]).sort(), [['pending', 2], ['sent', 1]]);
});

test('baseline failures keep their original notification eligibility on the next scan', t => {
  const store = fixture(t);
  const old = listing('old');
  const fresh = listing('fresh');
  const first = store.register('scope', 'olx', [old], 'baseline');
  assert.equal(first[0].notify, 0);
  const retry = store.register('scope', 'olx', [old, fresh], 'baseline');
  assert.equal(retry.find(row => row.id === 'old').notify, 0);
  assert.equal(retry.find(row => row.id === 'fresh').notify, 1);
  for (const candidate of retry) store.ingest(candidate, listing(candidate.id), ['123']);
  assert.deepEqual(store.pending().map(row => row.id), ['fresh']);
  assert.equal(store.recent().length, 2);
});

test('new search scopes get independent baselines without duplicating old sent inventory', t => {
  const store = fixture(t);
  ingest(store, '1', ['123'], 'old-scope');
  store.updateDelivery(store.pending()[0], { status: 'sent' });
  const [candidate] = store.register('new-scope', 'olx', [listing('1')], 'baseline');
  assert.equal(candidate.notify, 0);
  store.ingest(candidate, listing('1'), ['123']);
  assert.equal(store.pending().length, 0);
  assert.equal(store.recent().length, 1);
});

test('failed ingest rolls back candidate, listing, and all recipient inserts together', t => {
  const store = fixture(t);
  const [candidate] = store.register('scope', 'olx', [listing()], 'notify');
  const originalEnqueue = store.enqueue.bind(store);
  store.enqueue = (chat, item) => {
    if (chat === '456') throw new Error('simulated write failure');
    originalEnqueue(chat, item);
  };
  assert.throws(() => store.ingest(candidate, listing(), ['123', '456']), /simulated/);
  assert.equal(store.recent().length, 0);
  assert.equal(store.pending().length, 0);
  assert.equal(store.register('scope', 'olx', [], 'notify').length, 1);
});

test('delivery retry scheduling and partial progress survive updates', t => {
  const store = fixture(t);
  ingest(store, '1', ['123']);
  const [row] = store.pending();
  store.updateDelivery(row, { progress: { mediaDone: true }, attempts: 1, next_attempt: Date.now() + 60000 });
  assert.equal(store.pending().length, 0);
  store.updateDelivery(row, { next_attempt: 0 });
  assert.deepEqual(store.pending()[0].progress, { mediaDone: true });
  assert.equal(store.pending()[0].attempts, 1);
});

test('restart recovery holds interrupted Telegram requests until explicit retry', t => {
  const store = fixture(t);
  ingest(store, '1', ['123', '456']);
  const [uncertain, safe] = store.pending();
  store.updateDelivery(uncertain, { progress: { pending: 'sendMediaGroup' } });
  store.updateDelivery(safe, { progress: { mediaDone: true } });
  store.recoverInterrupted();
  assert.deepEqual(store.pending().map(row => row.chat_id), ['456']);
  assert.equal(store.counts().find(row => row.status === 'unknown').count, 1);
  assert.equal(store.retryUnknown(), 1);
  assert.equal(store.pending().find(row => row.chat_id === '123').progress, undefined);
});

test('explicit enqueue revives listings skipped by older filters but never sent ones', t => {
  const store = fixture(t);
  const item = ingest(store, '1', ['123', '456']);
  const [skipped, sent] = store.pending();
  store.updateDelivery(skipped, { status: 'skipped' });
  store.updateDelivery(sent, { status: 'sent' });
  store.enqueue('123', item);
  store.enqueue('456', item);
  assert.deepEqual(store.pending().map(row => row.chat_id), ['123']);
});
