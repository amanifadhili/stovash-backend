/**
 * GetStockUnits: the dashboard needs only counts, and lists that do not show pictures should not
 * download the ~20 KB inline (data: URL) images stored per unit.
 */
const prismaMock = {
  inventoryItem: { findMany: jest.fn(), groupBy: jest.fn() },
};
jest.mock('../database/client.js', () => ({ prisma: prismaMock }));

import { GetStockUnitsHandler } from '../queries/handlers/get-stock-units.handler.js';
import { GetStockUnitsQuery } from '../queries/impl/get-stock-units.query.js';

const ctx = { tenantId: 'tenant-1', shopId: 'shop-1', traceId: 't-1' } as any;
const INLINE = 'data:image/jpeg;base64,' + 'A'.repeat(20_000);
const LINK = 'https://cdn.example.com/p.jpg';

function unit(id: string, imageUrl: string | null, productImage: string | null = null) {
  return {
    id,
    productId: 'p-1',
    name: null,
    serialNumber: `SN-${id}`,
    status: 'AVAILABLE',
    purchaseCost: 100,
    imageUrl,
    images: [],
    upgrades: [],
    product: { name: 'Phone', sku: 'PH-1', prices: [], imageUrl: productImage, images: [] },
  };
}

const run = (payload: any) => new GetStockUnitsHandler().execute(new GetStockUnitsQuery(payload, ctx));

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.inventoryItem.groupBy.mockResolvedValue([
    { status: 'AVAILABLE', _count: { id: 7 } },
    { status: 'RENTED_IN', _count: { id: 2 } },
    { status: 'SOLD', _count: { id: 5 } },
  ]);
  prismaMock.inventoryItem.findMany.mockResolvedValue([unit('a', INLINE), unit('b', LINK), unit('c', null, INLINE)]);
});

describe('GetStockUnits', () => {
  it('countsOnly returns per-status counts without loading any unit', async () => {
    const res: any = await run({ countsOnly: true });

    expect(res.status).toBe('success');
    expect(prismaMock.inventoryItem.findMany).not.toHaveBeenCalled();
    expect(res.data.units).toEqual([]);
    expect(res.data.statusCounts).toEqual({ AVAILABLE: 7, RENTED_IN: 2, SOLD: 5 });
    expect(res.data.count).toBe(14);
    expect(res.data.deviceStatusCounts).toBeDefined();
  });

  it('countsOnly stays inside the caller tenant and shop and skips disposed units', async () => {
    await run({ countsOnly: true });
    const where = prismaMock.inventoryItem.groupBy.mock.calls[0][0].where;
    expect(where).toMatchObject({ tenantId: 'tenant-1', shopId: 'shop-1', deletedAt: null });
    expect(where.status).toEqual({ notIn: ['DISPOSED'] });
  });

  it('includes inline images by default (devices page shows them)', async () => {
    const res: any = await run({});
    expect(res.data.units.map((u: any) => u.imageUrl)).toEqual([INLINE, LINK, INLINE]);
  });

  it('includeImages:false drops inline images but keeps real links', async () => {
    const res: any = await run({ includeImages: false });
    expect(res.data.units.map((u: any) => u.imageUrl)).toEqual([undefined, LINK, undefined]);
    expect(JSON.stringify(res.data).length).toBeLessThan(5_000);
  });

  it('refuses without a tenant', async () => {
    const res: any = await new GetStockUnitsHandler().execute(new GetStockUnitsQuery({ countsOnly: true }, { traceId: 't' } as any));
    expect(res.errorCode).toBe('VALIDATION_ERROR');
    expect(prismaMock.inventoryItem.groupBy).not.toHaveBeenCalled();
  });
});
