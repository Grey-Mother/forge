import { createMcpHandler, McpHttpHandler } from '@modelcontextprotocol/server';
import { UnauthorizedError, BadRequestError } from '../../helpers/errors';
import { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { Headers, Mcp } from '../../helpers/constants';
import { createMcpServer } from './mcp.server';
import { isString } from '../../helpers/utils';
import { logger } from '../../helpers/logger';
import { env } from '../../helpers/env';
import { Caller } from './mcp.types';
import { Context } from 'koa';

export class McpController {
  constructor(private readonly skills: SkillCatalog) {}

  async serve(ctx: Context): Promise<void> {
    // NOTE: not a UI session: the tools pass the token on, and a cookie would act with the person's full role
    if (!ctx.state.token && !env.AUTH_DISABLED)
      throw new UnauthorizedError('Sign in from your AI client, or send a personal token');

    // NOTE: one small batch could ask for a hundred boards or artifacts at once
    if (Array.isArray(ctx.request.body)) throw new BadRequestError('Send one message per request');

    const caller: Caller = this.toCaller(ctx);
    const handler: McpHttpHandler = createMcpHandler(() => createMcpServer(caller, this.skills), {
      // NOTE: nothing here changes while a client listens, and an open stream would hold up a shutdown
      maxSubscriptions: 0,
      onerror: (err: Error): void =>
        logger.warn({ err, context: ctx.context }, 'An MCP call failed'),
    });

    const headers: [string, string][] = Object.entries(ctx.headers).flatMap(([name, value]) =>
      isString(value) ? [[name, value]] : [],
    );

    const request: Request = new Request(`${caller.url}${Mcp.PATH}`, {
      method: ctx.method,
      headers,
    });

    const response: Response = await handler.fetch(request, { parsedBody: ctx.request.body });

    ctx.body = response;
    ctx.status = response.status;
  }

  private toCaller(ctx: Context): Caller {
    const caller: Caller = {
      url: `${Mcp.LOOPBACK}:${ctx.req.socket.localPort}`,
      headers: {
        [Headers.X_REQUEST_ID]: ctx.response.get(Headers.X_REQUEST_ID),
        // NOTE: with AUTH_DISABLED there is no token, and the name is who the change is saved as
        ...(env.AUTH_DISABLED
          ? { [Headers.X_USER_ID]: ctx.get(Headers.X_USER_ID) }
          : { [Headers.AUTHORIZATION]: ctx.get(Headers.AUTHORIZATION) }),
      },
      context: ctx.context,
    };

    return caller;
  }
}
