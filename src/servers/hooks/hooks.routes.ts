import { TicketsService } from '../tickets/tickets.service';
import { Headers, Common } from '../../helpers/constants';
import { signature } from '../../middlewares/signature';
import { json } from '../../middlewares/github-body';
import { validate } from '../../middlewares/swagger';
import { HooksController } from './hooks.controller';
import { Middleware, Context, Next } from 'koa';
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

export function hooksRouter(ticketsService: TicketsService): Middleware {
  const router: Router = new Router({ prefix: '/v1/hooks' });
  const hooksService: HooksService = new HooksService(ticketsService);
  const hooksController: HooksController = new HooksController(hooksService);

  // NOTE: signature, then JSON, then validate: unsigned junk is 401, not 400
  router.post('/github', context, signature, json, validate, (ctx: Context): Promise<void> =>
    hooksController.receiveGitHub(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
