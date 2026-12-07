import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export type Principal =
  | {
      kind: 'user';
      userId: string;
      sessionId: string;
      workspaceId?: string;
      /** Derived from the stored account by SessionGuard; never from the client. */
      role?: string;
      isPlatformAdmin?: boolean;
    }
  | { kind: 'student'; studentId: string; workspaceId?: string; sessionId: string; role?: string };

export const CurrentPrincipal = createParamDecorator((_data: unknown, ctx: ExecutionContext): Principal => {
  return ctx.switchToHttp().getRequest().principal;
});
