import { ExtendableContext, Middleware, Next } from 'koa';
import { Headers, Common } from '../helpers/constants';
import { randomUUID } from 'crypto';

export interface RequestContext {
  [Headers.X_REQUEST_ID]?: string;
  [Headers.IDEMPOTENCY_KEY]?: string;
  [Headers.X_USER_ID]?: string;
  ticket_id?: string;
  run_id?: string;
  artifact_id?: string;
  gate_id?: string;
}

declare module 'koa' {
  interface ExtendableContext {
    context: RequestContext;
  }
}

// NOTE: ctx.get returns '' for a header the caller did not send
function isSent(header: string): boolean {
  const isPresent: boolean = header !== Common.EMPTY_STRING;

  return isPresent;
}

export function contextMiddleware(): Middleware {
  return async (ctx: ExtendableContext, next: Next): Promise<void> => {
    // NOTE: minted when the caller sent none, and echoed back, so every request can be traced
    const requestId: string = ctx.get(Headers.X_REQUEST_ID) || randomUUID();

    ctx.set(Headers.X_REQUEST_ID, requestId);

    const idempotencyKey: string = ctx.get(Headers.IDEMPOTENCY_KEY);
    const userId: string = ctx.get(Headers.X_USER_ID);

    ctx.context = {
      [Headers.X_REQUEST_ID]: requestId,
      ...(isSent(idempotencyKey) && { [Headers.IDEMPOTENCY_KEY]: idempotencyKey }),
      ...(isSent(userId) && { [Headers.X_USER_ID]: userId }),
    };

    await next();
  };
}
