/**
 * Security regressions:
 * - JWT_SECRET must be present and strong (no 'dev-secret-key' fallback).
 * - Client headers cannot choose the tenant or user in the request context.
 * - Internal identity commands are not reachable through POST /api.
 */
import { of } from 'rxjs';

// uuid v14 is ESM-only and this Jest setup runs CommonJS.
jest.mock('uuid', () => ({ v4: () => 'trace-uuid' }));

jest.mock('@electronic-shop/database', () => {
  const actual = jest.requireActual('@electronic-shop/database');
  return {
    ...actual,
    authorizeUserAction: jest.fn(async () => ({
      allowed: true,
      scope: 'ALL',
      allowedShopIds: [],
      reason: 'ADMIN immunity',
      source: 'ADMIN_IMMUNITY',
    })),
  };
});

import { getJwtSecret } from '@electronic-shop/types';
import { AppController } from '../../app.controller.js';
import { ContextMiddleware } from '../../common/middleware/context.middleware.js';

describe('getJwtSecret', () => {
  it('rejects a missing secret', () => {
    expect(() => getJwtSecret({})).toThrow(/not set/);
  });

  it('rejects the old placeholder', () => {
    expect(() => getJwtSecret({ JWT_SECRET: 'dev-secret-key' })).toThrow(/placeholder/);
  });

  it('rejects a short secret', () => {
    expect(() => getJwtSecret({ JWT_SECRET: 'x'.repeat(31) })).toThrow(/at least 32/);
  });

  it('accepts a strong secret', () => {
    const secret = 'a'.repeat(16) + 'B'.repeat(16) + '0123';
    expect(getJwtSecret({ JWT_SECRET: secret })).toBe(secret);
  });
});

describe('ContextMiddleware', () => {
  it('ignores client-supplied tenant and user headers', () => {
    const req: any = {
      headers: { 'x-tenant-id': 'tenant-victim', 'x-user-id': 'victim-user', 'x-shop-id': 'shop-1' },
    };
    const res: any = { setHeader: jest.fn() };
    new ContextMiddleware().use(req, res, () => undefined);

    expect(req.context.tenantId).not.toBe('tenant-victim');
    expect(req.context.userId).not.toBe('victim-user');
    expect(req.context.shopId).toBe('shop-1');
  });
});

describe('internal identity commands', () => {
  function makeController() {
    const client = () => ({ send: jest.fn().mockReturnValue(of({ status: 'success' })) });
    const identityClient = client();
    const controller = new AppController(
      identityClient as any,
      client() as any,
      client() as any,
      client() as any,
      client() as any,
      client() as any,
      client() as any,
      client() as any,
      {} as any,
    );
    return { controller, identityClient };
  }

  it.each(['handle_google_user', 'create_session', 'get_user_from_session', 'delete_session'])(
    '%s is not routed from POST /api',
    async (cmd) => {
      const { controller, identityClient } = makeController();
      const req: any = {
        user: { id: 'admin-1', tenantId: 'tenant-mine', role: 'ADMIN' },
        context: { traceId: 't-1', tenantId: 'tenant-mine', userId: 'admin-1' },
        headers: {},
      };
      const result = await controller.handleCommand(req, { command: cmd, payload: {} });

      expect(identityClient.send).not.toHaveBeenCalled();
      expect(result.status).toBe('error');
    },
  );
});
