import { Controller, Get, Param, Req, Res } from '@nestjs/common';
import { logger } from '@electronic-shop/logging';
import { MIME_BY_EXT, PHOTO_KEY_RE, PhotoStore, photoStorageConfigFromEnv } from './common/photo-storage.js';

let gatewayStore: PhotoStore | null | undefined;

/** The gateway's photo store, or null when object storage is not configured. */
export function getGatewayPhotoStore(): PhotoStore | null {
  if (gatewayStore === undefined) {
    const config = photoStorageConfigFromEnv();
    gatewayStore = config ? new PhotoStore(config) : null;
    logger.info(config ? `Photo storage: bucket ${config.bucket}` : 'Photo storage: off (photos stay inline)');
  }
  return gatewayStore;
}

/** Public base URL for stored photos, e.g. https://api.stovash.com/media */
export function photoBaseUrl(req: any): string {
  const configured = process.env.PHOTO_PUBLIC_BASE_URL;
  if (configured) return configured.replace(/\/+$/, '');
  const forwarded = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwarded === 'https' || forwarded === 'http' ? forwarded : req.protocol || 'http';
  const host = String(req.headers?.host || '').replace(/[^A-Za-z0-9.:-]/g, '');
  return `${proto}://${host}/media`;
}

/**
 * Serves stored photos to <img> tags, which cannot send a bearer token.
 * Keys contain the tenant id and a SHA-256 of the image, so they cannot be
 * guessed; the response is immutable and cached by browsers for a year.
 */
@Controller('media')
export class MediaController {
  @Get('photos/:tenant/:file')
  async getPhoto(
    @Param('tenant') tenant: string,
    @Param('file') file: string,
    @Req() req: any,
    @Res() res: any,
  ) {
    const key = `photos/${tenant}/${file}`;
    const store = getGatewayPhotoStore();
    if (!PHOTO_KEY_RE.test(key) || !store) {
      res.status(404).json({ status: 'error', message: 'Not found' });
      return;
    }
    const etag = `"${file.slice(0, 64)}"`;
    // Content-addressed: a matching If-None-Match is always still valid.
    if (req.headers?.['if-none-match'] === etag) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.status(304).end();
      return;
    }
    try {
      const object = await store.get(key);
      if (!object?.body) {
        res.status(404).json({ status: 'error', message: 'Not found' });
        return;
      }
      const ext = key.slice(key.lastIndexOf('.') + 1);
      res.setHeader('Content-Type', MIME_BY_EXT[ext]);
      if (object.contentLength) res.setHeader('Content-Length', String(object.contentLength));
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('ETag', etag);
      // helmet defaults to same-origin; the frontend is on another origin.
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      object.body.on('error', (err: unknown) => {
        logger.warn(`Photo stream failed for ${key}: ${(err as Error)?.message}`);
        res.destroy();
      });
      object.body.pipe(res);
    } catch (err) {
      logger.warn(`Photo fetch failed for ${key}: ${(err as Error)?.message}`);
      res.status(502).json({ status: 'error', message: 'Photo temporarily unavailable' });
    }
  }
}

