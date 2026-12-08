/**
 * Regression tests: a caller must never reach another tenant by putting its id
 * in the payload, must not escalate roles, and passwords must never leave the
 * service.
 */
const prismaMock = {
  user: { findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() },
  token: { create: jest.fn() },
  permissionAuditLog: { create: jest.fn() },
  $transaction: jest.fn(),
};

jest.mock('../database/client', () => ({ prisma: prismaMock }));
jest.mock('@electronic-shop/framework-event', () => ({ EventBus: class {} }));

import { CreateUserHandler } from '../commands/handlers/create-user.handler';
import { GetUsersHandler } from '../commands/handlers/get-users.handler';
import { canAssignRole, isAssignableRole } from '../common/role-assignment';

const MY_TENANT = 'tenant-mine';
const OTHER_TENANT = 'tenant-victim';

function ctx(overrides: Record<string, unknown> = {}): any {
  return { tenantId: MY_TENANT, userId: 'actor-1', traceId: 't-1', ...overrides };
}

function actor(role: string, tenantId = MY_TENANT) {
  return { id: 'actor-1', tenantId, role, status: 'ACTIVE' };
}

describe('role assignment policy', () => {
  it('lets ADMIN assign every role', () => {
    for (const role of ['ADMIN', 'MANAGER', 'ACCOUNTANT', 'STAFF'] as const) {
      expect(canAssignRole('ADMIN', role)).toBe(true);
    }
  });

  it('stops MANAGER from creating ADMIN or MANAGER', () => {
    expect(canAssignRole('MANAGER', 'ADMIN')).toBe(false);
    expect(canAssignRole('MANAGER', 'MANAGER')).toBe(false);
    expect(canAssignRole('MANAGER', 'STAFF')).toBe(true);
    expect(canAssignRole('MANAGER', 'ACCOUNTANT')).toBe(true);
  });

  it('limits any other role to STAFF', () => {
    expect(canAssignRole('STAFF', 'STAFF')).toBe(true);
    expect(canAssignRole('STAFF', 'ACCOUNTANT')).toBe(false);
    expect(canAssignRole(undefined, 'ADMIN')).toBe(false);
  });

  it('rejects unknown roles', () => {
    expect(isAssignableRole('SUPERADMIN')).toBe(false);
    expect(isAssignableRole('STAFF')).toBe(true);
  });
});

describe('CreateUser', () => {
  const publish = jest.fn();
  const handler = new CreateUserHandler({ publish } as any);
  const basePayload = { email: 'new@example.com', firstName: 'New', lastName: 'User' };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.FRONTEND_URL = 'https://app.example.com/';
    prismaMock.$transaction.mockImplementation((fn: any) => fn(prismaMock));
    prismaMock.user.create.mockImplementation(({ data }: any) =>
      Promise.resolve({ id: 'new-user', createdAt: new Date(), ...data }),
    );
  });

  function givenActor(role: string, tenantId = MY_TENANT) {
    prismaMock.user.findUnique.mockImplementation(({ where }: any) =>
      Promise.resolve(where.id === 'actor-1' ? actor(role, tenantId) : null),
    );
  }

  it('creates the user in the caller tenant even when the payload names another tenant', async () => {
    givenActor('ADMIN');
    const res = await handler.execute({
      payload: { ...basePayload, tenantId: OTHER_TENANT, role: 'ADMIN' },
      context: ctx(),
    } as any);

    expect(res.status).toBe('success');
    expect(prismaMock.user.create.mock.calls[0][0].data.tenantId).toBe(MY_TENANT);
  });

  it('refuses when the caller does not belong to the context tenant', async () => {
    givenActor('ADMIN', OTHER_TENANT);
    const res = await handler.execute({ payload: basePayload, context: ctx() } as any);

    expect(res.errorCode).toBe('FORBIDDEN');
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it('refuses without an authenticated tenant context', async () => {
    const res = await handler.execute({
      payload: { ...basePayload, tenantId: OTHER_TENANT },
      context: { traceId: 't-1' },
    } as any);

    expect(res.errorCode).toBe('UNAUTHORIZED');
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it('stops a MANAGER from creating an ADMIN', async () => {
    givenActor('MANAGER');
    const res = await handler.execute({ payload: { ...basePayload, role: 'ADMIN' }, context: ctx() } as any);

    expect(res.errorCode).toBe('FORBIDDEN');
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown role', async () => {
    givenActor('ADMIN');
    const res = await handler.execute({ payload: { ...basePayload, role: 'ROOT' }, context: ctx() } as any);

    expect(res.errorCode).toBe('VALIDATION_ERROR');
  });

  it('ignores a client-chosen password and never returns or publishes one', async () => {
    givenActor('ADMIN');
    const res = await handler.execute({
      payload: { ...basePayload, password: 'STAFF@123' },
      context: ctx(),
    } as any);

    expect(res.status).toBe('success');
    expect(res.data).not.toHaveProperty('password');

    const stored = prismaMock.user.create.mock.calls[0][0].data.password;
    expect(stored).not.toBe('STAFF@123');
    expect(stored).toMatch(/^\$2[aby]\$/); // bcrypt hash

    const event = publish.mock.calls[0][0];
    expect(event.payload).not.toHaveProperty('password');
    expect(JSON.stringify(event)).not.toContain('STAFF@123');
    expect(event.payload.setPasswordUrl).toMatch(
      /^https:\/\/app\.example\.com\/auth\/reset-password\?token=[0-9a-f-]{36}$/,
    );

    const token = prismaMock.token.create.mock.calls[0][0].data;
    expect(token.type).toBe('PASSWORD_RESET');
    expect(token.userId).toBe('new-user');
    expect(event.payload.setPasswordUrl).toContain(token.token);
  });

  it('fails before creating anything when FRONTEND_URL is missing', async () => {
    givenActor('ADMIN');
    delete process.env.FRONTEND_URL;
    const res = await handler.execute({ payload: basePayload, context: ctx() } as any);

    expect(res.status).toBe('error');
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });
});

describe('GetUsers', () => {
  const handler = new GetUsersHandler();

  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.user.findMany.mockResolvedValue([]);
  });

  it('lists the caller tenant even when the payload names another tenant', async () => {
    await handler.execute({ payload: { tenantId: OTHER_TENANT }, context: ctx() } as any);
    expect(prismaMock.user.findMany.mock.calls[0][0].where.tenantId).toBe(MY_TENANT);
  });

  it('a caller without a tenant cannot list another tenant through the payload', async () => {
    const res = await handler.execute({ payload: { tenantId: OTHER_TENANT }, context: ctx({ tenantId: null }) } as any);
    expect(res.status).toBe('error');
    expect(prismaMock.user.findMany).not.toHaveBeenCalled();
  });
});
