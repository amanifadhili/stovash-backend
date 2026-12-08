import { CommandHandler } from '@nestjs/cqrs';
import { BaseCommandHandler } from '@electronic-shop/framework-command';
import { CreateStaffCommand } from '../impl/create-staff.command.js';
import { prisma } from '../../database/client.js';
import { ICommandResponse, ErrorCode } from '@electronic-shop/types';

@CommandHandler(CreateStaffCommand)
export class CreateStaffHandler extends BaseCommandHandler<CreateStaffCommand> {
  async execute(command: CreateStaffCommand): Promise<ICommandResponse<any>> {
    const { payload, context } = command;
    const traceId = context?.traceId || 'unknown';

    try {
      // Only the verified tenant from the gateway counts. No payload fallback: Google users who have
      // not finished onboarding have no tenant, and must not be able to name someone else's.
      const tenantId = context?.tenantId;
      const shopId = payload?.shopId || context?.shopId;
      if (!tenantId || !shopId || !payload?.userId || !payload?.firstName || !payload?.lastName || !payload?.email) {
        return {
          status: 'error',
          traceId,
          message: 'Shop, user, first name, last name, and email are required',
          errorCode: ErrorCode.VALIDATION_ERROR
        };
      }

      // shopId comes from the client: it must belong to the caller's tenant.
      const shop = await prisma.shop.findFirst({ where: { id: shopId, tenantId }, select: { id: true } });
      if (!shop) {
        return {
          status: 'error',
          traceId,
          message: 'Shop not found',
          errorCode: ErrorCode.NOT_FOUND
        };
      }

      const staff = await prisma.staff.create({
        data: {
          tenantId,
          shopId,
          userId: payload.userId,
          firstName: payload.firstName,
          lastName: payload.lastName,
          email: payload.email,
          role: payload.role || 'STAFF',
          status: payload.status || 'ACTIVE',
        }
      });

      return {
        status: 'success',
        traceId,
        data: staff
      };
    } catch (error: any) {
      return {
        status: 'error',
        traceId,
        message: error.message || 'Failed to create staff',
        errorCode: error.code || ErrorCode.INTERNAL_ERROR
      };
    }
  }
}
