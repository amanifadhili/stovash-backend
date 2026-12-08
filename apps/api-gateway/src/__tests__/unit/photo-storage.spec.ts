import { createHash } from 'crypto';
import {
  PHOTO_KEY_RE,
  PhotoStore,
  externalizePhotos,
  parseImageDataUrl,
  photoKey,
  photoStorageConfigFromEnv,
} from '../../common/photo-storage.js';

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const JPEG = `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`;
const PNG = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;
const TENANT = '7f1c2d3e-aaaa-bbbb-cccc-1234567890ab';
const BASE = 'https://api.example.test/media';

/** Records commands; HeadObject answers 404 until the key has been put. */
function fakeClient() {
  const objects = new Map<string, Buffer>();
  const sent: string[] = [];
  return {
    objects,
    sent,
    async send(command: any) {
      const name = command.constructor.name;
      sent.push(name);
      const key = command.input.Key;
      if (name === 'HeadObjectCommand') {
        if (!objects.has(key)) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return {};
      }
      if (name === 'PutObjectCommand') {
        objects.set(key, command.input.Body);
        return {};
      }
      throw new Error(`unexpected ${name}`);
    },
  };
}

const CONFIG = { bucket: 'b', region: 'auto', accessKeyId: 'a', secretAccessKey: 's' };

describe('photo storage', () => {
  it('is off unless bucket and both keys are set', () => {
    expect(photoStorageConfigFromEnv({})).toBeNull();
    expect(photoStorageConfigFromEnv({ S3_BUCKET: 'b', S3_ACCESS_KEY: 'a' })).toBeNull();
    expect(photoStorageConfigFromEnv({ S3_BUCKET: 'b', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's', PHOTO_STORAGE: 'off' })).toBeNull();
    expect(photoStorageConfigFromEnv({ S3_BUCKET: 'b', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's' })).toMatchObject({
      bucket: 'b',
      region: 'auto',
    });
  });

  it('keeps only the origin of the endpoint, so a pasted bucket path is ignored', () => {
    const env = { S3_BUCKET: 'b', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's' };
    expect(
      photoStorageConfigFromEnv({ ...env, S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com/electronic-shop-dev' })!.endpoint,
    ).toBe('https://acct.r2.cloudflarestorage.com');
    expect(photoStorageConfigFromEnv({ ...env, S3_ENDPOINT: 'http://127.0.0.1:9000/' })!.endpoint).toBe('http://127.0.0.1:9000');
    expect(photoStorageConfigFromEnv(env)!.endpoint).toBeUndefined();
  });

  it('accepts raster data URLs and rejects SVG and junk', () => {
    expect(parseImageDataUrl(JPEG)).toMatchObject({ mime: 'image/jpeg', ext: 'jpg' });
    expect(parseImageDataUrl(PNG)).toMatchObject({ ext: 'png' });
    expect(parseImageDataUrl('data:image/svg+xml;base64,PHN2Zy8+')).toBeNull();
    expect(parseImageDataUrl('data:image/jpeg,notbase64')).toBeNull();
    expect(parseImageDataUrl('data:image/jpeg;base64,')).toBeNull();
  });

  it('builds content-addressed keys that the media route accepts', () => {
    const key = photoKey(TENANT, JPEG_BYTES, 'jpg');
    const hash = createHash('sha256').update(JPEG_BYTES).digest('hex');
    expect(key).toBe(`photos/${TENANT}/${hash}.jpg`);
    expect(PHOTO_KEY_RE.test(key)).toBe(true);
    expect(PHOTO_KEY_RE.test(`photos/../${hash}.jpg`)).toBe(false);
    expect(PHOTO_KEY_RE.test(`photos/${TENANT}/${hash}.svg`)).toBe(false);
  });

  it('replaces photos under images/imageUrl at any depth and uploads each photo once', async () => {
    const client = fakeClient();
    const store = new PhotoStore(CONFIG, client);
    const payload: any = {
      items: [{ images: [JPEG, PNG], imageUrl: JPEG, notes: 'x' }],
      units: [{ images: [JPEG, 'https://already/there.jpg'] }],
    };
    const result = await externalizePhotos(payload, { tenantId: TENANT, baseUrl: BASE, store });

    expect(result).toEqual({ stored: 4, failed: 0 });
    const jpegUrl = `${BASE}/${photoKey(TENANT, JPEG_BYTES, 'jpg')}`;
    expect(payload.items[0].images[0]).toBe(jpegUrl);
    expect(payload.items[0].images[1]).toMatch(/^https:\/\/api\.example\.test\/media\/photos\/.+\.png$/);
    expect(payload.items[0].imageUrl).toBe(jpegUrl);
    expect(payload.units[0].images).toEqual([jpegUrl, 'https://already/there.jpg']);
    expect(client.sent.filter((n) => n === 'PutObjectCommand')).toHaveLength(2);
  });

  it('skips the upload when the same photo is already stored', async () => {
    const client = fakeClient();
    const store = new PhotoStore(CONFIG, client);
    await store.storeDataUrl(TENANT, JPEG);
    await store.storeDataUrl(TENANT, JPEG);
    expect(client.sent.filter((n) => n === 'PutObjectCommand')).toHaveLength(1);
  });

  it('leaves data URLs in other fields alone', async () => {
    const client = fakeClient();
    const payload: any = { logo: JPEG, notes: JPEG, images: 'not-an-array' };
    const result = await externalizePhotos(payload, {
      tenantId: TENANT,
      baseUrl: BASE,
      store: new PhotoStore(CONFIG, client),
    });
    expect(result).toEqual({ stored: 0, failed: 0 });
    expect(payload.logo).toBe(JPEG);
    expect(client.sent).toHaveLength(0);
  });

  it('keeps the data URL when storage fails, so the command still goes through', async () => {
    const errors: unknown[] = [];
    const payload: any = { images: [JPEG] };
    const result = await externalizePhotos(payload, {
      tenantId: TENANT,
      baseUrl: BASE,
      store: { storeDataUrl: async () => Promise.reject(new Error('R2 down')) },
      onError: (e) => errors.push(e),
    });
    expect(result).toEqual({ stored: 0, failed: 1 });
    expect(payload.images[0]).toBe(JPEG);
    expect(errors).toHaveLength(1);
  });
});
