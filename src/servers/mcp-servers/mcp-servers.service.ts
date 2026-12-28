import { BadRequestError, ConflictError, NotFoundError } from '../../helpers/errors';
import { SecretBinding, hasSecretsKey, createRunCode } from '../../helpers/secrets';
import { isUniqueViolation } from '../../integrations/postgres/postgres.errors';
import { McpServerRow } from '../../integrations/postgres/postgres.types';
import { sealSecret, openSecret, isRunCode } from '../../helpers/secrets';
import { McpServers, Headers, Common } from '../../helpers/constants';
import { RequestContext } from '../../middlewares/context';
import { isHttps, toLogin } from '../../helpers/utils';
import { McpServersModel } from './mcp-servers.model';
import { logger } from '../../helpers/logger';
import * as Types from './mcp-servers.types';
import { randomUUID } from 'crypto';
import { Context } from 'koa';

export class McpServersService {
  constructor(private readonly mcpServersModel: McpServersModel) {}

  // NOTE: also with AUTH_DISABLED, unlike AI plans, as a server belongs to no person
  isOn(): boolean {
    const isEnabled: boolean = hasSecretsKey();

    return isEnabled;
  }

  async list(ctx: Context): Promise<Types.McpServerList> {
    this.assertKey();

    const rows: McpServerRow[] = await this.mcpServersModel.list();
    const data: Types.McpServer[] = rows.map((row) => this.toMcpServer(ctx.context, row));
    const list: Types.McpServerList = { metadata: { total: data.length }, data };

    return list;
  }

  async create(ctx: Context, input: Types.CreateMcpServerInput): Promise<Types.McpServer> {
    this.assertKey();

    const { name }: Types.CreateMcpServerInput = input;
    const row: McpServerRow = this.toNewRow(input);
    const saved: McpServerRow = await this.saveNamed(name, () => this.mcpServersModel.create(row));
    const server: Types.McpServer = this.toMcpServer(ctx.context, saved);

    logger.info({ context: ctx.context, name }, 'Added an MCP server');

    return server;
  }

  async update(
    ctx: Context,
    { id }: Types.McpServerIdInput,
    input: Types.UpdateMcpServerInput,
  ): Promise<Types.McpServer> {
    this.assertKey();

    const saved: McpServerRow = await this.mcpServersModel.transaction((model) =>
      this.applyUpdate(model, id, input),
    );

    const server: Types.McpServer = this.toMcpServer(ctx.context, saved);

    logger.info({ context: ctx.context, name: server.name }, 'Changed an MCP server');

    return server;
  }

  async remove(ctx: Context, { id }: Types.McpServerIdInput): Promise<void> {
    this.assertKey();

    const removed: McpServerRow | undefined = await this.mcpServersModel.delete(id);

    if (!removed) throw this.notFound(id);

    logger.info({ context: ctx.context, name: removed.name }, 'Removed an MCP server');
  }

  // NOTE: read from the table each time, so a change applies from the next run
  async listForRun(
    context: RequestContext,
    organization: string,
    station: string,
  ): Promise<Types.RunMcpServers> {
    const rows: McpServerRow[] = await this.mcpServersModel.listForRun(organization, station);
    const servers: Types.RunMcpServer[] = [];
    const unavailable: Types.UnavailableMcpServer[] = [];

    for (const row of rows) {
      const token: string | undefined = this.openToken(context, row);

      if (token) {
        const server: Types.RunMcpServer = this.toRunMcpServer(row, token);

        servers.push(server);
      } else unavailable.push({ name: row.name, reason: McpServers.UNREADABLE });
    }

    const given: string[] = servers.map(({ name }) => name);
    const missing: string[] = unavailable.map(({ name }) => name);

    logger.info({ context, servers: given, unavailable: missing }, 'Gave a run its MCP servers');

    return { servers, unavailable };
  }

  // NOTE: proves to forge that a pod works on this run; a run_code does not, as its purpose is another
  createCode(runId: string): string {
    const code: string = createRunCode(McpServers.CODE_PURPOSE, runId);

    return code;
  }

  isCode(runId: string, code: string): boolean {
    const isSame: boolean = isRunCode(McpServers.CODE_PURPOSE, runId, code);

    return isSame;
  }

  private toNewRow(input: Types.CreateMcpServerInput): McpServerRow {
    const { token, auth_header, organizations = [], ...plain }: Types.CreateMcpServerInput = input;
    const { enabled = true, all_organizations = false }: typeof plain = plain;
    const { url, auth_type }: typeof plain = plain;

    this.assertUrl(url);

    const id: string = randomUUID();
    const now: number = Date.now();
    const header: string | null = this.toAuthHeader({ auth_type, auth_header });
    const logins: string[] = this.toLogins(organizations);
    const sealed: Types.SealedMcpToken = this.sealToken(id, token, now);
    const row: McpServerRow = {
      ...plain,
      ...sealed,
      id,
      auth_header: header,
      enabled,
      all_organizations,
      organizations: logins,
      created: now,
      modified: now,
    };

    return row;
  }

  // NOTE: checks the values as the edit leaves them, under the row's lock
  private async applyUpdate(
    model: McpServersModel,
    id: string,
    input: Types.UpdateMcpServerInput,
  ): Promise<McpServerRow> {
    const current: McpServerRow | undefined = await model.getByIdForUpdate(id);

    if (!current) throw this.notFound(id);

    const { token, auth_header, organizations, ...plain }: Types.UpdateMcpServerInput = input;
    const { name, url, auth_type }: McpServerRow = { ...current, ...plain };

    this.assertUrl(url);

    const now: number = Date.now();
    const header: string | null = this.toAuthHeader(
      { auth_type, auth_header },
      current.auth_header,
    );

    const change: Types.McpServerChange = {
      ...plain,
      auth_header: header,
      ...(organizations && { organizations: this.toLogins(organizations) }),
      ...(token && this.sealToken(id, token, now)),
      modified: now,
    };

    const saved: McpServerRow = await this.saveNamed(name, () => model.update(id, change));

    return saved;
  }

  // NOTE: the database decides, so two saves of one name at once cannot both pass
  private async saveNamed(name: string, save: () => Promise<McpServerRow>): Promise<McpServerRow> {
    try {
      const saved: McpServerRow = await save();

      return saved;
    } catch (err: unknown) {
      const isTaken: boolean = isUniqueViolation(err);

      if (isTaken) throw new ConflictError(`An MCP server named '${name}' already exists`);

      throw err;
    }
  }

  private toMcpServer(context: RequestContext, row: McpServerRow): Types.McpServer {
    const { secret: _secret, auth_header, ...plain }: McpServerRow = row;
    const { token_saved, created, modified }: McpServerRow = row;
    const token: string | undefined = this.openToken(context, row);
    const isReadable: boolean = Boolean(token);
    const server: Types.McpServer = Types.mcpServerSchema.parse({
      ...plain,
      ...(auth_header && { auth_header }),
      // NOTE: always for now, as no server is saved without a token
      token_set: true,
      token_readable: isReadable,
      token_saved: new Date(token_saved).toISOString(),
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return server;
  }

  private toRunMcpServer(row: McpServerRow, token: string): Types.RunMcpServer {
    const { name, url, auth_type, auth_header }: McpServerRow = row;
    const server: Types.RunMcpServer = {
      name,
      url,
      header: auth_header ?? Headers.AUTHORIZATION,
      prefix: McpServers.TOKEN_PREFIXES[auth_type],
      token,
    };

    return server;
  }

  private sealToken(id: string, sent: string, now: number): Types.SealedMcpToken {
    const token: string = sent.replace(McpServers.TYPED_SCHEME, Common.EMPTY_STRING);

    // NOTE: never repeats what was sent
    if (!McpServers.TOKEN.test(token))
      throw new BadRequestError(
        'token must be 8 to 4096 visible ASCII characters, without spaces or line breaks',
      );

    const binding: SecretBinding = this.toBinding(id);
    const secret: string = sealSecret(binding, token);

    return { secret, token_saved: now };
  }

  // NOTE: undefined when it cannot be read: another key encrypted it, or it was copied from another server
  private openToken(
    context: RequestContext,
    { id, name, secret }: McpServerRow,
  ): string | undefined {
    try {
      const binding: SecretBinding = this.toBinding(id);
      const token: string = openSecret(binding, secret);

      return token;
    } catch (err: unknown) {
      logger.warn({ err, context, name }, 'Could not read the token of an MCP server');

      return undefined;
    }
  }

  // NOTE: the id and not the name, so a renamed server keeps its token
  private toBinding(id: string): SecretBinding {
    const owner: string = `${McpServers.OWNER_PREFIX}${id}`;
    const binding: SecretBinding = { purpose: McpServers.SECRET_PURPOSE, owner };

    return binding;
  }

  // NOTE: what swagger.yaml's pattern cannot tell; the answer leaves the URL out, as it may hold a password
  private assertUrl(url: string): void {
    const parsed: URL | null = URL.parse(url);
    const isAllowed: boolean = Boolean(
      parsed && isHttps(parsed.protocol) && !parsed.username && !parsed.password,
    );

    if (!isAllowed)
      throw new BadRequestError(
        'url must be an https address without a user, a password or a fragment',
      );
  }

  // NOTE: the header to save: an edit that sends none keeps the saved one, and bearer has none
  private toAuthHeader(
    { auth_type, auth_header }: Types.SentAuth,
    saved: string | null = null,
  ): string | null {
    switch (auth_type) {
      case 'bearer': {
        if (auth_header)
          throw new BadRequestError('auth_header is only for a server whose auth_type is header');

        return null;
      }
      case 'header': {
        const header: string | null = auth_header ?? saved;

        if (!header) throw new BadRequestError('auth_header is required when auth_type is header');

        this.assertHeader(header);

        return header;
      }
      default: {
        const unhandled: never = auth_type;

        return unhandled;
      }
    }
  }

  private assertHeader(header: string): void {
    const name: string = header.toLowerCase();

    if (McpServers.REFUSED_HEADERS.includes(name))
      throw new BadRequestError(
        `auth_header cannot be ${header}: it belongs to the connection or the MCP protocol`,
      );
  }

  private toLogins(organizations: string[]): string[] {
    const lowered: string[] = organizations.map(toLogin);
    const logins: string[] = [...new Set(lowered)];

    return logins;
  }

  private assertKey(): void {
    if (!this.isOn())
      throw new ConflictError('Forge has no MCP servers: AI_CREDENTIALS_KEY is not set');
  }

  private notFound(id: string): NotFoundError {
    const error: NotFoundError = new NotFoundError(`MCP server '${id}' does not exist`);

    return error;
  }
}
