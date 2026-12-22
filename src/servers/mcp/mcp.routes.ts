import { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { McpController } from './mcp.controller';
import { Mcp } from '../../helpers/constants';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

// NOTE: GET and DELETE are the protocol's session calls; there are no sessions, so the SDK answers them 405
export function mcpRouter(skills: SkillCatalog): Middleware {
  const router: Router = new Router();
  const mcpController: McpController = new McpController(skills);

  router.post(Mcp.PATH, (ctx: Context): Promise<void> => mcpController.serve(ctx));
  router.get(Mcp.PATH, (ctx: Context): Promise<void> => mcpController.serve(ctx));
  router.delete(Mcp.PATH, (ctx: Context): Promise<void> => mcpController.serve(ctx));

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
