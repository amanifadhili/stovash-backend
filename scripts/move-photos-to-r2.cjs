#!/usr/bin/env node
/**
 * One-off: move photos stored as data URLs in database rows into R2 and keep
 * only their URLs in the rows.
 *
 * Covers inventory products.images/imageUrl, inventory_items.images/imageUrl
 * and purchase_received_items.images. Uses the gateway's compiled
 * photo-storage module, so keys and URLs match what new uploads get.
 *
 * Run inside the backend container (it has the env and the built gateway):
 *
 *   node scripts/move-photos-to-r2.cjs --base-url https://api.stovash.com/media
 *       Preview only: counts rows and photos, uploads nothing, writes nothing.
 *
 *   node scripts/move-photos-to-r2.cjs --base-url https://api.stovash.com/media \
 *       --apply --backup /app/photo-backup.jsonl
 *       Uploads, then rewrites each row. Before a row is changed, its original
 *       values are appended to the backup file (one JSON object per line).
 *
 * Safe to re-run: photos are content-addressed (an existing object is not
 * uploaded again) and rows that hold no data URLs are skipped. A photo that
 * fails to upload stays in its row as a data URL.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BATCH = 25;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const photos = require(path.join(ROOT, 'apps/api-gateway/dist/common/photo-storage.js'));

function countDataUrls(value) {
  if (photos.isPhotoDataUrl(value)) return 1;
  if (Array.isArray(value)) return value.filter((v) => photos.isPhotoDataUrl(v)).length;
  return 0;
}

function inlineBytes(value) {
  if (photos.isPhotoDataUrl(value)) return value.length;
  if (Array.isArray(value)) return value.reduce((n, v) => n + (photos.isPhotoDataUrl(v) ? v.length : 0), 0);
  return 0;
}

/**
 * Moves inline photos for each table. `tables` entries: { name, model, select,
 * fields, tenantOf } where model offers Prisma's findMany/update. Returns the
 * number of photos that could not be moved.
 */
async function migrateTables(tables, { store, baseUrl, apply, backupFd, log = console }) {
  let totalFailed = 0;
  for (const table of tables) {
    const stats = { scanned: 0, rows: 0, photos: 0, bytes: 0, stored: 0, failed: 0, updated: 0 };
    let cursor;
    for (;;) {
      const batch = await table.model.findMany({
        select: table.select,
        orderBy: { id: 'asc' },
        take: BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (batch.length === 0) break;
      cursor = batch[batch.length - 1].id;

      for (const row of batch) {
        stats.scanned += 1;
        const count = table.fields.reduce((n, f) => n + countDataUrls(row[f]), 0);
        if (count === 0) continue;
        stats.rows += 1;
        stats.photos += count;
        stats.bytes += table.fields.reduce((n, f) => n + inlineBytes(row[f]), 0);
        if (!apply) continue;

        const tenantId = table.tenantOf(row);
        if (!tenantId) {
          log.warn(`  ${table.name} ${row.id}: no tenant, skipped`);
          stats.failed += count;
          continue;
        }

        const next = {};
        for (const f of table.fields) next[f] = Array.isArray(row[f]) ? [...row[f]] : row[f];
        const result = await photos.externalizePhotos(next, {
          tenantId,
          baseUrl,
          store,
          onError: (err) => log.warn(`  ${table.name} ${row.id}: upload failed: ${err && err.message}`),
        });
        stats.stored += result.stored;
        stats.failed += result.failed;
        if (result.stored === 0) continue;

        const original = {};
        for (const f of table.fields) original[f] = row[f];
        fs.writeSync(backupFd, JSON.stringify({ table: table.name, id: row.id, original }) + '\n');
        fs.fsyncSync(backupFd);

        await table.model.update({ where: { id: row.id }, data: next });
        stats.updated += 1;
      }
    }
    totalFailed += stats.failed;
    const mb = (stats.bytes / 1024 / 1024).toFixed(1);
    log.log(
      `${table.name}: scanned ${stats.scanned}, rows with inline photos ${stats.rows}, photos ${stats.photos} (${mb} MB inline)` +
        (apply ? `, stored ${stats.stored}, failed ${stats.failed}, rows updated ${stats.updated}` : ''),
    );
  }
  return totalFailed;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const baseUrl = arg('--base-url');
  const backupPath = arg('--backup');

  if (!baseUrl || !/^https?:\/\/[^/]+\/media$/.test(baseUrl)) {
    console.error('Pass --base-url, e.g. --base-url https://api.stovash.com/media');
    process.exit(2);
  }
  if (apply && !backupPath) {
    console.error('--apply needs --backup <file> so the original rows can be restored.');
    process.exit(2);
  }
  const config = photos.photoStorageConfigFromEnv();
  if (!config) {
    console.error('Object storage is not configured (S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY).');
    process.exit(2);
  }

  const { PrismaClient: InventoryClient } = require(path.join(ROOT, 'apps/inventory-service/src/generated/prisma'));
  const { PrismaClient: PurchaseClient } = require(path.join(ROOT, 'apps/purchase-service/src/generated/prisma'));
  const store = new photos.PhotoStore(config);
  try {
    // A missing key answers 404 when the endpoint, bucket and keys are right.
    await store.exists('photos/_access-check');
    console.log(`Bucket ${config.bucket}: reachable with these keys.`);
  } catch (err) {
    const status = err && err.$metadata && err.$metadata.httpStatusCode;
    console.error(`Bucket ${config.bucket} is not usable (${(err && err.name) || 'error'}${status ? ` ${status}` : ''}). Check S3_ENDPOINT, S3_BUCKET and the keys.`);
    process.exit(2);
  }
  const inventory = new InventoryClient({ datasourceUrl: process.env.INVENTORY_DATABASE_URL });
  const purchase = new PurchaseClient({ datasourceUrl: process.env.PURCHASE_DATABASE_URL });
  const backupFd = apply ? fs.openSync(backupPath, 'a') : null;

  const tables = [
    {
      name: 'inventory.products',
      model: inventory.product,
      select: { id: true, tenantId: true, images: true, imageUrl: true },
      fields: ['images', 'imageUrl'],
      tenantOf: (row) => row.tenantId,
    },
    {
      name: 'inventory.inventory_items',
      model: inventory.inventoryItem,
      select: { id: true, tenantId: true, images: true, imageUrl: true },
      fields: ['images', 'imageUrl'],
      tenantOf: (row) => row.tenantId,
    },
    {
      name: 'purchase.purchase_received_items',
      model: purchase.purchaseReceivedItem,
      select: { id: true, images: true, purchase: { select: { tenantId: true } } },
      fields: ['images'],
      tenantOf: (row) => row.purchase && row.purchase.tenantId,
    },
  ];

  console.log(`${apply ? 'APPLY' : 'PREVIEW (nothing is uploaded or written)'} — bucket ${config.bucket}, URLs under ${baseUrl}`);
  let failed;
  try {
    failed = await migrateTables(tables, { store, baseUrl, apply, backupFd });
  } finally {
    if (backupFd !== null) fs.closeSync(backupFd);
    await inventory.$disconnect();
    await purchase.$disconnect();
  }

  if (apply) console.log(`Backup of changed rows: ${backupPath}`);
  if (failed > 0) {
    console.error(`${failed} photo(s) could not be moved and are still inline. Re-run after fixing the cause.`);
    process.exit(1);
  }
}

module.exports = { migrateTables };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
