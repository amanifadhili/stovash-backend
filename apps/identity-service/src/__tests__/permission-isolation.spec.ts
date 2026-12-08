/**
 * Regression tests: permission management must stay inside the caller's tenant,
 * and built-in templates (shared by every tenant) must not be editable.
 */
const prismaMock = {
  user: { findUnique: jest.fn() },
  permissionTemplate: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), delete: jest.fn() },
  userPermission: { findUnique: jest.fn(), upsert: jest.fn(), delete: jest.fn() },
  userTemplateAssignment: { upsert: jest.fn(), deleteMany: jest.fn() },
  permissionAuditLog: { create: jest.fn(), findMany: jest.fn() },
};

jest.mock('../database/client', () => ({ prisma: prismaMock }));
jest.mock('@electronic-shop/database', () => ({
  SYSTEM_PERMISSION_CATALOG: [],
  authorizeUserAction: jest.fn(),
  seedPermissionsAndMigrateUsers: jest.fn(),
}));

import { ManagePermissionsHandler, ManagePermissionsCommand } from '../commands/handlers/permission-management.handler';

const MY_TENANT = 'tenant-mine';
const OTHER_TENANT = 'tenant-victim';
const ctx = (tenantId: string | null = MY_TENANT) => ({ tenantId, userId: 'admin-1', traceId: 't-1' });
const run = (action: string, payload: any, context: any = ctx()) =>
  new ManagePermissionsHandler().execute(new ManagePermissionsCommand(action, payload, context));

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.user.findUnique.mockImplementation(({ where }: any) =>
    Promise.resolve(
      { 'my-user': { tenantId: MY_TENANT }, 'victim-user': { tenantId: OTHER_TENANT } }[where.id as string] ?? null,
    ),
  );
  prismaMock.permissionTemplate.findUnique.mockImplementation(({ where }: any) =>
    Promise.resolve(
      {
        'my-template': { tenantId: MY_TENANT, isSystem: false },
        'victim-template': { tenantId: OTHER_TENANT, isSystem: false },
        'system-template': { tenantId: 'system', isSystem: true },
      }[where.id as string] ?? null,
    ),
  );
  prismaMock.permissionTemplate.findMany.mockResolvedValue([{ id: 'system-template' }]);
});

describe('permission management tenant isolation', () => {
  it('refuses a caller without a tenant (no fallback to payload or to "system")', async () => {
    const res = await run('CreatePermissionTemplate', { tenantId: OTHER_TENANT, name: 'x' }, ctx(null));
    expect(res.errorCode).toBe('UNAUTHORIZED');
  });

  it('refuses a caller claiming the "system" tenant', async () => {
    const res = await run('GetPermissionTemplates', {}, ctx('system'));
    expect(res.errorCode).toBe('UNAUTHORIZED');
  });

  it.each(['SetUserPermissionOverride', 'RemoveUserPermissionOverride', 'GetUserEffectivePermissions'])(
    '%s cannot target a user in another tenant',
    async (action) => {
      const res = await run(action, { targetUserId: 'victim-user', permissionKey: 'CreateSale', isGranted: true });
      expect(res.errorCode).toBe('NOT_FOUND');
      expect(prismaMock.userPermission.upsert).not.toHaveBeenCalled();
      expect(prismaMock.userPermission.delete).not.toHaveBeenCalled();
    },
  );

  it('AssignTemplateToUser cannot target a user in another tenant', async () => {
    const res = await run('AssignTemplateToUser', { targetUserId: 'victim-user', templateId: 'my-template', assign: true });
    expect(res.errorCode).toBe('NOT_FOUND');
    expect(prismaMock.userTemplateAssignment.upsert).not.toHaveBeenCalled();
  });

  it('AssignTemplateToUser cannot use another tenant\'s template', async () => {
    const res = await run('AssignTemplateToUser', { targetUserId: 'my-user', templateId: 'victim-template', assign: true });
    expect(res.errorCode).toBe('NOT_FOUND');
    expect(prismaMock.userTemplateAssignment.upsert).not.toHaveBeenCalled();
  });

  it.each(['UpdatePermissionTemplate', 'DeletePermissionTemplate'])(
    '%s cannot touch another tenant\'s template',
    async (action) => {
      const res = await run(action, { templateId: 'victim-template', permissionKeys: [] });
      expect(res.errorCode).toBe('NOT_FOUND');
      expect(prismaMock.permissionTemplate.update).not.toHaveBeenCalled();
      expect(prismaMock.permissionTemplate.delete).not.toHaveBeenCalled();
    },
  );

  it('built-in templates cannot be edited, since every tenant shares them', async () => {
    const res = await run('UpdatePermissionTemplate', { templateId: 'system-template', permissionKeys: ['DeleteProduct'] });
    expect(res.errorCode).toBe('FORBIDDEN');
    expect(prismaMock.permissionTemplate.update).not.toHaveBeenCalled();
  });

  it('GetPermissionTemplates lists only own and built-in templates', async () => {
    await run('GetPermissionTemplates', {});
    expect(prismaMock.permissionTemplate.findMany.mock.calls[0][0].where).toEqual({
      OR: [{ tenantId: MY_TENANT }, { isSystem: true }],
    });
  });
});
