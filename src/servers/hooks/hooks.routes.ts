import { TicketsOrchestrator } from '../tickets/tickets.orchestrator';
import { json, limit } from '../../middlewares/github-body';
import { Common, Headers } from '../../helpers/constants';
import { signature } from '../../middlewares/signature';
import { validate } from '../../middlewares/swagger';
import { HooksController } from './hooks.controller';
import { Context, Middleware, Next } from 'koa';
import { HooksService } from './hooks.service';
import Router from '@koa/router';

// NOTE: GitHub sends no X-Request-Id: its delivery id is the request id, set first for every log
async function context(ctx: Context, next: Next): Promise<void> {
  const deliveryId: string = ctx.get(Headers.X_GITHUB_DELIVERY);

  if (isSent(deliveryId)) {
    ctx.context[Headers.X_REQUEST_ID] = deliveryId;
    ctx.set(Headers.X_REQUEST_ID, deliveryId);
  }

  await next();
}

function isSent(header: string): boolean {
  const sent: boolean = header !== Common.EMPTY_STRING;

  return sent;
}

export function hooksRouter(orchestrator: TicketsOrchestrator): Middleware {
  const router: Router = new Router({ prefix: '/v1/hooks' });
  const hooksService: HooksService = new HooksService(orchestrator);
  const hooksController: HooksController = new HooksController(hooksService);

  // NOTE: size, then signature, then JSON, then validate: unsigned junk is 401, not 400
  router.post('/github', context, limit, signature, json, validate, (ctx: Context): Promise<void> =>
    hooksController.receiveGitHub(ctx),
  );

  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
