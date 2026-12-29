import { McpServersController } from './mcp-servers.controller';
import { McpServersService } from './mcp-servers.service';
import { validate } from '../../middlewares/swagger';
import { json } from '../../middlewares/json-body';
import { allow } from '../../middlewares/allow';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function mcpServersRouter(mcpServersService: McpServersService): Middleware {
  const router: Router = new Router({ prefix: '/v1/mcp-servers' });
  const controller: McpServersController = new McpServersController(mcpServersService);

  router.get('/', allow('mcp-servers:manage'), validate, (ctx: Context): Promise<void> =>
    controller.listMcpServers(ctx),
  );

  // NOTE: JSON only: a form's text becomes a field name, which the refusal of an unknown field repeats, token and all
  router.post('/', allow('mcp-servers:manage'), json, validate, (ctx: Context): Promise<void> =>
    controller.createMcpServer(ctx),
  );

  router.patch('/:id', allow('mcp-servers:manage'), json, validate, (ctx: Context): Promise<void> =>
    controller.updateMcpServer(ctx),
  );

  router.delete('/:id', allow('mcp-servers:manage'), validate, (ctx: Context): Promise<void> =>
    controller.deleteMcpServer(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
