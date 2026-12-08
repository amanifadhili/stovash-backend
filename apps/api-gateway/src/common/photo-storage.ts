/**
 * Device and product photos live in object storage (Cloudflare R2, S3 API),
 * not inside database rows. Clients still send compressed JPEG data URLs; the
 * gateway uploads them here and swaps each one for a short URL served by
 * GET /media/<key>.
 *
 * Kept free of Nest imports so scripts/move-photos-to-r2.cjs can load the
 * compiled file directly.
 */
import { createHash } from 'crypto';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

/** Only raster formats: SVG can carry script, so it is never accepted. */
export const PHOTO_TYPES: Record<string, { ext: string; mime: string }> = {
  'image/jpeg': { ext: 'jpg', mime: 'image/jpeg' },
  'image/jpg': { ext: 'jpg', mime: 'image/jpeg' },
  'image/png': { ext: 'png', mime: 'image/png' },
  'image/webp': { ext: 'webp', mime: 'image/webp' },
  'image/gif': { ext: 'gif', mime: 'image/gif' },
};

export const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** photos/<tenantId>/<sha256>.<ext> — content-addressed, so re-uploads are no-ops. */
export const PHOTO_KEY_RE = /^photos\/[A-Za-z0-9_-]{1,64}\/[a-f0-9]{64}\.(jpg|png|webp|gif)$/;

/** Payload keys whose values may hold photos. Nothing else is touched. */
const PHOTO_FIELDS = new Set(['images', 'imageUrl']);
const MAX_DEPTH = 8;

export interface PhotoStorageConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function photoStorageConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PhotoStorageConfig | null {
  if (env.PHOTO_STORAGE === 'off') return null;
  const bucket = env.S3_BUCKET;
  const accessKeyId = env.S3_ACCESS_KEY || env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_KEY || env.AWS_SECRET_ACCESS_KEY;
  if (!bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    endpoint: endpointOrigin(env.S3_ENDPOINT),
    // R2 ignores the region but the SDK requires one; 'auto' is what R2 documents.
    region: env.S3_REGION || env.AWS_REGION || 'auto',
    bucket,
    accessKeyId,
    secretAccessKey,
  };
}

/**
 * R2's S3 endpoint is https://<account>.r2.cloudflarestorage.com. A bucket
 * pasted onto the end (…/my-bucket) would be prefixed to every key, so only
 * the origin is kept; the bucket always comes from S3_BUCKET.
 */
export function endpointOrigin(endpoint: string | undefined): string | undefined {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

export function isPhotoDataUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('data:image/');
}

export function parseImageDataUrl(value: string): { mime: string; ext: string; bytes: Buffer } | null {
  const match = /^data:(image\/[a-z0-9.+-]+)(?:;[a-z0-9=._-]+)*;base64,/i.exec(value);
  if (!match) return null;
  const type = PHOTO_TYPES[match[1].toLowerCase()];
  if (!type) return null;
  const b64 = value.slice(match[0].length);
  // Rough pre-check so a huge string is rejected before it is decoded.
  if (b64.length > Math.ceil((PHOTO_MAX_BYTES * 4) / 3) + 4) return null;
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length === 0 || bytes.length > PHOTO_MAX_BYTES) return null;
  return { mime: type.mime, ext: type.ext, bytes };
}

export function photoKey(tenantId: string, bytes: Buffer, ext: string): string {
  const safeTenant = String(tenantId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  if (!safeTenant) throw new Error('photoKey: tenantId is required');
  const hash = createHash('sha256').update(bytes).digest('hex');
  return `photos/${safeTenant}/${hash}.${ext}`;
}

export function photoUrl(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${key}`;
}

/** Minimal surface of the S3 client the store needs; lets tests pass a fake. */
export interface ObjectClient {
  send(command: any): Promise<any>;
}

export class PhotoStore {
  readonly bucket: string;
  private readonly client: ObjectClient;

  constructor(config: PhotoStorageConfig, client?: ObjectClient) {
    this.bucket = config.bucket;
    this.client =
      client ??
      new S3Client({
        region: config.region,
        endpoint: config.endpoint,
        forcePathStyle: Boolean(config.endpoint),
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (err: any) {
      const status = err?.$metadata?.httpStatusCode;
      if (status === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchKey') return false;
      throw err;
    }
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
  }

  /** Returns null when the object does not exist. */
  async get(key: string): Promise<{ body: any; contentLength?: number } | null> {
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return { body: out.Body, contentLength: out.ContentLength };
    } catch (err: any) {
      const status = err?.$metadata?.httpStatusCode;
      if (status === 404 || err?.name === 'NoSuchKey' || err?.name === 'NotFound') return null;
      throw err;
    }
  }

  /** Uploads one data URL (skipping the upload if the same bytes are already stored) and returns its key. */
  async storeDataUrl(tenantId: string, dataUrl: string): Promise<string> {
    const parsed = parseImageDataUrl(dataUrl);
    if (!parsed) throw new Error('Unsupported or oversized image data URL');
    const key = photoKey(tenantId, parsed.bytes, parsed.ext);
    if (!(await this.exists(key))) {
      await this.put(key, parsed.bytes, parsed.mime);
    }
    return key;
  }
}

type PhotoSlot = { holder: any; field: string | number; value: string };

function collectPhotoSlots(node: any, depth: number, inPhotoField: boolean, out: PhotoSlot[]): void {
  if (depth > MAX_DEPTH || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, i) => {
      if (inPhotoField && isPhotoDataUrl(item)) out.push({ holder: node, field: i, value: item });
      else collectPhotoSlots(item, depth + 1, false, out);
    });
    return;
  }
  for (const [field, value] of Object.entries(node)) {
    const isPhotoField = PHOTO_FIELDS.has(field);
    if (isPhotoField && isPhotoDataUrl(value)) out.push({ holder: node, field, value });
    else collectPhotoSlots(value, depth + 1, isPhotoField, out);
  }
}

/**
 * Replaces photo data URLs under `images` / `imageUrl` keys (at any depth) with
 * storage URLs, in place. A photo that cannot be stored keeps its data URL, so
 * a storage outage never loses a photo or fails the command.
 */
export async function externalizePhotos(
  payload: unknown,
  opts: {
    tenantId: string;
    baseUrl: string;
    store: Pick<PhotoStore, 'storeDataUrl'>;
    onError?: (err: unknown) => void;
  },
): Promise<{ stored: number; failed: number }> {
  const slots: PhotoSlot[] = [];
  collectPhotoSlots(payload, 0, false, slots);
  if (slots.length === 0) return { stored: 0, failed: 0 };

  // Same photo often appears twice (unit images + imageUrl): upload it once.
  const pending = new Map<string, Promise<string | null>>();
  for (const { value } of slots) {
    if (!pending.has(value)) {
      pending.set(
        value,
        opts.store.storeDataUrl(opts.tenantId, value).then(
          (key) => photoUrl(opts.baseUrl, key),
          (err) => {
            opts.onError?.(err);
            return null;
          },
        ),
      );
    }
  }

  let stored = 0;
  let failed = 0;
  for (const slot of slots) {
    const url = await pending.get(slot.value)!;
    if (url) {
      slot.holder[slot.field] = url;
      stored += 1;
    } else {
      failed += 1;
    }
  }
  return { stored, failed };
}
