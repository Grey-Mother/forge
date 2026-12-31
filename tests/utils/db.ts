import { tickets, webhookDeliveries } from '../../src/integrations/postgres/postgres.definitions';
import { GateRow, Postgres, RunRow } from '../../src/integrations/postgres/postgres.types';
import { gates, pullRequests } from '../../src/integrations/postgres/postgres.definitions';
import { apiTokens, sessions, users } from '../../src/integrations/postgres/postgres.definitions';
import { aiCredentials, mcpServers } from '../../src/integrations/postgres/postgres.definitions';
import { runEvents, runs } from '../../src/integrations/postgres/postgres.definitions';
import { oauthRecords } from '../../src/integrations/postgres/postgres.definitions';
import { PullRequestKey, GateKind } from '../../src/servers/tickets/tickets.types';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { TicketRow } from '../../src/integrations/postgres/postgres.types';
import { OauthRow } from '../../src/integrations/postgres/postgres.types';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { and, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PullRequestRef } from './pipeline';
import { Pool, PoolClient } from 'pg';
import { randomUUID } from 'crypto';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

// NOTE: the key prefix of a ticket copyTicketWithoutRank inserts, so a test can tell it apart
export const OLD_KEY_PREFIX: string = 'OLD';

type PartColumns = Pick<TicketRow, 'parent_id' | 'part_number'> &
  Partial<Pick<TicketRow, 'start_by_hand'>>;

// NOTE: direct access to forge's Postgres, only for what no API can do; each method says what
class DB {
  private readonly pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  private readonly db: Postgres = drizzle(this.pool);

  // NOTE: moves a run's `created` and/or `modified` (when it last moved, e.g. started) `ms` back
  async backdateRun(
    runId: string,
    ms: number,
    columns: ('created' | 'modified')[] = ['created', 'modified'],
  ): Promise<void> {
    const changes = Object.fromEntries(
      columns.map((column) => [column, sql`${runs[column]} - ${ms}`]),
    );

    await this.db.update(runs).set(changes).where(eq(runs.id, runId));
  }

  // NOTE: moves a ticket's `modified`, when it last moved, `ms` back, as if it had waited that long
  async backdateTicket(ticketId: string, ms: number): Promise<void> {
    await this.db
      .update(tickets)
      .set({ modified: sql`${tickets.modified} - ${ms}` })
      .where(eq(tickets.id, ticketId));
  }

  // NOTE: ends a ticket and leaves its run requested, which no API does: it ends at a merge on GitHub
  async finishTicket(ticketId: string): Promise<void> {
    await this.db.update(tickets).set({ status: 'done' }).where(eq(tickets.id, ticketId));
  }

  // NOTE: leaves a ticket waiting with no gate, as forge did after a refused review before GM-64
  async deleteOpenGate(ticketId: string): Promise<void> {
    await this.db.delete(gates).where(and(eq(gates.ticket_id, ticketId), eq(gates.status, 'open')));
  }

  // NOTE: no API writes a ticket's pipeline copy: forge stamps it at submit, and when it leaves the backlog
  async setTicketPipeline(ticketId: string, pipeline: Pipeline): Promise<void> {
    await this.db.update(tickets).set({ pipeline }).where(eq(tickets.id, ticketId));
  }

  // NOTE: ends a run without the orchestrator, as if forge stopped right after it committed it
  async succeedRun(runId: string): Promise<void> {
    await this.db.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, runId));
  }

  // NOTE: inserts a copy of a ticket without a rank, as a pod older than the rank default does; answers its id
  async copyTicketWithoutRank(ticketId: string): Promise<string> {
    const id: string = randomUUID();
    const columns: string =
      'title, description, type, status, origin, risk_level, risk_reason, repositories, tags, ' +
      'priority, dod, project_id, pipeline_id, user_id, station, auto_approve, pipeline, ' +
      'created, modified';

    await this.pool.query(
      `INSERT INTO tickets (id, key, ${columns}) ` +
        `SELECT $1, $3 || '-' || nextval('tickets_key_seq'), ${columns} FROM tickets WHERE id = $2`,
      [id, ticketId, OLD_KEY_PREFIX],
    );

    return id;
  }

  // NOTE: makes a ticket a task of an epic, as no API does yet
  async setPart(ticketId: string, part: PartColumns): Promise<void> {
    await this.db.update(tickets).set(part).where(eq(tickets.id, ticketId));
  }

  async deleteDeliveries(deliveryIds: string[]): Promise<void> {
    await this.db
      .delete(webhookDeliveries)
      .where(inArray(webhookDeliveries.delivery_id, deliveryIds));
  }

  // NOTE: with its output and reason; it stays after its ticket is deleted
  async getRun(runId: string): Promise<RunRow> {
    const [row]: RunRow[] = await this.db.select().from(runs).where(eq(runs.id, runId));

    return row;
  }

  async listRuns(ticketId: string): Promise<RunRow[]> {
    const rows: RunRow[] = await this.db.select().from(runs).where(eq(runs.ticket_id, ticketId));

    return rows;
  }

  // NOTE: moves when a run finished, as no API ends a run in another month
  async setRunFinished(runId: string, finished: number): Promise<void> {
    await this.db.update(runs).set({ finished }).where(eq(runs.id, runId));
  }

  // NOTE: when a run worked, and why it ended, as no API takes a time
  async setRunTimes(
    runId: string,
    times: { started: number; finished: number; reason?: string },
  ): Promise<void> {
    await this.db.update(runs).set(times).where(eq(runs.id, runId));
  }

  // NOTE: makes the ticket's gates wait `ms` for their decision
  async setGateWaits(ticketId: string, ms: number): Promise<void> {
    await this.db
      .update(gates)
      .set({ decided: sql`${gates.created} + ${ms}` })
      .where(eq(gates.ticket_id, ticketId));
  }

  // NOTE: a deleted ticket keeps its runs (GM-034) and no API deletes one, so tests delete them here
  async deleteRuns(ticketKeys: string[]): Promise<void> {
    await this.db
      .delete(runs)
      .where(and(inArray(runs.ticket_key, ticketKeys), isNull(runs.ticket_id)));
  }

  // NOTE: also of a run whose ticket is deleted, which no API reads
  async countRunEvents(runId: string): Promise<number> {
    const count: number = await this.db.$count(runEvents, eq(runEvents.run_id, runId));

    return count;
  }

  async listGates(ticketId: string): Promise<GateRow[]> {
    const rows: GateRow[] = await this.db.select().from(gates).where(eq(gates.ticket_id, ticketId));

    return rows;
  }

  // NOTE: a gate the orchestrator would never open, to check what the database itself refuses
  async insertOpenGate(ticketId: string, kind: GateKind): Promise<void> {
    const now: number = Date.now();

    await this.db.insert(gates).values({
      id: randomUUID(),
      ticket_id: ticketId,
      kind,
      status: 'open',
      created: now,
      modified: now,
    });
  }

  // NOTE: by the repository as reported, in any letters; forge stores it lower-cased
  async getPullRequest({
    repository,
    number,
  }: PullRequestRef): Promise<PullRequestRow | undefined> {
    const stored: string = repository.toLowerCase();
    const [row]: PullRequestRow[] = await this.db
      .select()
      .from(pullRequests)
      .where(and(eq(pullRequests.repository, stored), eq(pullRequests.number, number)));

    return row;
  }

  // NOTE: pins a commit as a review on GitHub does; no API leaves one pinned before its merge, as a crash does
  async setApproved({ repository, number }: PullRequestRef, sha: string): Promise<void> {
    await this.db
      .update(pullRequests)
      .set({ approved_sha: sha })
      .where(
        and(eq(pullRequests.repository, repository.toLowerCase()), eq(pullRequests.number, number)),
      );
  }

  // NOTE: approves the ticket's open gate for these pull requests and merges none, as a crash right after the commit
  async approveGate(ticketId: string, pull_requests: PullRequestKey[]): Promise<void> {
    const now: number = Date.now();

    await this.db
      .update(gates)
      .set({ status: 'approved', decided: now, decided_by: 'approver', pull_requests })
      .where(and(eq(gates.ticket_id, ticketId), eq(gates.status, 'open')));

    await this.db.update(tickets).set({ status: 'in_progress' }).where(eq(tickets.id, ticketId));
  }

  // NOTE: holds the ticket's row lock, as a slow transaction would, until unlock is called
  async lockTicket(ticketId: string): Promise<() => Promise<void>> {
    const client: PoolClient = await this.pool.connect();

    await client.query('BEGIN');
    await client.query('SELECT id FROM tickets WHERE id = $1 FOR UPDATE', [ticketId]);

    const unlock: () => Promise<void> = async (): Promise<void> => {
      await client.query('COMMIT');
      client.release();
    };

    return unlock;
  }

  // NOTE: a removal that has not committed yet, which no API call can time; answers what commits it
  async startRemoval(userId: string): Promise<() => Promise<void>> {
    const client: PoolClient = await this.pool.connect();

    await client.query('BEGIN');
    await client.query("UPDATE users SET status = 'disabled' WHERE id = $1", [userId]);

    const commit: () => Promise<void> = async (): Promise<void> => {
      await client.query('COMMIT');
      client.release();
    };

    return commit;
  }

  // NOTE: a session lasts a day and no API shortens it
  async expireSessions(userId: string): Promise<void> {
    const expires: number = Date.now() - 1;

    await this.db.update(sessions).set({ expires }).where(eq(sessions.user_id, userId));
  }

  // NOTE: as expireSessions, for personal tokens
  async expireTokens(userId: string): Promise<void> {
    const expires: number = Date.now() - 1;

    await this.db.update(apiTokens).set({ expires }).where(eq(apiTokens.user_id, userId));
  }

  // NOTE: what forge stores of the sessions, which no API shows
  async listSessionIds(): Promise<string[]> {
    const rows: { id: string }[] = await this.db.select({ id: sessions.id }).from(sessions);
    const ids: string[] = rows.map(({ id }) => id);

    return ids;
  }

  // NOTE: what forge stores of the sign-ins to /mcp, which no API shows
  async listOauthRecords(): Promise<OauthRow[]> {
    const rows: OauthRow[] = await this.db.select().from(oauthRecords);

    return rows;
  }

  // NOTE: a sign-in nobody finished belongs to no person, so it does not go with them
  async deleteOpenSignIns(): Promise<void> {
    await this.db.delete(oauthRecords).where(isNull(oauthRecords.user_id));
  }

  // NOTE: the encrypted token of a person's AI plan, which no API shows
  async getAiSecret(userId: string): Promise<string> {
    const [{ secret }]: { secret: string }[] = await this.db
      .select({ secret: aiCredentials.secret })
      .from(aiCredentials)
      .where(eq(aiCredentials.user_id, userId));

    return secret;
  }

  // NOTE: writes an encrypted token as it is, over the person's plan or as a new one, which no API can
  async putAiSecret(userId: string, secret: string): Promise<void> {
    await this.db
      .insert(aiCredentials)
      .values({ user_id: userId, provider: 'claude', secret, created: Date.now() })
      .onConflictDoUpdate({
        target: [aiCredentials.user_id, aiCredentials.provider],
        set: { secret },
      });
  }

  // NOTE: the encrypted token of an MCP server, which no API shows
  async getMcpSecret(id: string): Promise<string> {
    const [{ secret }]: { secret: string }[] = await this.db
      .select({ secret: mcpServers.secret })
      .from(mcpServers)
      .where(eq(mcpServers.id, id));

    return secret;
  }

  // NOTE: writes an encrypted token as it is over the server's, as someone who can write the table could, but no API can
  async putMcpSecret(id: string, secret: string): Promise<void> {
    await this.db.update(mcpServers).set({ secret }).where(eq(mcpServers.id, id));
  }

  // NOTE: no API deletes a person, only removes them; their sessions go with them
  async deleteUsers(domain: string): Promise<void> {
    await this.db.delete(users).where(like(users.email, `%@${domain}`));
  }

  // NOTE: the owner of the plan without sign-in is in no test's domain; the plan goes with them
  async deleteUser(userId: string): Promise<void> {
    await this.db.delete(users).where(eq(users.id, userId));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export default new DB();
