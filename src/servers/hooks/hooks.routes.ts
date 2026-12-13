import { PayloadTooLargeError, UnsupportedMediaTypeError } from '../../helpers/errors';
import { TicketsOrchestrator } from '../tickets/tickets.orchestrator';
import { Common, GitHub, Headers } from '../../helpers/constants';
import { signature } from '../../middlewares/signature';
import { validate } from '../../middlewares/swagger';
import { HooksController } from './hooks.controller';
import { Context, Middleware, Next } from 'koa';
import { HooksService } from './hooks.service';
import Router from '@koa/router';

// NOTE: GitHub sends no X-Request-Id: its delivery id is the request id, set first for every log
async function context(ctx: Context, next: Next): Promise<void> {
  const deliveryId: string = ctx.get(Headers.X_GITHUB_DELIVERY);

  if (deliveryId !== Common.EMPTY_STRING) {
    ctx.context[Headers.X_REQUEST_ID] = deliveryId;
    ctx.set(Headers.X_REQUEST_ID, deliveryId);
  }

  await next();
}

// NOTE: GitHub's form-encoded deliveries would parse but never match, so they fail loudly instead
async function json(ctx: Context, next: Next): Promise<void> {
  if (!ctx.is(Common.JSON_TYPE))
    throw new UnsupportedMediaTypeError('The body must be application/json');

  await next();
}

// NOTE: the body parser takes bodies up to the run report's limit; the hook takes less
async function limit(ctx: Context, next: Next): Promise<void> {
  const body: string = ctx.request.rawBody ?? Common.EMPTY_STRING;
  const size: number = Buffer.byteLength(body);

  if (size > GitHub.HOOK_BODY_LIMIT_BYTES) throw new PayloadTooLargeError('The body is over 5 MB');

  await next();
}

export function hooksRouter(orchestrator: TicketsOrchestrator): Middleware {
  const router: Router = new Router({ prefix: '/v1/hooks' });
  const hooksService: HooksService = new HooksService(orchestrator);
  const hooksController: HooksController = new HooksController(hooksService);

  // NOTE: the signature before validate, so unsigned junk is 401, not 400
  router.post('/github', context, limit, signature, json, validate, (ctx: Context): Promise<void> =>
    hooksController.receiveGitHub(ctx),
  );

  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
