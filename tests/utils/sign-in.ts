import { CreateMcpServerInput, McpServer } from '../../src/servers/mcp-servers/mcp-servers.types';
import { AiCredential } from '../../src/servers/ai-credentials/ai-credentials.types';
import { CreateTicketInput } from '../../src/servers/tickets/tickets.types';
import { CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import { Ticket } from '../../src/servers/tickets/tickets.types';
import { TokenAccess, CreatedToken } from '../../src/servers/tokens/tokens.types';
import { buildArtifactInput, buildTicketInput, buildAiToken } from './builders';
import { Role, User } from '../../src/servers/users/users.types';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { buildMcpServerInput } from './builders';
import HttpStatusCodes from 'http-status-codes';
import { FakePerson, OidcFake } from './oidc';
import { createServer, Server } from 'http';
import { randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import DB from './db';
import Koa from 'koa';

// NOTE: a person after their sign-in: `user` as their invite answered it, `headers` with their session
export interface SignedIn {
  person: FakePerson;
  user: User;
  headers: Record<string, string>;
}

// NOTE: as a client that is not a browser sends it: no cookie and no Origin
export function bearer(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'x-request-id': randomUUID(),
  };

  return headers;
}

// NOTE: serves a forge that has sign-in on, and does there what people do in a browser
export class SignInForge {
  readonly publicUrl: string = 'https://forge.example.com';
  // NOTE: its own in every run, so deleteUsers finds exactly the people of this run
  readonly domain: string = `${randomUUID()}.example.com`;
  // NOTE: the one person of ADMIN_EMAILS
  readonly admin: FakePerson = this.buildPerson({ email: `admin@${this.domain}` });
  readonly client: AxiosInstance = axios.create({ maxRedirects: 0, validateStatus: () => true });

  private readonly tickets: string[] = [];
  // NOTE: their keys, so stop() can delete the runs a deleted ticket leaves behind
  private readonly ticketKeys: string[] = [];
  private readonly artifacts: string[] = [];
  private readonly mcpServers: string[] = [];
  private adminHeaders: Record<string, string> = {};
  private server?: Server;

  constructor(private readonly provider: OidcFake) {}

  async start(app: Koa): Promise<void> {
    await this.serve(app);

    const response: AxiosResponse = await this.signIn(this.admin);

    this.adminHeaders = this.headersOf(response);
  }

  // NOTE: another app on the same database in place of the first, as after a restart; sessions stay
  async restart(app: Koa): Promise<void> {
    await this.close();
    await this.serve(app);
  }

  // NOTE: the tickets first: an artifact a ticket has cannot be deleted
  async stop(): Promise<void> {
    const headers: Record<string, string> = this.adminHeaders;

    for (const id of this.tickets) await this.client.delete(`v1/tickets/${id}`, { headers });

    for (const id of this.artifacts) await this.client.delete(`v1/artifacts/${id}`, { headers });

    await DB.deleteRuns(this.ticketKeys);
    await DB.deleteUsers(this.domain);
    await DB.close();
    await this.close();
  }

  emailOf(name: string): string {
    const email: string = `${name}-${randomUUID()}@${this.domain}`;

    return email;
  }

  buildPerson(overrides: Partial<FakePerson> = {}): FakePerson {
    const person: FakePerson = {
      sub: randomUUID(),
      email: this.emailOf('maya'),
      email_verified: true,
      name: 'Maya Levi',
      ...overrides,
    };

    return person;
  }

  // NOTE: the whole way through the browser: forge, the provider, and back
  async signIn(person: FakePerson): Promise<AxiosResponse> {
    this.provider.person = person;

    const login: AxiosResponse = await this.client.get('v1/auth/login');
    const authorized: AxiosResponse = await this.client.get(login.headers.location);
    const { origin, pathname, search }: URL = new URL(authorized.headers.location);
    const cookie: string = this.cookiesOf(login);

    expect(`${origin}${pathname}`).toBe(`${this.publicUrl}/api/v1/auth/callback`);

    const response: AxiosResponse = await this.client.get(`v1/auth/callback${search}`, {
      headers: { cookie },
    });

    return response;
  }

  async invite(email: string, role: Role): Promise<User> {
    const { status, data }: AxiosResponse<User> = await this.client.post(
      'v1/users',
      { email, role },
      { headers: this.adminHeaders },
    );

    expect(status).toBe(HttpStatusCodes.CREATED);

    return data;
  }

  async updateUser(userId: string, change: object): Promise<AxiosResponse<User>> {
    const response: AxiosResponse<User> = await this.client.patch(`v1/users/${userId}`, change, {
      headers: this.adminHeaders,
    });

    return response;
  }

  async getMe(headers: Record<string, string>): Promise<AxiosResponse> {
    const response: AxiosResponse = await this.client.get('v1/users/me', { headers });

    return response;
  }

  async signInWith(role: Role): Promise<SignedIn> {
    const person: FakePerson = this.buildPerson();
    const user: User = await this.invite(person.email, role);
    const response: AxiosResponse = await this.signIn(person);
    const signedIn: SignedIn = { person, user, headers: this.headersOf(response) };

    return signedIn;
  }

  async createTicket(
    input: CreateTicketInput,
    headers: Record<string, string> = this.adminHeaders,
  ): Promise<AxiosResponse<Ticket>> {
    const response: AxiosResponse<Ticket> = await this.client.post('v1/tickets', input, {
      headers,
    });

    if (this.isCreated(response.status)) {
      this.tickets.push(response.data.id);
      this.ticketKeys.push(response.data.key);
    }

    return response;
  }

  // NOTE: a person's own ticket on risk R1, whose plan run starts unless overrides say otherwise
  async createTicketOf(
    { headers }: SignedIn,
    overrides: Partial<CreateTicketInput> = {},
  ): Promise<Ticket> {
    const input: CreateTicketInput = {
      ...buildTicketInput(),
      risk: { level: 'R1' },
      ...overrides,
    };

    const { status, data }: AxiosResponse<Ticket> = await this.createTicket(input, headers);

    expect(status).toBe(HttpStatusCodes.CREATED);

    return data;
  }

  // NOTE: what a test made without the methods here, for stop() to delete
  track({ tickets = [], artifacts = [] }: { tickets?: string[]; artifacts?: string[] }): void {
    this.tickets.push(...tickets);
    this.artifacts.push(...artifacts);
  }

  async createToken(headers: Record<string, string>, access?: TokenAccess): Promise<CreatedToken> {
    const { status, data }: AxiosResponse<CreatedToken> = await this.client.post(
      'v1/users/me/tokens',
      { name: 'my laptop', access },
      { headers },
    );

    expect(status).toBe(HttpStatusCodes.CREATED);

    return data;
  }

  async saveAiPlan(
    headers: Record<string, string>,
    token: string = buildAiToken(),
  ): Promise<AxiosResponse<AiCredential>> {
    const response: AxiosResponse<AiCredential> = await this.client.put(
      'v1/users/me/ai-credentials/claude',
      { token },
      { headers },
    );

    return response;
  }

  async signInWithPlan(token?: string): Promise<SignedIn> {
    const person: SignedIn = await this.signInWith('approver');
    const { status }: AxiosResponse = await this.saveAiPlan(person.headers, token);

    expect(status).toBe(HttpStatusCodes.OK);

    return person;
  }

  async createMcpServer(
    overrides: Partial<CreateMcpServerInput> = {},
    headers: Record<string, string> = this.adminHeaders,
  ): Promise<AxiosResponse<McpServer>> {
    const input: CreateMcpServerInput = buildMcpServerInput(overrides);
    const response: AxiosResponse<McpServer> = await this.client.post('v1/mcp-servers', input, {
      headers,
    });

    if (this.isCreated(response.status)) this.mcpServers.push(response.data.id);

    return response;
  }

  async addMcpServer(overrides: Partial<CreateMcpServerInput> = {}): Promise<McpServer> {
    const { status, data }: AxiosResponse<McpServer> = await this.createMcpServer(overrides);

    expect(status).toBe(HttpStatusCodes.CREATED);

    return data;
  }

  async updateMcpServer(id: string, change: object): Promise<AxiosResponse<McpServer>> {
    const response: AxiosResponse<McpServer> = await this.client.patch(
      `v1/mcp-servers/${id}`,
      change,
      { headers: this.adminHeaders },
    );

    return response;
  }

  // NOTE: those this file created and did not remove itself; needs AI_CREDENTIALS_KEY
  async deleteMcpServers(): Promise<void> {
    const ids: string[] = this.mcpServers.splice(0);

    for (const id of ids)
      await this.client.delete(`v1/mcp-servers/${id}`, { headers: this.adminHeaders });
  }

  async createArtifact(): Promise<Artifact> {
    const input: CreateArtifactInput = buildArtifactInput();
    const { data }: AxiosResponse<Artifact> = await this.postArtifact(input, this.adminHeaders);

    return data;
  }

  async postArtifact(
    input: CreateArtifactInput,
    headers: Record<string, string>,
  ): Promise<AxiosResponse<Artifact>> {
    const response: AxiosResponse<Artifact> = await this.client.post('v1/artifacts', input, {
      headers,
    });

    if (this.isCreated(response.status)) this.artifacts.push(response.data.id);

    return response;
  }

  async attachArtifact(ticketId: string, id: string): Promise<void> {
    const headers: Record<string, string> = this.adminHeaders;

    await this.client.post(`v1/tickets/${ticketId}/artifacts`, { id }, { headers });
  }

  // NOTE: the name=value pairs a browser sends back, from the cookies an answer sets
  cookiesOf({ headers }: AxiosResponse): string {
    const set: string[] = headers['set-cookie'] ?? [];
    const cookies: string = set.map((cookie) => cookie.split(';')[0]).join('; ');

    return cookies;
  }

  // NOTE: what a page of the UI sends with the cookies of this answer
  headersOf(response: AxiosResponse): Record<string, string> {
    const cookie: string = this.cookiesOf(response);
    const headers: Record<string, string> = {
      cookie,
      origin: this.publicUrl,
      'x-request-id': randomUUID(),
    };

    return headers;
  }

  private async serve(app: Koa): Promise<void> {
    const server: Server = createServer((req, res) => void app.callback()(req, res));

    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, resolve));

    const { port } = server.address() as AddressInfo;

    this.client.defaults.baseURL = `http://localhost:${port}`;
  }

  private async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  private isCreated(status: number): boolean {
    const created: boolean = status === HttpStatusCodes.CREATED;

    return created;
  }
}
