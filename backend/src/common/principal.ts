import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export type Principal =
  | { kind: 'user'; userId: string; sessionId: string; workspaceId?: string }
  | { kind: 'student'; studentId: string; workspaceId: string; sessionId: string };

export const CurrentPrincipal = createParamDecorator((_data: unknown, ctx: ExecutionContext): Principal => {
  return ctx.switchToHttp().getRequest().principal;
});
