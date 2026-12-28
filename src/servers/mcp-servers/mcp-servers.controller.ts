import { updateMcpServerSchema, UpdateMcpServerInput } from './mcp-servers.types';
import { createMcpServerSchema, CreateMcpServerInput } from './mcp-servers.types';
import { mcpServerIdSchema, McpServerIdInput } from './mcp-servers.types';
import { McpServersService } from './mcp-servers.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class McpServersController {
  constructor(private readonly mcpServersService: McpServersService) {}

  async listMcpServers(ctx: Context): Promise<void> {
    ctx.body = await this.mcpServersService.list(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async createMcpServer(ctx: Context): Promise<void> {
    const input: CreateMcpServerInput = createMcpServerSchema.parse(ctx.request.body);

    ctx.body = await this.mcpServersService.create(ctx, input);
    ctx.status = HttpStatusCodes.CREATED;
  }

  async updateMcpServer(ctx: Context): Promise<void> {
    const params: McpServerIdInput = mcpServerIdSchema.parse(ctx.params);
    const input: UpdateMcpServerInput = updateMcpServerSchema.parse(ctx.request.body);

    ctx.body = await this.mcpServersService.update(ctx, params, input);
    ctx.status = HttpStatusCodes.OK;
  }

  async deleteMcpServer(ctx: Context): Promise<void> {
    const params: McpServerIdInput = mcpServerIdSchema.parse(ctx.params);

    await this.mcpServersService.remove(ctx, params);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }
}
