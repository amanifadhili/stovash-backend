/**
 * Regression tests: every tenant-service handler must scope to the verified
 * context tenant, even when the payload names another tenant.
 */
const prismaMock = {
  tenant: { findUnique: jest.fn(), upsert: jest.fn() },
  subscription: { findUnique: jest.fn() },
  shop: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
  staff: { findMany: jest.fn(), create: jest.fn(), upsert: jest.fn() },
  auditLog: { create: jest.fn() },
};

jest.mock('../database/client', () => ({ prisma: prismaMock }));
jest.mock('@electronic-shop/framework-event', () => ({ EventBus: class {} }));

import { GetTenantHandler } from '../commands/handlers/get-tenant.handler';
import { GetTenantSubscriptionHandler } from '../commands/handlers/get-tenant-subscription.handler';
import { GetTenantShopsHandler } from '../commands/handlers/get-tenant-shops.handler';
import { GetMyShopsHandler } from '../commands/handlers/get-my-shops.handler';
import { GetStaffHandler } from '../commands/handlers/get-staff.handler';
import { CreateStaffHandler } from '../commands/handlers/create-staff.handler';
import { CreateShopHandler } from '../commands/handlers/create-shop.handler';

const MY_TENANT = 'tenant-mine';
const OTHER_TENANT = 'tenant-victim';
const context = { tenantId: MY_TENANT, userId: 'user-1', traceId: 't-1' } as any;
const hostile = { tenantId: OTHER_TENANT };

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.tenant.findUnique.mockResolvedValue({ id: MY_TENANT });
  prismaMock.subscription.findUnique.mockResolvedValue({ tenantId: MY_TENANT, status: 'ACTIVE' });
  prismaMock.shop.findMany.mockResolvedValue([]);
  prismaMock.staff.findMany.mockResolvedValue([]);
  prismaMock.shop.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 'shop-new', ...data }));
  prismaMock.staff.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 'staff-new', ...data }));
});

describe('tenant-scoped reads ignore payload.tenantId', () => {
  it('GetTenant', async () => {
    await new GetTenantHandler().execute({ payload: hostile, context } as any);
    expect(prismaMock.tenant.findUnique.mock.calls[0][0].where.id).toBe(MY_TENANT);
  });

  it('GetTenantSubscription', async () => {
    await new GetTenantSubscriptionHandler().execute({ payload: hostile, context } as any);
    expect(prismaMock.subscription.findUnique.mock.calls[0][0].where.tenantId).toBe(MY_TENANT);
  });

  it('GetTenantShops', async () => {
    await new GetTenantShopsHandler().execute({ payload: hostile, context } as any);
    expect(prismaMock.shop.findMany.mock.calls[0][0].where.tenantId).toBe(MY_TENANT);
  });

  it('GetMyShops', async () => {
    await new GetMyShopsHandler().execute({ payload: hostile, context } as any);
    expect(prismaMock.staff.findMany.mock.calls[0][0].where.tenantId).toBe(MY_TENANT);
    expect(prismaMock.shop.findMany.mock.calls[0][0].where.tenantId).toBe(MY_TENANT);
  });

  it('GetStaff', async () => {
    await new GetStaffHandler().execute({ payload: hostile, context } as any);
    expect(prismaMock.staff.findMany.mock.calls[0][0].where.tenantId).toBe(MY_TENANT);
  });
});

describe('callers without a verified tenant (e.g. Google users before onboarding)', () => {
  // The gateway sets context.tenantId = user.tenantId, which is null for these users.
  const noTenant = { tenantId: null, userId: 'google-user', traceId: 't-1' } as any;

  it.each([
    ['GetTenant', () => new GetTenantHandler(), () => prismaMock.tenant.findUnique],
    ['GetTenantSubscription', () => new GetTenantSubscriptionHandler(), () => prismaMock.subscription.findUnique],
    ['GetTenantShops', () => new GetTenantShopsHandler(), () => prismaMock.shop.findMany],
    ['GetMyShops', () => new GetMyShopsHandler(), () => prismaMock.shop.findMany],
    ['GetStaff', () => new GetStaffHandler(), () => prismaMock.staff.findMany],
  ])('%s cannot reach another tenant through the payload', async (_name, make, query) => {
    const res = await make().execute({ payload: hostile, context: noTenant } as any);
    expect(res.status).toBe('error');
    expect(query()).not.toHaveBeenCalled();
  });

  it('CreateShop cannot create a shop in another tenant', async () => {
    const handler = new CreateShopHandler({ publish: jest.fn() } as any);
    const res = await handler.execute({ payload: { ...hostile, name: 'Hijack' }, context: noTenant } as any);
    expect(res.status).toBe('error');
    expect(prismaMock.shop.create).not.toHaveBeenCalled();
    expect(prismaMock.tenant.upsert).not.toHaveBeenCalled();
  });

  it('the gateway subscription check still works (tenant passed in context)', async () => {
    await new GetTenantSubscriptionHandler().execute({
      payload: { tenantId: MY_TENANT },
      context: { tenantId: MY_TENANT, traceId: 't-1' },
    } as any);
    expect(prismaMock.subscription.findUnique.mock.calls[0][0].where.tenantId).toBe(MY_TENANT);
  });
});

describe('CreateShop', () => {
  it('creates the shop in the caller tenant', async () => {
    const handler = new CreateShopHandler({ publish: jest.fn() } as any);
    await handler.execute({ payload: { ...hostile, name: 'Branch' }, context } as any);

    expect(prismaMock.shop.create.mock.calls[0][0].data.tenantId).toBe(MY_TENANT);
    expect(prismaMock.tenant.upsert.mock.calls[0][0].where.id).toBe(MY_TENANT);
  });
});

describe('CreateStaff', () => {
  const payload = {
    ...hostile,
    shopId: 'shop-1',
    userId: 'user-2',
    firstName: 'A',
    lastName: 'B',
    email: 'a@example.com',
  };

  it('refuses a shop that belongs to another tenant', async () => {
    prismaMock.shop.findFirst.mockResolvedValue(null);
    const res = await new CreateStaffHandler().execute({ payload, context } as any);

    expect(res.errorCode).toBe('NOT_FOUND');
    expect(prismaMock.shop.findFirst.mock.calls[0][0].where).toEqual({ id: 'shop-1', tenantId: MY_TENANT });
    expect(prismaMock.staff.create).not.toHaveBeenCalled();
  });

  it('creates staff in the caller tenant for its own shop', async () => {
    prismaMock.shop.findFirst.mockResolvedValue({ id: 'shop-1' });
    const res = await new CreateStaffHandler().execute({ payload, context } as any);

    expect(res.status).toBe('success');
    expect(prismaMock.staff.create.mock.calls[0][0].data.tenantId).toBe(MY_TENANT);
  });
});
