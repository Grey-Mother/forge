import {
  AgentType,
  CreateTicketInput,
  StationRecord,
  StationRequested,
  Ticket,
} from '../../src/servers/tickets/tickets.types';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { TicketsOrchestrator } from '../../src/servers/tickets/tickets.orchestrator';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import listener from '../utils/kafka';
import API from '../utils/api';
import DB from '../utils/db';
import { vi } from 'vitest';

// A run this far past its timeout is overdue.
const REQUESTED_OVERDUE: number = Number(process.env.RUN_REQUESTED_TIMEOUT) + 60_000;
const RUNNING_OVERDUE: number = Number(process.env.RUN_RUNNING_TIMEOUT) + 60_000;

const ticketInput: CreateTicketInput = {
  title: 'Remove the legacy checkout flag',
  description: 'The flag has been fully rolled out since March.',
  origin: 'api',
  risk: { level: 'R1', reason: 'Copy change only' },
  repositories: ['Grey-Mother/forge'],
  dod: ['The flag is removed from the code and the config'],
};

const task: string = [
  `# ${ticketInput.title}`,
  ticketInput.description,
  `## Done when\n\n- ${ticketInput.dod[0]}`,
].join('\n\n');

function headers(): Record<string, string> {
  return { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
}

async function createTicket(input: CreateTicketInput = ticketInput): Promise<Ticket> {
  const { status, data: ticket } = await API.createTicket(input, headers());

  expect(status).toBe(HttpStatusCodes.CREATED);

  return ticket;
}

async function getTicket(id: string): Promise<Ticket> {
  const { data: ticket } = await API.getTicketById(id, headers());

  return ticket;
}

// An output document as the agent sends it.
function outputOf(
  ticket: Ticket,
  run: StationRecord,
  agent_type: AgentType,
  result: object,
  status: string = 'succeeded',
): Record<string, unknown> {
  return {
    version: 1,
    run_id: run.id,
    ticket_id: ticket.id,
    agent_type,
    status,
    error: status === 'succeeded' ? null : 'The check found work that was not delivered',
    task: 'what to do',
    summary: 'The agent is done.',
    result,
    artifacts: [],
    usage: { model: 'claude-opus-5-5', steps: 3, cost: 0.1 },
    started_at: '2026-12-09T10:00:00.000Z',
    finished_at: '2026-12-09T10:10:00.000Z',
  };
}

const planResult = { title: 'Remove the flag', repos: [], plan_md: '## Goal' };
const codeResult = {
  branch: 'agent/code-1',
  pull_requests: [{ repo: 'Grey-Mother/forge', number: 87 }],
  unpublished: [],
};
const approved = {
  reviews: [{ repo: 'Grey-Mother/forge', number: 87, verdict: 'approve' }],
  missing: [],
};

function event(ticket: Ticket, run: StationRecord, agent_type: AgentType): StationRequested {
  return {
    run_id: run.id,
    ticket_id: ticket.id,
    ticket_key: ticket.key,
    station: run.name as StationRequested['station'],
    agent_type,
    attempt: run.attempt,
    repositories: ticket.repositories,
  };
}

beforeAll(async function () {
  await listener.start();
});

afterAll(async function () {
  await listener.stop();
  await DB.close();
});

describe('When a ticket goes through its pipeline', function () {
  it('should run plan, build and review, then wait at code review on R1', async function () {
    // Created: plan requested
    const created: Ticket = await createTicket();
    const [planRun] = created.stations;

    expect(created).toMatchObject({ status: 'in_progress', station: 'plan' });
    expect(await listener.waitFor(created.id, 1)).toEqual([event(created, planRun, 'plan')]);

    const planInput = await API.getRunInput(created.id, planRun.id);
    expect({ status: planInput.status, body: planInput.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: { task },
    });

    // Plan started and finished: build requested, and its input is the plan
    const running = await API.reportRun(created.id, planRun.id, { status: 'running' });
    expect({ status: running.status, body: running.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...planRun, status: 'running' },
    });

    const planOutput = outputOf(created, planRun, 'plan', planResult);
    const planEnded = await API.reportRun(created.id, planRun.id, planOutput);
    expect({ status: planEnded.status, body: planEnded.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...planRun, status: 'succeeded' },
    });

    const atBuild: Ticket = await getTicket(created.id);
    const buildRun: StationRecord = atBuild.stations[1];

    expect(atBuild).toMatchObject({ status: 'in_progress', station: 'build' });
    expect(atBuild.stations).toEqual([
      { ...planRun, status: 'succeeded' },
      { id: buildRun.id, name: 'build', status: 'requested', attempt: 1 },
    ]);
    expect((await listener.waitFor(created.id, 2))[1]).toEqual(event(created, buildRun, 'code'));

    const codeInput = await API.getRunInput(created.id, buildRun.id);
    expect({ status: codeInput.status, body: codeInput.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: planOutput,
    });

    // Code finished: review requested, and its input is the code run's output
    const codeOutput = outputOf(created, buildRun, 'code', codeResult);
    await API.reportRun(created.id, buildRun.id, codeOutput);

    const atReview: Ticket = await getTicket(created.id);
    const reviewRun: StationRecord = atReview.stations[2];

    expect(atReview).toMatchObject({ status: 'in_progress', station: 'review' });
    expect(reviewRun).toEqual({
      id: reviewRun.id,
      name: 'review',
      status: 'requested',
      attempt: 1,
    });
    expect((await listener.waitFor(created.id, 3))[2]).toEqual(event(created, reviewRun, 'review'));

    const reviewInput = await API.getRunInput(created.id, reviewRun.id);
    expect(reviewInput.data).toEqual(codeOutput);

    // Review approves on R1: a code_review gate opens and the ticket waits
    await API.reportRun(created.id, reviewRun.id, outputOf(created, reviewRun, 'review', approved));

    const waiting: Ticket = await getTicket(created.id);

    expect(waiting).toMatchObject({ status: 'waiting', station: 'review' });
    expect(await DB.listGates(created.id)).toEqual([
      expect.objectContaining({ kind: 'code_review', status: 'open', decided_by: null }),
    ]);
    expect(await DB.getRun(reviewRun.id)).toMatchObject({ status: 'succeeded', reason: null });
    expect(await listener.settled(created.id)).toHaveLength(3);
  });
});

describe('PATCH /v1/tickets/:id/runs/:run_id', function () {
  describe('2xx', function () {
    it('should change state once for a duplicate report', async function () {
      const ticket: Ticket = await createTicket();
      const [planRun] = ticket.stations;
      const output = outputOf(ticket, planRun, 'plan', planResult);

      const first = await API.reportRun(ticket.id, planRun.id, output);
      const second = await API.reportRun(ticket.id, planRun.id, output);
      const late = await API.reportRun(ticket.id, planRun.id, { status: 'running' });

      expect([first, second, late].map(({ status, data }) => ({ status, data }))).toEqual(
        Array.from({ length: 3 }, () => ({
          status: HttpStatusCodes.OK,
          data: { ...planRun, status: 'succeeded' },
        })),
      );
      const after: Ticket = await getTicket(ticket.id);
      expect(after.stations.map(({ name }) => name)).toEqual(['plan', 'build']);
      expect(await listener.settled(ticket.id)).toEqual([
        event(ticket, planRun, 'plan'),
        event(ticket, after.stations[1], 'code'),
      ]);
    });

    it('should change state once for two reports at the same time', async function () {
      const ticket: Ticket = await createTicket();
      const [planRun] = ticket.stations;
      const output = outputOf(ticket, planRun, 'plan', planResult);

      const responses = await Promise.all([
        API.reportRun(ticket.id, planRun.id, output),
        API.reportRun(ticket.id, planRun.id, output),
      ]);

      expect(responses.map(({ status }) => status)).toEqual([
        HttpStatusCodes.OK,
        HttpStatusCodes.OK,
      ]);

      const after: Ticket = await getTicket(ticket.id);
      expect(after.stations.map(({ name, attempt }) => ({ name, attempt }))).toEqual([
        { name: 'plan', attempt: 1 },
        { name: 'build', attempt: 1 },
      ]);
      expect(await listener.settled(ticket.id)).toEqual([
        event(ticket, planRun, 'plan'),
        event(ticket, after.stations[1], 'code'),
      ]);
    });

    it('should retry a run that failed without running first', async function () {
      const ticket: Ticket = await createTicket();
      const [planRun] = ticket.stations;
      const failed = { ...outputOf(ticket, planRun, 'plan', {}, 'failed'), error: 'clone failed' };

      await API.reportRun(ticket.id, planRun.id, failed);

      const after: Ticket = await getTicket(ticket.id);
      expect(after.stations).toEqual([
        { ...planRun, status: 'failed' },
        { id: expect.any(String), name: 'plan', status: 'requested', attempt: 2 },
      ]);
      expect(await DB.getRun(planRun.id)).toMatchObject({ reason: 'clone failed', output: failed });
      expect((await listener.waitFor(ticket.id, 2))[1]).toEqual(
        event(ticket, after.stations[1], 'plan'),
      );
    });

    it.each([
      ['without verdicts', {}],
      ['with an unknown verdict', { reviews: [{ repo: 'Grey-Mother/forge', verdict: 'lgtm' }] }],
    ])(
      'should record a succeeded review %s as failed and retry it',
      async function (_label, result) {
        const r0: Ticket = await createTicket({ ...ticketInput, risk: { level: 'R0' } });
        const [buildRun] = r0.stations;
        await API.reportRun(r0.id, buildRun.id, outputOf(r0, buildRun, 'code', codeResult));
        const reviewRun: StationRecord = (await getTicket(r0.id)).stations[1];
        const output = outputOf(r0, reviewRun, 'review', result);

        const { status, data: body } = await API.reportRun(r0.id, reviewRun.id, output);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: { ...reviewRun, status: 'failed' },
        });
        expect(await DB.getRun(reviewRun.id)).toMatchObject({
          status: 'failed',
          reason: 'invalid review output',
          output,
        });
        expect(
          (await getTicket(r0.id)).stations.map(({ name, status, attempt }) => ({
            name,
            status,
            attempt,
          })),
        ).toEqual([
          { name: 'build', status: 'succeeded', attempt: 1 },
          { name: 'review', status: 'failed', attempt: 1 },
          { name: 'review', status: 'requested', attempt: 2 },
        ]);
      },
    );

    it('should take a report over 1 MB, and store a long error cut to 2,000 characters', async function () {
      const ticket: Ticket = await createTicket();
      const [planRun] = ticket.stations;
      const output = {
        ...outputOf(ticket, planRun, 'plan', { log: 'x'.repeat(2_000_000) }, 'failed'),
        error: 'e'.repeat(3_000),
      };

      const { status } = await API.reportRun(ticket.id, planRun.id, output);

      expect(status).toBe(HttpStatusCodes.OK);
      expect(await DB.getRun(planRun.id)).toMatchObject({
        status: 'failed',
        reason: 'e'.repeat(2_000),
        output,
      });
    });

    it('should change nothing for a cancelled ticket', async function () {
      const ticket: Ticket = await createTicket();
      const [planRun] = ticket.stations;
      await DB.setTicketStatus(ticket.id, 'cancelled');

      const { status, data: body } = await API.reportRun(ticket.id, planRun.id, {
        status: 'running',
      });

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: planRun });
    });
  });

  describe('4xx', function () {
    let ticket: Ticket;
    let planRun: StationRecord;

    beforeEach(async function () {
      ticket = await createTicket();
      [planRun] = ticket.stations;
    });

    it.each([
      ['a missing token', {}],
      ['a wrong token', { Authorization: 'Bearer wrong-token' }],
    ])('should reject %s with 401', async function (_label, auth) {
      const { status, data: body } = await API.reportRun(
        ticket.id,
        planRun.id,
        { status: 'running' },
        auth,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.UNAUTHORIZED,
        body: { description: 'Missing or invalid bearer token' },
      });
    });

    it('should return 404 for a ticket that does not exist', async function () {
      const ticketId: string = uuid();

      const { status, data: body } = await API.reportRun(ticketId, planRun.id, {
        status: 'running',
      });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${ticketId}' does not exist` },
      });
    });

    it('should return 404 for a run that does not exist', async function () {
      const runId: string = uuid();

      const { status, data: body } = await API.reportRun(ticket.id, runId, { status: 'running' });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${runId}' does not exist` },
      });
    });

    it("should return 404 for another ticket's run", async function () {
      const other: Ticket = await createTicket();

      const { status, data: body } = await API.reportRun(ticket.id, other.stations[0].id, {
        status: 'running',
      });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${other.stations[0].id}' does not exist` },
      });
      expect((await getTicket(other.id)).stations).toEqual(other.stations);
    });

    it.each([
      [
        'an unknown status',
        { status: 'done' },
        '["body/status should be equal to one of the allowed values [running,succeeded,incomplete,failed]"]',
      ],
      [
        'the requested status',
        { status: 'requested' },
        '["body/status should be equal to one of the allowed values [running,succeeded,incomplete,failed]"]',
      ],
      ['a missing status', {}, `["body should have required property 'status'"]`],
    ])('should reject %s with 400', async function (_label, report, description) {
      const { status, data: body } = await API.reportRun(ticket.id, planRun.id, report);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });

    it('should reject a report over 10 MB with 413', async function () {
      const report = { status: 'succeeded', log: 'x'.repeat(11_000_000) };

      const { status } = await API.reportRun(ticket.id, planRun.id, report);

      expect(status).toBe(HttpStatusCodes.REQUEST_TOO_LONG);
      expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'requested' });
    });

    it('should reject a report the ticket state cannot take with 409', async function () {
      await DB.setTicketStatus(ticket.id, 'waiting');

      const { status, data: body } = await API.reportRun(
        ticket.id,
        planRun.id,
        outputOf(ticket, planRun, 'plan', planResult),
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `Ticket '${ticket.id}' is waiting at plan; it cannot take run_ended`,
        },
      });
      expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'requested', output: null });
    });
  });
});

describe('GET /v1/tickets/:id/runs/:run_id/input', function () {
  describe('2xx', function () {
    it("should give the code run of an R0 ticket, which skipped plan, the ticket's task", async function () {
      const ticket: Ticket = await createTicket({ ...ticketInput, risk: { level: 'R0' } });
      const [buildRun] = ticket.stations;

      const { status, data: body } = await API.getRunInput(ticket.id, buildRun.id);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: { task } });
    });
  });

  describe('4xx', function () {
    it('should reject a missing token with 401', async function () {
      const ticket: Ticket = await createTicket();

      const { status } = await API.getRunInput(ticket.id, ticket.stations[0].id, {});

      expect(status).toBe(HttpStatusCodes.UNAUTHORIZED);
    });

    it('should return 404 for a run that does not exist', async function () {
      const ticket: Ticket = await createTicket();
      const runId: string = uuid();

      const { status, data: body } = await API.getRunInput(ticket.id, runId);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${runId}' does not exist` },
      });
    });

    it('should return 404 for a run that has ended', async function () {
      const ticket: Ticket = await createTicket();
      const [planRun] = ticket.stations;
      await API.reportRun(ticket.id, planRun.id, { status: 'failed' });

      const { status, data: body } = await API.getRunInput(ticket.id, planRun.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${planRun.id}' has ended` },
      });
    });

    it('should reject a run id that is not a uuid with 400', async function () {
      const ticket: Ticket = await createTicket();

      const { status, data: body } = await API.getRunInput(ticket.id, '__not_a_uuid__');

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/run_id should match format \\"uuid\\""]' },
      });
    });
  });
});

// The sweep and the publish run in this process, against the same Postgres and Kafka as the app.
describe('When runs time out', function () {
  const producer: KafkaProducer = new KafkaProducer();
  const model: TicketsModel = new TicketsModel(DB.db);
  const orchestrator: TicketsOrchestrator = new TicketsOrchestrator(
    model,
    new TicketsService(model, producer),
  );

  beforeAll(async function () {
    await producer.connect();
  });

  afterAll(async function () {
    await producer.close();
  });

  afterEach(function () {
    vi.restoreAllMocks();
  });

  it('should fail an overdue requested run once and retry it', async function () {
    const ticket: Ticket = await createTicket();
    const [planRun] = ticket.stations;
    await DB.backdateRun(planRun.id, REQUESTED_OVERDUE);

    await orchestrator.sweep();
    await orchestrator.sweep();

    const after: Ticket = await getTicket(ticket.id);
    expect(after.stations).toEqual([
      { ...planRun, status: 'failed' },
      { id: expect.any(String), name: 'plan', status: 'requested', attempt: 2 },
    ]);
    expect(await DB.getRun(planRun.id)).toMatchObject({ reason: 'timeout', output: null });
    expect(await listener.waitFor(ticket.id, 2)).toEqual([
      event(ticket, planRun, 'plan'),
      event(ticket, after.stations[1], 'plan'),
    ]);
  });

  it('should leave a ticket waiting, not failed, when its plan run times out twice', async function () {
    const ticket: Ticket = await createTicket();
    await DB.backdateRun(ticket.stations[0].id, REQUESTED_OVERDUE);
    await orchestrator.sweep();
    const retry: StationRecord = (await getTicket(ticket.id)).stations[1];
    await DB.backdateRun(retry.id, REQUESTED_OVERDUE);

    await orchestrator.sweep();

    const after: Ticket = await getTicket(ticket.id);
    expect({ status: after.status, station: after.station }).toEqual({
      status: 'waiting',
      station: 'plan',
    });
    expect(after.stations.map(({ status }) => status)).toEqual(['failed', 'failed']);
  });

  it('should time a running run from when it started, not from when it was created', async function () {
    const ticket: Ticket = await createTicket();
    const [planRun] = ticket.stations;
    await API.reportRun(ticket.id, planRun.id, { status: 'running' });
    await DB.backdateRun(planRun.id, 2 * RUNNING_OVERDUE, ['created']);

    await orchestrator.sweep();

    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'running', reason: null });

    await DB.backdateRun(planRun.id, RUNNING_OVERDUE, ['modified']);
    await orchestrator.sweep();

    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'failed', reason: 'timeout' });
  });

  it('should leave out the runs of a cancelled ticket', async function () {
    const ticket: Ticket = await createTicket();
    const [planRun] = ticket.stations;
    await DB.backdateRun(planRun.id, REQUESTED_OVERDUE);
    await DB.setTicketStatus(ticket.id, 'cancelled');

    const overdue = await model.listOverdueRuns(Date.now(), Date.now());
    await orchestrator.sweep();

    expect(overdue.map(({ id }) => id)).not.toContain(planRun.id);
    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'requested', reason: null });
  });

  it('should leave out the runs of a station the ticket has left', async function () {
    const ticket: Ticket = await createTicket();
    const [planRun] = ticket.stations;
    await DB.backdateRun(planRun.id, REQUESTED_OVERDUE);
    await DB.setTicketStation(ticket.id, 'build');

    const overdue = await model.listOverdueRuns(Date.now(), Date.now());
    await orchestrator.sweep();

    expect(overdue.map(({ id }) => id)).not.toContain(planRun.id);
    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'requested', reason: null });
  });

  it('should skip a ticket a report holds, without waiting, and fail its run on the next sweep', async function () {
    const ticket: Ticket = await createTicket();
    const [planRun] = ticket.stations;
    await DB.backdateRun(planRun.id, REQUESTED_OVERDUE);
    const client = await DB.pool.connect();

    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM tickets WHERE id = $1 FOR UPDATE', [ticket.id]);

      const started: number = Date.now();
      await orchestrator.sweep();

      expect(Date.now() - started).toBeLessThan(1_000);
      expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'requested' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    await orchestrator.sweep();

    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'failed', reason: 'timeout' });
  });

  it('should give up on a ticket lock held too long instead of waiting forever', async function () {
    const ticket: Ticket = await createTicket();
    const [planRun] = ticket.stations;
    const client = await DB.pool.connect();

    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM tickets WHERE id = $1 FOR UPDATE', [ticket.id]);

      await expect(
        orchestrator.reportRun({}, ticket.id, planRun.id, { status: 'running' }),
      ).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'requested' });
  });

  it('should leave alone a run that finished before the sweep', async function () {
    const ticket: Ticket = await createTicket();
    const [planRun] = ticket.stations;
    await DB.backdateRun(planRun.id, REQUESTED_OVERDUE);
    await API.reportRun(ticket.id, planRun.id, outputOf(ticket, planRun, 'plan', planResult));
    const before: Ticket = await getTicket(ticket.id);

    await orchestrator.sweep();

    expect(await getTicket(ticket.id)).toEqual(before);
    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'succeeded', reason: null });
  });

  it('should fail a run once when two sweepers run at the same time', async function () {
    const other: TicketsOrchestrator = new TicketsOrchestrator(
      model,
      new TicketsService(model, producer),
    );
    const ticket: Ticket = await createTicket();
    await DB.backdateRun(ticket.stations[0].id, REQUESTED_OVERDUE);

    await Promise.all([orchestrator.sweep(), other.sweep()]);

    const after: Ticket = await getTicket(ticket.id);
    expect(after.stations.map(({ status, attempt }) => ({ status, attempt }))).toEqual([
      { status: 'failed', attempt: 1 },
      { status: 'requested', attempt: 2 },
    ]);
  });

  it('should keep a created ticket whose publish failed, and sweep its run', async function () {
    const send = vi.spyOn(producer, 'send').mockRejectedValueOnce(new Error('broker unavailable'));
    const context = { [Headers.X_REQUEST_ID]: uuid() };

    const ticket: Ticket = await orchestrator.create(context, ticketInput, 'user-1');

    expect(send).toHaveBeenCalledTimes(1);
    expect(await getTicket(ticket.id)).toEqual(ticket);

    await DB.backdateRun(ticket.stations[0].id, REQUESTED_OVERDUE);
    await orchestrator.sweep();

    const after: Ticket = await getTicket(ticket.id);
    expect(await listener.waitFor(ticket.id, 1)).toEqual([
      event(ticket, after.stations[1], 'plan'),
    ]);
  });

  it('should save and publish nothing when the transaction fails', async function () {
    const send = vi.spyOn(producer, 'send');
    vi.spyOn(TicketsModel.prototype, 'createRun').mockRejectedValueOnce(new Error('lost'));
    const title: string = `Rolled back ${uuid()}`;

    await expect(orchestrator.create({}, { ...ticketInput, title }, 'user-1')).rejects.toThrow(
      'lost',
    );

    expect(await DB.countTickets(title)).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});
