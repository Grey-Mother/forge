import { AiCredentialsService } from '../../src/servers/ai-credentials/ai-credentials.service';
import { AiCredentialsModel } from '../../src/servers/ai-credentials/ai-credentials.model';
import { AuthService } from '../../src/servers/auth/auth.service';
import { AuthModel } from '../../src/servers/auth/auth.model';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { BudgetModel } from '../../src/servers/budget/budget.model';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { TokensService } from '../../src/servers/tokens/tokens.service';
import { TokensModel } from '../../src/servers/tokens/tokens.model';
import { UsersModel } from '../../src/servers/users/users.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { GitHubApps } from '../../src/integrations/github/github.apps';
import { buildGitHubApps, ORGANIZATION } from './builders';
import { Postgres } from '../../src/integrations/postgres/postgres.types';
import { OidcClient } from '../../src/integrations/oidc/oidc.client';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createApplication } from '../../src/app';
import { SignInForge } from './sign-in';
import { OidcFake } from './oidc';
import { vi } from 'vitest';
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

// NOTE: forge on the real database, with nothing sent to Kafka or GitHub
export async function buildSignInApp(pool: Pool, pipeline: Pipeline): Promise<Koa> {
  const db: Postgres = drizzle(pool);
  const usersModel: UsersModel = new UsersModel(db);
  const ticketsModel: TicketsModel = new TicketsModel(db);
  const artifactsModel: ArtifactsModel = new ArtifactsModel(db);
  const producer = { publish: vi.fn(), send: vi.fn() } as unknown as KafkaProducer;
  const budgetService: BudgetService = new BudgetService(new BudgetModel(db));
  const pipelineService: PipelineService = new PipelineService();
  const github: GitHubApps = buildGitHubApps();

  await pipelineService.load('chart/forge/pipeline.yaml');

  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    artifactsModel,
    producer,
    github,
    pipeline,
    budgetService,
  );

  const authService: AuthService = new AuthService(new AuthModel(db), usersModel, new OidcClient());

  const app: Koa = await createApplication(
    ticketsModel,
    ticketsService,
    artifactsModel,
    pipelineService,
    budgetService,
    usersModel,
    authService,
    new TokensService(new TokensModel(db)),
    new AiCredentialsService(new AiCredentialsModel(db)),
    github,
  );

  return app;
}
