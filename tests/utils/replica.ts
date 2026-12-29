import { AiCredentialsService } from '../../src/servers/ai-credentials/ai-credentials.service';
import { AiCredentialsModel } from '../../src/servers/ai-credentials/ai-credentials.model';
import { McpServersService } from '../../src/servers/mcp-servers/mcp-servers.service';
import { McpServersModel } from '../../src/servers/mcp-servers/mcp-servers.model';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { Postgres } from '../../src/integrations/postgres/postgres.types';
import { ModelsService } from '../../src/servers/models/models.service';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { GitHubApps } from '../../src/integrations/github/github.apps';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { ModelsModel } from '../../src/servers/models/models.model';
import { BudgetModel } from '../../src/servers/budget/budget.model';
import { LlmClient } from '../../src/integrations/llm/llm.client';
import { drizzle } from 'drizzle-orm/node-postgres';
import { buildPipeline } from './builders';
import { vi } from 'vitest';
import { Pool } from 'pg';

// NOTE: another replica of forge on the real database and the fake GitHub; it sends nothing to Kafka
export function buildReplica(pool: Pool): TicketsService {
  const db: Postgres = drizzle(pool);
  const pipeline: Pipeline = buildPipeline();
  const producer: Pick<KafkaProducer, 'send'> = { send: vi.fn() };
  const replica: TicketsService = new TicketsService(
    new TicketsModel(db),
    new ArtifactsModel(db),
    producer as KafkaProducer,
    GitHubApps.load(),
    pipeline,
    new BudgetService(new BudgetModel(db)),
    new AiCredentialsService(new AiCredentialsModel(db)),
    new McpServersService(new McpServersModel(db)),
    new ModelsService(new ModelsModel(db), new LlmClient(), pipeline),
  );

  return replica;
}
