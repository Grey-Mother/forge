import { ExtendableContext, Middleware, Next } from 'koa';
import { Headers } from '../helpers/constants';
import { isSent } from '../helpers/utils';
import { randomUUID } from 'crypto';

export interface RequestContext {
  [Headers.X_REQUEST_ID]?: string;
  [Headers.IDEMPOTENCY_KEY]?: string;
  // NOTE: set by the identity middleware, never from what the caller sent
  [Headers.X_USER_ID]?: string;
  // NOTE: the personal token it came with, so a leaked one can be told from its owner
  token_id?: string;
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

export function context(): Middleware {
  return async (ctx: ExtendableContext, next: Next): Promise<void> => {
    // NOTE: minted when the caller sent none, and echoed back, so every request can be traced
    const requestId: string = ctx.get(Headers.X_REQUEST_ID) || randomUUID();

    ctx.set(Headers.X_REQUEST_ID, requestId);

    const idempotencyKey: string = ctx.get(Headers.IDEMPOTENCY_KEY);

    ctx.context = {
      [Headers.X_REQUEST_ID]: requestId,
      ...(isSent(idempotencyKey) && { [Headers.IDEMPOTENCY_KEY]: idempotencyKey }),
    };

    await next();
  };
}
