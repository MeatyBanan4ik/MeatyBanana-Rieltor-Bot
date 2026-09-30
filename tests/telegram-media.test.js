import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { downloadPhoto, normalizePhoto, preparePhotoUpload } from '../src/media.js';
import { TelegramClient } from '../src/telegram.js';

const photoUrl = 'https://market-images.lunstatic.net/lun-ua/1200/1200/images/123.jpg';
const listing = { id: '123', source: 'lun', url: 'https://lun.ua/realty/123', title: 'Квартира', description: 'Полное описание', photos: [photoUrl] };
const png = await sharp({ create: { width: 32, height: 20, channels: 4, background: { r: 20, g: 70, b: 180, alpha: 0.5 } } }).png().toBuffer();
const fakeDownload = async () => ({ bytes: png, type: 'image/png', extension: 'png' });

function mockApi(responses) {
  const calls = [];
  return { calls, fetchImpl: async (url, options) => {
    calls.push({ url, ...options });
    const item = responses.shift() || { ok: true, result: { message_id: 10 } };
    if (item instanceof Error) throw item;
    return { ok: item.ok, status: item.error_code || 200, json: async () => item };
  } };
}
const mediaError = { ok: false, error_code: 400, description: 'Bad Request: failed to get HTTP URL content' };

test('converts large WebP to JPEG within 1600px without cropping and flattens transparency', async () => {
  const original = await sharp({ create: { width: 3200, height: 2000, channels: 4, background: '#12345680' } }).webp().toBuffer();
  const image = await normalizePhoto(original);
  const meta = await sharp(image.bytes).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 1600);
  assert.equal(meta.height, 1000);
  assert.equal(meta.hasAlpha, false);
  assert.ok(image.bytes.length < 10 * 1024 * 1024);
  assert.equal(image.type, 'image/jpeg');
});

test('pads extreme panoramas for Telegram instead of cropping the photograph', async () => {
  const original = await sharp({ create: { width: 1600, height: 10, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const image = await normalizePhoto(original);
  const meta = await sharp(image.bytes).metadata();
  assert.equal(meta.width, 1600);
  assert.equal(meta.height, 80);
});

test('rejects HTML pretending to be a photo, unsafe redirects and oversized responses', async () => {
  await assert.rejects(downloadPhoto('http://127.0.0.1/private'), /supported image CDN/);
  let requests = 0;
  await assert.rejects(downloadPhoto(photoUrl, { fetchImpl: async () => {
    requests++;
    return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/private' } });
  } }), /supported image CDN/);
  assert.equal(requests, 1);
  await assert.rejects(downloadPhoto(photoUrl, { fetchImpl: async () => new Response('<html>Challenge</html>', { headers: { 'content-type': 'image/jpeg' } }) }), /not a supported image/);
  await assert.rejects(downloadPhoto(photoUrl, { fetchImpl: async () => new Response('x', { headers: { 'content-length': String(21 * 1024 * 1024) } }) }), /20 MB/);
});

test('downloads provider JPEG with an honest user agent and without Telegram credentials', async () => {
  const bytes = (await normalizePhoto(png)).bytes;
  const image = await downloadPhoto(photoUrl, { fetchImpl: async (url, options) => {
    assert.equal(url, photoUrl);
    assert.match(options.headers['User-Agent'], /RieltorWatch/);
    assert.ok(!Object.keys(options.headers).some(key => /authorization|cookie/i.test(key)));
    assert.equal(options.redirect, 'manual');
    return new Response(bytes, { headers: { 'content-type': 'image/jpeg' } });
  } });
  assert.deepEqual(image.bytes, bytes);
});

test('multipart preparation only replaces photo fields, deduplicates downloads and keeps source links', async () => {
  let downloads = 0;
  const payload = { chat_id: 123, rich_message: { blocks: [
    { type: 'slideshow', blocks: [1, 2].map(() => ({ type: 'photo', photo: { type: 'photo', media: photoUrl } })) },
    { type: 'paragraph', text: { type: 'url', text: 'Оригинал', url: photoUrl } },
  ] } };
  const result = await preparePhotoUpload(payload, { download: async () => { downloads++; return fakeDownload(); } });
  assert.equal(downloads, 1);
  assert.equal(result.attachments.length, 1);
  assert.equal(result.attachments[0].blob.type, 'image/jpeg');
  assert.equal(result.payload.rich_message.blocks[0].blocks[1].photo.media, 'attach://photo_0');
  assert.equal(result.payload.rich_message.blocks[1].text.url, photoUrl);
  assert.equal(payload.rich_message.blocks[0].blocks[0].photo.media, photoUrl);
});

test('definite URL failure retries as resized multipart photos before degrading to links', async () => {
  const api = mockApi([mediaError]);
  const checkpoints = [];
  const client = new TelegramClient({ token: '123:TEST', ...api, photoDownloader: fakeDownload });
  const result = await client.sendListing(123, listing, { onProgress: async value => checkpoints.push(value) });
  assert.equal(api.calls.length, 2);
  assert.ok(api.calls[1].body instanceof FormData);
  assert.equal(api.calls[1].headers, undefined);
  assert.equal(api.calls[1].body.get('photo_0').type, 'image/jpeg');
  const rich = JSON.parse(api.calls[1].body.get('rich_message'));
  assert.equal(rich.blocks.find(block => block.type === 'slideshow').blocks[0].photo.media, 'attach://photo_0');
  assert.equal(result.photoFallback, false);
  assert.deepEqual(result.progress.mediaUploadSteps, ['rich-0']);
  assert.ok(checkpoints.some(state => state.pending === null && state.nextStep === 0 && state.mediaUploadSteps.includes('rich-0')));
});

test('unreadable photos fall back without marking the download as an uncertain Telegram send', async () => {
  const api = mockApi([mediaError]);
  const client = new TelegramClient({ token: '123:TEST', ...api, photoDownloader: async () => { throw new Error('Photo removed'); } });
  const result = await client.sendListing(123, listing);
  assert.equal(result.photoFallback, true);
  assert.equal(api.calls.length, 2);
  const blocks = JSON.parse(api.calls[1].body).rich_message.blocks;
  assert.ok(!blocks.some(block => block.type === 'slideshow'));
});

test('ambiguous upload outcome stays pending and cannot create an automatic duplicate', async () => {
  const api = mockApi([mediaError, new Error('socket closed')]);
  const client = new TelegramClient({ token: '123:TEST', ...api, photoDownloader: fakeDownload });
  let state;
  await assert.rejects(client.sendListing(123, listing, { onProgress: async value => { state = value; } }), error => error.deliveryUnknown && error.progress.pending === 'rich-0');
  await assert.rejects(client.sendListing(123, listing, { progress: state }), error => error.deliveryUnknown);
  assert.equal(api.calls.length, 2);
});

test('explicit rejection of converted upload falls back exactly once', async () => {
  const api = mockApi([mediaError, { ...mediaError, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }]);
  const client = new TelegramClient({ token: '123:TEST', ...api, photoDownloader: fakeDownload });
  const result = await client.sendListing(123, listing);
  assert.equal(api.calls.length, 3);
  assert.equal(result.photoFallback, true);
  assert.ok(api.calls[1].body instanceof FormData);
  assert.equal(typeof api.calls[2].body, 'string');
});

test('upload flood cooldown preserves stage for a safe retry', async () => {
  const api = mockApi([mediaError, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 2 } }]);
  const client = new TelegramClient({ token: '123:TEST', ...api, photoDownloader: fakeDownload });
  let state;
  await assert.rejects(client.sendListing(123, listing, { onProgress: async value => { state = value; } }), error => error.retryAfter === 2 && !error.deliveryUnknown);
  assert.equal(state.pending, null);
  const result = await client.sendListing(123, listing, { progress: state });
  assert.equal(result.photoFallback, false);
  assert.ok(api.calls[2].body instanceof FormData);
});

test('classic media uploads use the same conversion path', async () => {
  const api = mockApi([mediaError]);
  const client = new TelegramClient({ token: '123:TEST', mode: 'classic', ...api, photoDownloader: fakeDownload });
  const result = await client.sendListing(123, listing);
  assert.ok(api.calls[1].url.endsWith('/sendPhoto'));
  assert.equal(api.calls[1].body.get('photo'), 'attach://photo_0');
  assert.equal(result.photoFallback, false);
});
