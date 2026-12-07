import { CommandHandler } from '@nestjs/cqrs';
import { Inject } from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import { BaseCommandHandler } from '@electronic-shop/framework-command';
import { CreateUserCommand } from '../impl/create-user.command.js';
import { prisma } from '../../database/client.js';
import { ICommandResponse, ErrorCode } from '@electronic-shop/types';
import bcrypt from 'bcryptjs';
import { EventBus } from '@electronic-shop/framework-event';
import { canAssignRole, isAssignableRole } from '../../common/role-assignment.js';

const DEFAULT_INVITE_TTL_HOURS = 72;

function getFrontendUrl(): string | null {
  const url = process.env.FRONTEND_URL;
  return url ? url.replace(/\/$/, '') : null;
}

@CommandHandler(CreateUserCommand)
export class CreateUserHandler extends BaseCommandHandler<CreateUserCommand> {
  constructor(@Inject('EVENT_BUS') private readonly eventBus: EventBus) {
    super();
  }

  async execute(command: CreateUserCommand): Promise<ICommandResponse<any>> {
    const { payload, context } = command;
    const traceId = context?.traceId || 'unknown';

    try {
      // The tenant always comes from the verified caller, never from the payload:
      // a payload tenantId would let an admin of one tenant create users in another.
      const tenantId = context?.tenantId;
      const actorId = context?.userId;
      if (!tenantId || !actorId) {
        return {
          status: 'error',
          traceId,
          message: 'Authenticated tenant context is required',
          errorCode: ErrorCode.UNAUTHORIZED
        };
      }

      if (!payload?.email || !payload?.firstName || !payload?.lastName) {
        return {
          status: 'error',
          traceId,
          message: 'Email, first name, and last name are required',
          errorCode: ErrorCode.VALIDATION_ERROR
        };
      }

      const role = payload.role ?? 'STAFF';
      if (!isAssignableRole(role)) {
        return {
          status: 'error',
          traceId,
          message: `Invalid role '${String(role)}'`,
          errorCode: ErrorCode.VALIDATION_ERROR
        };
      }

      const actor = await prisma.user.findUnique({
        where: { id: actorId },
        select: { id: true, tenantId: true, role: true, status: true }
      });
      if (!actor || actor.tenantId !== tenantId || actor.status !== 'ACTIVE') {
        return {
          status: 'error',
          traceId,
          message: 'Not allowed to create users in this tenant',
          errorCode: ErrorCode.FORBIDDEN
        };
      }

      if (!canAssignRole(actor.role, role)) {
        return {
          status: 'error',
          traceId,
          message: `Role '${actor.role}' cannot create users with role '${role}'`,
          errorCode: ErrorCode.FORBIDDEN
        };
      }

      const frontendUrl = getFrontendUrl();
      if (!frontendUrl) {
        return {
          status: 'error',
          traceId,
          message: 'FRONTEND_URL is not configured; cannot send the invitation link',
          errorCode: ErrorCode.INTERNAL_ERROR
        };
      }

      const existingUser = await prisma.user.findUnique({
        where: { email: payload.email }
      });

      if (existingUser) {
        return {
          status: 'error',
          traceId,
          message: 'User with this email already exists',
          errorCode: ErrorCode.VALIDATION_ERROR
        };
      }

      // The new user never receives a password. They get a single-use link to
      // set their own; this random password only fills the required column.
      const hashedPassword = await bcrypt.hash(randomBytes(32).toString('base64'), 10);
      const inviteToken = randomUUID();
      const ttlHours = Number(process.env.STAFF_INVITE_TOKEN_TTL_HOURS || DEFAULT_INVITE_TTL_HOURS);
      const inviteExpiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);

      const user = await prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            tenantId,
            email: payload.email,
            password: hashedPassword,
            firstName: payload.firstName,
            lastName: payload.lastName,
            role,
            status: 'ACTIVE',
          }
        });
        // Reuses the reset-password flow (ResetPassword accepts PASSWORD_RESET tokens).
        await tx.token.create({
          data: {
            userId: created.id,
            token: inviteToken,
            type: 'PASSWORD_RESET',
            expiresAt: inviteExpiresAt,
            used: false,
          }
        });
        return created;
      });

      // Log audit action
      try {
        await prisma.permissionAuditLog.create({
          data: {
            tenantId,
            actorId,
            targetUserId: user.id,
            action: 'CreateUser',
            traceId: context?.traceId || null,
            reason: JSON.stringify({ email: payload.email, role })
          }
        });
      } catch (auditError) {
        console.error('Failed to log audit action:', auditError);
      }

      await this.eventBus.publish(
        {
          eventType: 'UserCreated',
          aggregateId: user.id,
          aggregateType: 'User',
          payload: {
            id: user.id,
            tenantId: user.tenantId,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            role: user.role,
            status: user.status,
            setPasswordUrl: `${frontendUrl}/auth/reset-password?token=${encodeURIComponent(inviteToken)}`,
            setPasswordExpiresAt: inviteExpiresAt.toISOString(),
          },
          timestamp: new Date().toISOString(),
          correlationId: traceId,
        },
        'user.created'
      );

      const { password: _password, ...safeUser } = user;
      return {
        status: 'success',
        traceId,
        data: safeUser
      };
    } catch (error: any) {
      return {
        status: 'error',
        traceId,
        message: error.message || 'Failed to create user',
        errorCode: error.code || ErrorCode.INTERNAL_ERROR
      };
    }
  }
}
