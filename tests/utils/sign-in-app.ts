import { AiCredentialsService } from '../../src/servers/ai-credentials/ai-credentials.service';
import { AiCredentialsModel } from '../../src/servers/ai-credentials/ai-credentials.model';
import { McpServersService } from '../../src/servers/mcp-servers/mcp-servers.service';
import { StationRequested, Ticket } from '../../src/servers/tickets/tickets.types';
import { createOauthProvider } from '../../src/integrations/oauth/oauth.provider';
import { McpServersModel } from '../../src/servers/mcp-servers/mcp-servers.model';
import { AuthService } from '../../src/servers/auth/auth.service';
import { AuthModel } from '../../src/servers/auth/auth.model';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { BudgetModel } from '../../src/servers/budget/budget.model';
import { StatsService } from '../../src/servers/stats/stats.service';
import { StatsModel } from '../../src/servers/stats/stats.model';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { TokensService } from '../../src/servers/tokens/tokens.service';
import { OauthService } from '../../src/servers/oauth/oauth.service';
import { TokensModel } from '../../src/servers/tokens/tokens.model';
import { OauthModel } from '../../src/servers/oauth/oauth.model';
import { UsersModel } from '../../src/servers/users/users.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { GitHubApps } from '../../src/integrations/github/github.apps';
import { buildGitHubApps, ORGANIZATION } from './builders';
import { Postgres } from '../../src/integrations/postgres/postgres.types';
import { ModelsService } from '../../src/servers/models/models.service';
import { OidcClient } from '../../src/integrations/oidc/oidc.client';
import { ModelsModel } from '../../src/servers/models/models.model';
import { LlmClient } from '../../src/integrations/llm/llm.client';
import { drizzle } from 'drizzle-orm/node-postgres';
import { hasGateway, isPolled } from '../../src/helpers/setup';
import { createApplication } from '../../src/app';
import { SignInForge, SignedIn } from './sign-in';
import { Mocked, vi } from 'vitest';
import { OidcFake } from './oidc';
import { Pool } from 'pg';
import Koa from 'koa';

// NOTE: what a forge with sign-in reads from its env; the test files put it in their mock of env.ts
export async function signInSettings(
  provider: OidcFake,
  forge: SignInForge,
): Promise<Record<string, unknown>> {
  const settings: Record<string, unknown> = {
    PUBLIC_URL: forge.publicUrl,
    OIDC_ISSUER_URL: await provider.start(),
    OIDC_CLIENT_ID: provider.clientId,
    OIDC_CLIENT_SECRET: 'secret',
    ADMIN_EMAILS: [forge.admin.email],
    AUTH_DISABLED: false,
    // NOTE: the organization a ticket saved without one reads as
    GITHUB_ORG: ORGANIZATION,
  };

  return settings;
}

// NOTE: the app, with what a test needs next to its API: the messages forge would send, and the sweep
export interface SignInServices {
  app: Koa;
  producer: Mocked<Pick<KafkaProducer, 'send'>>;
  ticketsService: TicketsService;
}

export async function buildSignInApp(pool: Pool, pipeline: Pipeline): Promise<Koa> {
  const { app }: SignInServices = await buildSignInServices(pool, pipeline);

  return app;
}

// NOTE: forge on the real database, with nothing sent to Kafka or GitHub
export async function buildSignInServices(
  pool: Pool,
  pipeline: Pipeline,
  organizations?: string[],
): Promise<SignInServices> {
  const db: Postgres = drizzle(pool);
  const usersModel: UsersModel = new UsersModel(db);
  const oauthModel: OauthModel = new OauthModel(db);
  const ticketsModel: TicketsModel = new TicketsModel(db);
  const artifactsModel: ArtifactsModel = new ArtifactsModel(db);
  const producer: SignInServices['producer'] = { send: vi.fn() };
  // NOTE: as index.ts does, forge has no producer while the controller asks for its runs
  const sender: KafkaProducer | undefined = isPolled()
    ? undefined
    : (producer as unknown as KafkaProducer);

  const budgetService: BudgetService = new BudgetService(new BudgetModel(db));
  const aiCredentialsService: AiCredentialsService = new AiCredentialsService(
    new AiCredentialsModel(db),
  );

  const mcpServersService: McpServersService = new McpServersService(new McpServersModel(db));
  const github: GitHubApps = buildGitHubApps(organizations);

  const modelsService: ModelsService = new ModelsService(
    new ModelsModel(db),
    hasGateway() ? new LlmClient() : undefined,
    pipeline,
  );

  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    artifactsModel,
    sender,
    github,
    pipeline,
    budgetService,
    aiCredentialsService,
    mcpServersService,
    modelsService,
  );

  const authService: AuthService = new AuthService(new AuthModel(db), usersModel, new OidcClient());

  const app: Koa = await createApplication(
    ticketsModel,
    ticketsService,
    artifactsModel,
    modelsService,
    budgetService,
    new StatsService(new StatsModel(db)),
    usersModel,
    authService,
    new TokensService(new TokensModel(db), oauthModel),
    aiCredentialsService,
    mcpServersService,
    github,
    new OauthService(createOauthProvider(oauthModel, usersModel), oauthModel, authService),
  );

  const services: SignInServices = { app, producer, ticketsService };

  return services;
}

// NOTE: what it takes to request a run: whose ticket it is, and where its message goes
export interface RunSource {
  forge: SignInForge;
  producer: SignInServices['producer'];
  person: SignedIn;
}

// NOTE: the texts of the station.requested messages forge sent for a ticket, in order
export function textsOf({ producer }: RunSource, ticketId: string): string[] {
  const texts: string[] = producer.send.mock.calls
    .flatMap(([{ messages }]) => messages)
    .map(({ value }) => String(value))
    .filter((text) => text.includes(ticketId));

  return texts;
}

export function latestOf(source: RunSource, { id }: Ticket): StationRequested {
  const texts: string[] = textsOf(source, id);
  const latest: StationRequested = JSON.parse(texts[texts.length - 1]);

  return latest;
}

// NOTE: a ticket whose plan run is requested, as its message has it
export async function requestRun(
  source: RunSource,
  organization: string = ORGANIZATION,
): Promise<StationRequested> {
  const { forge, person }: RunSource = source;
  const ticket: Ticket = await forge.createTicketOf(person, {
    organization,
    repositories: [`${organization}/forge`],
  });

  const message: StationRequested = latestOf(source, ticket);

  return message;
}
