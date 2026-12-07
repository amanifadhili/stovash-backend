import { Injectable, NestMiddleware } from '@nestjs/common';
import { IRequestContext } from '@electronic-shop/types';
import { v4 as uuidv4 } from 'uuid';

export interface RequestWithContext extends Request {
  context: IRequestContext;
}

@Injectable()
export class ContextMiddleware implements NestMiddleware {
  use(req: any, res: any, next: () => void) {
    const traceId = req.headers['x-trace-id'] || uuidv4();
    
    // Set response header
    res.setHeader('x-trace-id', traceId);
    
    // tenantId and userId are never taken from client headers: JwtAuthGuard
    // overwrites them from the verified user. These placeholders only reach
    // public commands (login, registration, password reset).
    req.context = {
      tenantId: 'default-tenant',
      shopId: req.headers['x-shop-id'] || 'default-shop',
      userId: 'system',
      workPeriodId: req.headers['x-work-period-id'] || null,
      traceId: traceId,
    };
    
    next();
  }
}
