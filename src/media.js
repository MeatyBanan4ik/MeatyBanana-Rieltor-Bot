import sharp from 'sharp';

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
const CDN_HOSTS = ['lunstatic.net', 'riastatic.com', 'olxcdn.com'];

function mediaUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      !CDN_HOSTS.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw new Error('Photo URL is not on a supported image CDN');
  }
  return url;
}

function imageFormat(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { type: 'image/jpeg', extension: 'jpg' };
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { type: 'image/png', extension: 'png' };
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { type: 'image/webp', extension: 'webp' };
  if (/^GIF8[79]a/u.test(bytes.toString('ascii', 0, 6))) return { type: 'image/gif', extension: 'gif' };
  throw new Error('Photo response is not a supported image');
}

/** Keep the whole photo, apply orientation and send a modest, compatible JPEG. */
export async function normalizePhoto(bytes) {
  imageFormat(bytes);
  let { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000, animated: false, failOn: 'error' })
    .rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' }).jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true });
  // Telegram also rejects extremely narrow photos. Pad instead of cropping them.
  const minimumSide = Math.ceil(Math.max(info.width, info.height) / 20);
  if (Math.min(info.width, info.height) < minimumSide) {
    const extraWidth = Math.max(0, minimumSide - info.width);
    const extraHeight = Math.max(0, minimumSide - info.height);
    data = await sharp(data).extend({
      left: Math.floor(extraWidth / 2), right: Math.ceil(extraWidth / 2),
      top: Math.floor(extraHeight / 2), bottom: Math.ceil(extraHeight / 2), background: '#ffffff',
    }).jpeg({ quality: 82 }).toBuffer();
  }
  if (!data.length || data.length > MAX_PHOTO_BYTES) throw new Error('Converted photo is too large');
  return { bytes: data, type: 'image/jpeg', extension: 'jpg' };
}

/** Download only public provider images; never carry the Telegram token to a CDN. */
export async function downloadPhoto(value, { fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  let url = mediaUrl(value);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetchImpl(url.href, {
      redirect: 'manual', signal,
      headers: { 'User-Agent': 'RieltorWatch/1.0 (personal apartment rental monitor)', Accept: 'image/jpeg,image/png,image/webp' },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      if (redirects === 3 || !response.headers.get('location')) throw new Error('Invalid photo redirect');
      url = mediaUrl(new URL(response.headers.get('location'), url).href);
      continue;
    }
    if (!response.ok || Number(response.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) {
      await response.body?.cancel();
      throw new Error(response.ok ? 'Photo download exceeds the 20 MB limit' : `Photo HTTP ${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty photo response');
    let size = 0;
    const chunks = [];
    try {
      while (true) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        size += chunk.byteLength;
        if (size > MAX_DOWNLOAD_BYTES) throw new Error('Photo download exceeds the 20 MB limit');
        chunks.push(chunk);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally { reader.releaseLock(); }
    const bytes = Buffer.concat(chunks, size);
    return { bytes, ...imageFormat(bytes) };
  }
}

/** Replace only actual photo fields, preserving source links, captions and the input object. */
export async function preparePhotoUpload(payload, { download = downloadPhoto } = {}) {
  const outgoing = structuredClone(payload);
  const fields = [];
  const walk = value => {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'photo' && typeof value.media === 'string' && /^https?:/u.test(value.media)) fields.push([value, 'media']);
    for (const nested of Object.values(value)) {
      if (Array.isArray(nested)) nested.forEach(walk);
      else if (nested && typeof nested === 'object') walk(nested);
    }
  };
  walk(outgoing.rich_message);
  walk(outgoing.media);
  if (typeof outgoing.photo === 'string' && /^https?:/u.test(outgoing.photo)) fields.push([outgoing, 'photo']);
  if (!fields.length || fields.length > 10) throw new Error('Photo upload requires 1–10 photos');
  const attachments = [];
  const uploaded = new Map();
  let total = 0;
  for (const [object, key] of fields) {
    const url = object[key];
    let name = uploaded.get(url);
    if (!name) {
      const original = await download(url);
      const image = await normalizePhoto(original.bytes);
      if (!image?.bytes?.length || image.bytes.length > MAX_PHOTO_BYTES) throw new Error('Invalid photo size');
      total += image.bytes.length;
      if (total > MAX_UPLOAD_BYTES) throw new Error('Photo batch exceeds the 40 MB limit');
      name = `photo_${attachments.length}`;
      attachments.push({ name, blob: new Blob([image.bytes], { type: image.type }), filename: `${name}.${image.extension}` });
      uploaded.set(url, name);
    }
    object[key] = `attach://${name}`;
  }
  return { payload: outgoing, attachments };
}
