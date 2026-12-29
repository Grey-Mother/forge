import {
  shownPullRequestOf,
  checked,
  getInstructions,
  newPullRequest,
  PullRequestRef,
  reviewResultOf,
  codeResultOf,
  createTicket,
  getTicket,
  atBuild,
  summaryOf,
  headers,
} from '../utils/pipeline';
import { deleteDeliveries, deliver, pullRequestEvent } from '../utils/hooks';
import { RunRow } from '../../src/integrations/postgres/postgres.types';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import * as Types from '../../src/servers/tickets/tickets.types';
import { setTimeout as sleep } from 'timers/promises';
import { Common } from '../../src/helpers/constants';
import { deleteTickets } from '../utils/teardown';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import { AxiosResponse } from 'axios';
import listener from '../utils/kafka';
import githubFake from '../utils/github';
import API from '../utils/api';
import DB from '../utils/db';
import { vi } from 'vitest';

// NOTE: a run this far past its timeout is overdue
const REQUESTED_OVERDUE: number = Number(process.env.RUN_REQUESTED_TIMEOUT) + 60_000;
const RUNNING_OVERDUE: number = Number(process.env.RUN_RUNNING_TIMEOUT) + 60_000;
// NOTE: long enough for the running app's own sweep to have run a few times
const SWEEPS: number = 3 * Number(process.env.RUN_SWEEP_INTERVAL);
const SWEEP_TIMEOUT: number = 20_000;

const planResult: Record<string, unknown> = {
  title: 'Remove the flag',
  repos: [],
  plan_md: '## Goal',
};

// NOTE: the cost each report of outputOf sends, so every run it ends answers it as cost_usd
const REPORTED_COST: number = 0.1;

function isEnded(status: Types.RunStatus): boolean {
  const ended: boolean = status !== 'requested' && status !== 'running';

  return ended;
}

// NOTE: forge's clock: a running report sets started, the report that ends the run finished
function timesOf(status: Types.RunStatus): Record<string, unknown> {
  const times: Record<string, unknown> = isEnded(status)
    ? { finished: expect.any(String) }
    : { started: expect.any(String) };

  return times;
}

function isSucceeded(status: string): boolean {
  const succeeded: boolean = status === 'succeeded';

  return succeeded;
}

// NOTE: an output document as the agent sends it; a succeeded run has no error
function outputOf(
  ticket: Types.Ticket,
  run: Types.RunSummary,
  agent_type: Types.AgentType,
  result: Record<string, unknown>,
  status: string = 'succeeded',
): Record<string, unknown> {
  const succeeded: boolean = isSucceeded(status);

  return {
    version: 1,
    run_id: run.id,
    ticket_id: ticket.id,
    agent_type,
    status,
    ...(!succeeded && { error: 'The check found work that was not delivered' }),
    task: 'what to do',
    summary: 'The agent is done.',
    result,
    artifacts: [],
    usage: { model: 'claude-opus-5-5', steps: 3, cost: REPORTED_COST },
    started_at: '2026-12-09T10:00:00.000Z',
    finished_at: '2026-12-09T10:10:00.000Z',
  };
}

// NOTE: a run as its report answers it; forge sets its times
function runOf(
  ticket: Types.Ticket,
  run: Types.RunSummary,
  status: Types.RunStatus,
  error?: string,
  result?: Record<string, unknown>,
): Types.RunResource {
  const resource: Types.RunResource = {
    ...run,
    ticket_id: ticket.id,
    status,
    ...(error && { error }),
    ...(result && { result }),
    ...(isEnded(status) && { summary: 'The agent is done.' }),
    ...(isEnded(status) && { cost_usd: REPORTED_COST }),
    ...(isEnded(status) && { usage: { model: 'claude-opus-5-5', cost: REPORTED_COST } }),
    ...timesOf(status),
    created: expect.any(String),
    modified: expect.any(String),
  };

  return resource;
}

function event(
  ticket: Types.Ticket,
  run: Types.RunSummary,
  station: Types.AgentStation,
): Types.StationRequested {
  return {
    run_id: run.id,
    ticket_id: ticket.id,
    ticket_key: ticket.key,
    station,
    agent_type: Types.STATION_AGENT_TYPES[station],
    attempt: run.attempt,
    repositories: ticket.repositories,
    organization: ticket.organization,
  };
}

// NOTE: waits for the running app's sweep to give the run this status
async function waitForRun(runId: string, status: string): Promise<RunRow> {
  return vi.waitFor(
    async (): Promise<RunRow> => {
      const run: RunRow = await DB.getRun(runId);

      if (run.status !== status) throw new Error(`Run is ${run.status}, not ${status} yet`);

      return run;
    },
    { timeout: SWEEP_TIMEOUT, interval: 200 },
  );
}

// NOTE: waits for the running app's sweep to give the ticket this many runs
async function waitForRuns(ticketId: string, count: number): Promise<Types.Ticket> {
  return vi.waitFor(
    async (): Promise<Types.Ticket> => {
      const ticket: Types.Ticket = await getTicket(ticketId);

      if (ticket.runs.length < count) throw new Error(`${ticket.runs.length} runs so far`);

      return ticket;
    },
    { timeout: SWEEP_TIMEOUT, interval: 200 },
  );
}

beforeAll(async function () {
  await githubFake.serve();
  await listener.start();
});

afterAll(async function () {
  await githubFake.stop();
  await deleteTickets();
  await deleteDeliveries();
  await listener.stop();
  await DB.close();
});

describe('When a ticket goes through its pipeline', function () {
  // NOTE: mixed case, as an agent may report it; forge stores the repo lower-cased
  let pull: PullRequestRef;

  beforeEach(function () {
    pull = newPullRequest('Grey-Mother/Forge');
  });

  it('should run plan, build and review, then wait at code review on R1', async function () {
    // NOTE: created: plan requested
    const created: Types.Ticket = await createTicket('R1');
    const [planRun] = created.runs;

    expect(created).toMatchObject({ status: 'in_progress', station: 'plan' });
    expect(await listener.waitFor(created.id, 1)).toEqual([event(created, planRun, 'plan')]);

    const planInstructions: AxiosResponse<Types.RunInstructions> = await API.getRunInstructions(
      created.id,
      planRun.id,
    );

    expect({ status: planInstructions.status, body: planInstructions.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: await getInstructions('plan', created),
    });

    // NOTE: plan started and finished: build requested, with the build station's instructions
    const running = await API.reportRun(created.id, planRun.id, { status: 'running' });

    expect({ status: running.status, body: running.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: runOf(created, planRun, 'running'),
    });

    const planOutput: Record<string, unknown> = outputOf(created, planRun, 'plan', planResult);
    const planEnded = await API.reportRun(created.id, planRun.id, planOutput);

    expect({ status: planEnded.status, body: planEnded.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: {
        ...runOf(created, planRun, 'succeeded', undefined, planResult),
        started: running.data.started,
      },
    });

    const atBuild: Types.Ticket = await getTicket(created.id);
    const buildRun: Types.RunSummary = atBuild.runs[1];

    expect(atBuild).toMatchObject({ status: 'in_progress', station: 'build' });
    expect(atBuild.runs).toEqual([
      {
        ...planRun,
        status: 'succeeded',
        cost_usd: REPORTED_COST,
        started: expect.any(String),
        finished: expect.any(String),
      },
      {
        id: buildRun.id,
        station: 'build',
        status: 'requested',
        attempt: 1,
        created: expect.any(String),
      },
    ]);
    expect((await listener.waitFor(created.id, 2))[1]).toEqual(event(created, buildRun, 'build'));

    const codeInstructions: AxiosResponse<Types.RunInstructions> = await API.getRunInstructions(
      created.id,
      buildRun.id,
    );

    expect({ status: codeInstructions.status, body: codeInstructions.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: await getInstructions('build', created),
    });

    // NOTE: build finished: review requested, with the review station's instructions
    const codeOutput: Record<string, unknown> = outputOf(
      created,
      buildRun,
      'code',
      codeResultOf([pull]),
    );

    await API.reportRun(created.id, buildRun.id, codeOutput);

    const atReview: Types.Ticket = await checked(created.id);
    const reviewRun: Types.RunSummary = atReview.runs[2];

    expect(atReview).toMatchObject({ status: 'in_progress', station: 'review' });
    expect(reviewRun).toEqual({
      id: reviewRun.id,
      station: 'review',
      status: 'requested',
      attempt: 1,
      created: expect.any(String),
    });
    expect((await listener.waitFor(created.id, 3))[2]).toEqual(event(created, reviewRun, 'review'));

    const reviewInstructions: AxiosResponse<Types.RunInstructions> = await API.getRunInstructions(
      created.id,
      reviewRun.id,
    );

    expect({ status: reviewInstructions.status, body: reviewInstructions.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: await getInstructions('review', atReview),
    });

    // NOTE: review approves on R1: a code_review gate opens and the ticket waits
    await API.reportRun(
      created.id,
      reviewRun.id,
      outputOf(created, reviewRun, 'review', reviewResultOf([pull])),
    );

    const waiting: Types.Ticket = await getTicket(created.id);

    expect(waiting).toMatchObject({ status: 'waiting', station: 'review' });
    expect(await DB.listGates(created.id)).toEqual([
      expect.objectContaining({ kind: 'code_review', status: 'open', decided_by: null }),
    ]);
    expect(await DB.getRun(reviewRun.id)).toMatchObject({ status: 'succeeded', reason: null });
    expect(await listener.settled(created.id)).toHaveLength(3);
  });
});

describe('PATCH /v1/tickets/:id/runs/:run_id', function () {
  // NOTE: mixed case, as an agent may report it; forge stores the repo lower-cased
  let pull: PullRequestRef;

  beforeEach(function () {
    pull = newPullRequest('Grey-Mother/Forge');
  });

  describe('2xx', function () {
    it('should change state once for a duplicate report, and answer the stored run to the others', async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;
      const output: Record<string, unknown> = outputOf(ticket, planRun, 'plan', planResult);

      const first = await API.reportRun(ticket.id, planRun.id, output);
      const second = await API.reportRun(ticket.id, planRun.id, output);
      const late = await API.reportRun(ticket.id, planRun.id, { status: 'running' });

      expect({ status: first.status, body: first.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: runOf(ticket, planRun, 'succeeded', undefined, planResult),
      });
      expect([second, late].map(({ status, data: body }) => ({ status, body }))).toEqual(
        Array.from({ length: 2 }, () => ({ status: HttpStatusCodes.OK, body: first.data })),
      );

      const after: Types.Ticket = await getTicket(ticket.id);

      expect(after.runs.map(({ station }) => station)).toEqual(['plan', 'build']);
      expect(await listener.settled(ticket.id)).toEqual([
        event(ticket, planRun, 'plan'),
        event(ticket, after.runs[1], 'build'),
      ]);
    });

    it('should change state once for two reports at the same time', async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;
      const output: Record<string, unknown> = outputOf(ticket, planRun, 'plan', planResult);

      const responses = await Promise.all([
        API.reportRun(ticket.id, planRun.id, output),
        API.reportRun(ticket.id, planRun.id, output),
      ]);

      expect(responses.map(({ status, data: body }) => ({ status, body }))).toEqual(
        Array.from({ length: 2 }, () => ({
          status: HttpStatusCodes.OK,
          body: runOf(ticket, planRun, 'succeeded', undefined, planResult),
        })),
      );
      expect(responses[1].data).toEqual(responses[0].data);

      const after: Types.Ticket = await getTicket(ticket.id);

      expect(after.runs.map(({ station, attempt }) => ({ station, attempt }))).toEqual([
        { station: 'plan', attempt: 1 },
        { station: 'build', attempt: 1 },
      ]);
      expect(await listener.settled(ticket.id)).toEqual([
        event(ticket, planRun, 'plan'),
        event(ticket, after.runs[1], 'build'),
      ]);
    });

    it('should retry a run that failed without running first', async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;
      const failed: Record<string, unknown> = {
        ...outputOf(ticket, planRun, 'plan', {}, 'failed'),
        error: 'clone failed',
      };

      const { status, data: body } = await API.reportRun(ticket.id, planRun.id, failed);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: runOf(ticket, planRun, 'failed', 'clone failed', {}),
      });

      const after: Types.Ticket = await getTicket(ticket.id);

      expect(after.runs).toEqual([
        { ...planRun, status: 'failed', cost_usd: REPORTED_COST, finished: expect.any(String) },
        {
          id: expect.any(String),
          station: 'plan',
          status: 'requested',
          attempt: 2,
          created: expect.any(String),
        },
      ]);
      expect(await DB.getRun(planRun.id)).toMatchObject({ reason: 'clone failed', output: failed });
      expect((await listener.waitFor(ticket.id, 2))[1]).toEqual(
        event(ticket, after.runs[1], 'plan'),
      );
    });

    it.each([{ name: 'without verdicts', result: {} }])(
      'should record a succeeded review $name as failed and retry it',
      async function ({ result }) {
        const r0: Types.Ticket = await atBuild();
        const [, buildRun] = r0.runs;

        await API.reportRun(
          r0.id,
          buildRun.id,
          outputOf(r0, buildRun, 'code', codeResultOf([pull])),
        );

        const reviewRun: Types.RunSummary = (await checked(r0.id)).runs[2];
        const output: Record<string, unknown> = outputOf(r0, reviewRun, 'review', result);

        const { status, data: body } = await API.reportRun(r0.id, reviewRun.id, output);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: runOf(r0, reviewRun, 'failed', 'invalid review output', result),
        });
        expect(await DB.getRun(reviewRun.id)).toMatchObject({
          status: 'failed',
          reason: 'invalid review output',
          output,
        });

        const { runs } = await getTicket(r0.id);

        expect(runs.map(({ station, status, attempt }) => ({ station, status, attempt }))).toEqual([
          { station: 'plan', status: 'succeeded', attempt: 1 },
          { station: 'build', status: 'succeeded', attempt: 1 },
          { station: 'review', status: 'failed', attempt: 1 },
          { station: 'review', status: 'requested', attempt: 2 },
        ]);
      },
    );

    it.each([
      { name: 'without pull requests', result: {}, problem: 'no pull requests' },
      {
        name: 'with an empty pull_requests list',
        result: { pull_requests: [] },
        problem: 'no pull requests',
      },
      {
        name: "with a pull request outside the ticket's repositories",
        result: codeResultOf([{ repository: 'Grey-Mother/billing', number: 1 }]),
        problem: "a pull request outside the ticket's repositories",
      },
      {
        name: 'with a pull request listed twice, in other letters',
        result: codeResultOf([
          { repository: 'Grey-Mother/forge', number: 1 },
          { repository: 'grey-mother/FORGE', number: 1 },
        ]),
        problem: 'a pull request listed twice',
      },
    ])(
      'should record a succeeded build run $name as failed and retry it',
      async function ({ result, problem }) {
        const r0: Types.Ticket = await atBuild();
        const [, buildRun] = r0.runs;
        const output: Record<string, unknown> = outputOf(r0, buildRun, 'code', result);
        const reason: string = `invalid code output: ${problem}`;

        const { status, data: body } = await API.reportRun(r0.id, buildRun.id, output);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: runOf(r0, buildRun, 'failed', reason, result),
        });
        expect(await DB.getRun(buildRun.id)).toMatchObject({
          status: 'failed',
          reason,
          output,
        });

        const { runs } = await getTicket(r0.id);

        expect(runs.map(({ station, status, attempt }) => ({ station, status, attempt }))).toEqual([
          { station: 'plan', status: 'succeeded', attempt: 1 },
          { station: 'build', status: 'failed', attempt: 1 },
          { station: 'build', status: 'requested', attempt: 2 },
        ]);
      },
    );

    it('should stop a ticket at build when its run found nothing to change, answer a repeated report the same, and run build again when tried again', async function () {
      const r0: Types.Ticket = await atBuild();
      const [planRun, buildRun] = r0.runs;
      const nothing: Record<string, unknown> = { reason: 'On main since #87' };
      const result: Record<string, unknown> = { pull_requests: [], nothing_to_change: nothing };
      const output: Record<string, unknown> = outputOf(r0, buildRun, 'code', result, 'incomplete');
      const reason: string = 'nothing to change: On main since #87';

      const first = await API.reportRun(r0.id, buildRun.id, output);
      const second = await API.reportRun(r0.id, buildRun.id, output);

      const ended: Record<string, unknown> = {
        status: HttpStatusCodes.OK,
        body: runOf(r0, buildRun, 'incomplete', reason, result),
      };

      expect({ status: first.status, body: first.data }).toEqual(ended);
      expect({ status: second.status, body: second.data }).toEqual(ended);

      const stopped: Types.Ticket = await getTicket(r0.id);

      expect(stopped).toMatchObject({
        status: 'waiting',
        station: 'build',
        runs: [
          { id: planRun.id, status: 'succeeded' },
          { id: buildRun.id, status: 'incomplete', error: reason },
        ],
      });
      expect(stopped.gate).toBeUndefined();

      const retried = await API.updateTicket(r0.id, { status: 'in_progress' }, headers());

      expect({ status: retried.status, body: retried.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...stopped,
          status: 'in_progress',
          runs: [
            ...stopped.runs,
            { ...buildRun, id: expect.any(String), attempt: 2, created: expect.any(String) },
          ],
          modified: expect.any(String),
        },
      });
    });

    it.each([{ status: 'succeeded' }, { status: 'incomplete' }])(
      'should stop a ticket at plan when its $status plan changes workflow files, keep its repositories and risk, and let a person cancel it',
      async function ({ status: reported }) {
        const created: Types.Ticket = await createTicket('R1');
        const [planRun] = created.runs;
        const result: Record<string, unknown> = {
          repositories: ['Grey-Mother/billing'],
          risk: { level: 'R3', reason: 'Big' },
          workflow_files: [
            { repository: 'Grey-Mother/forge', path: '.github/workflows/pr-check.yml' },
          ],
        };
        const output: Record<string, unknown> = outputOf(
          created,
          planRun,
          'plan',
          result,
          reported,
        );
        const reason: string =
          'the plan changes workflow files, which agents cannot change; a person must make this change by hand: Grey-Mother/forge .github/workflows/pr-check.yml';

        const { status, data: body } = await API.reportRun(created.id, planRun.id, output);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: runOf(created, planRun, 'incomplete', reason, result),
        });

        const stopped: Types.Ticket = await getTicket(created.id);

        expect(stopped).toMatchObject({
          status: 'waiting',
          station: 'plan',
          repositories: created.repositories,
          risk: created.risk,
          runs: [{ id: planRun.id, status: 'incomplete', error: reason }],
        });
        expect(stopped.runs).toHaveLength(1);
        expect(stopped.gate).toBeUndefined();

        const cancelled = await API.updateTicket(created.id, { status: 'cancelled' }, headers());

        expect({ status: cancelled.status, body: cancelled.data }).toEqual({
          status: HttpStatusCodes.OK,
          body: { ...stopped, status: 'cancelled', modified: expect.any(String) },
        });
      },
    );

    it('should save the pull requests of a build run, and refuse them to another live ticket', async function () {
      const { repository, number }: PullRequestRef = pull;
      const url: string = `https://github.com/${repository}/pull/${number}`;
      const result: Record<string, unknown> = codeResultOf([pull]);

      const first: Types.Ticket = await atBuild();
      const second: Types.Ticket = await atBuild();
      const [, firstRun] = first.runs;
      const [, secondRun] = second.runs;
      const reason: string = 'invalid code output: a pull request another live ticket holds';

      await API.reportRun(first.id, firstRun.id, outputOf(first, firstRun, 'code', result));

      // NOTE: read from the database: the ticket shows neither ticket_id nor run_id
      expect(await DB.getPullRequest(pull)).toMatchObject({
        ticket_id: first.id,
        run_id: firstRun.id,
        url,
        merged: null,
        merge_error: null,
      });

      const { status, data: body } = await API.reportRun(
        second.id,
        secondRun.id,
        outputOf(second, secondRun, 'code', result),
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: runOf(second, secondRun, 'failed', reason, result),
      });
      expect(await DB.getRun(secondRun.id)).toMatchObject({ reason });
      expect(await DB.getPullRequest(pull)).toMatchObject({
        ticket_id: first.id,
        run_id: firstRun.id,
      });
    });

    it('should show the pull requests of a build run on the ticket and in the list, unmerged, by repo', async function () {
      const other: PullRequestRef = newPullRequest('Grey-Mother/agent');
      const ticket: Types.Ticket = await atBuild();
      const [, buildRun] = ticket.runs;
      const result: Record<string, unknown> = codeResultOf([pull, other]);

      expect(ticket.pull_requests).toEqual([]);

      await API.reportRun(ticket.id, buildRun.id, outputOf(ticket, buildRun, 'code', result));

      const shown: Types.TicketPullRequest[] = [
        shownPullRequestOf(other),
        shownPullRequestOf(pull),
      ];

      const read: Types.Ticket = await checked(ticket.id);
      const { status, data: body }: AxiosResponse<Types.TicketList> = await API.listTickets(
        { user_id: ticket.user_id },
        headers(),
      );

      const summary: Types.TicketSummary = summaryOf(read);

      expect(read.pull_requests).toEqual(shown);
      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 1 }, data: [summary] },
      });
    });

    it("should replace the ticket's repositories with those a succeeded plan run reports", async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;
      const repositories: string[] = ['Grey-Mother/forge', 'Grey-Mother/billing'];

      await API.reportRun(
        ticket.id,
        planRun.id,
        outputOf(ticket, planRun, 'plan', { repositories }),
      );

      const read: Types.Ticket = await getTicket(ticket.id);

      expect(read.repositories).toEqual(repositories);
    });

    it("should give the next run the repositories a succeeded plan run reports, in its context's ticket", async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;
      const repositories: string[] = ['Grey-Mother/forge', 'Grey-Mother/billing'];

      await API.reportRun(
        ticket.id,
        planRun.id,
        outputOf(ticket, planRun, 'plan', { repositories }),
      );

      const planned: Types.Ticket = await getTicket(ticket.id);
      const buildRun: Types.RunSummary = planned.runs[1];
      const expected: Types.RunInstructions = await getInstructions('build', planned);
      const { status, data: body }: AxiosResponse<Types.RunInstructions> =
        await API.getRunInstructions(ticket.id, buildRun.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...expected,
          context: {
            ticket: {
              id: ticket.id,
              key: ticket.key,
              organization: ticket.organization,
              type: ticket.type,
              risk: ticket.risk,
              tags: [],
              repositories,
            },
          },
        },
      });
    });

    it("should leave the ticket's repositories as they are when a build run reports repositories", async function () {
      const r0: Types.Ticket = await atBuild();
      const [, buildRun] = r0.runs;
      const result: Record<string, unknown> = {
        ...codeResultOf([newPullRequest()]),
        repositories: ['Grey-Mother/forge', 'Grey-Mother/billing'],
      };

      await API.reportRun(r0.id, buildRun.id, outputOf(r0, buildRun, 'code', result));

      const read: Types.Ticket = await checked(r0.id);

      expect(read.repositories).toEqual(r0.repositories);
      expect(read.runs.map(({ station, status }) => ({ station, status }))).toEqual([
        { station: 'plan', status: 'succeeded' },
        { station: 'build', status: 'succeeded' },
        { station: 'review', status: 'requested' },
      ]);
    });

    it('should take a report over 1 MB, and store a long error cut to 2,000 characters', async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;
      const output: Record<string, unknown> = {
        ...outputOf(ticket, planRun, 'plan', { log: 'x'.repeat(2_000_000) }, 'failed'),
        error: 'e'.repeat(3_000),
      };

      const { status, data: body } = await API.reportRun(ticket.id, planRun.id, output);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: runOf(ticket, planRun, 'failed', 'e'.repeat(2_000), { log: 'x'.repeat(2_000_000) }),
      });
      expect(await DB.getRun(planRun.id)).toMatchObject({
        status: 'failed',
        reason: 'e'.repeat(2_000),
        output,
      });
    });

    it('should store an output and an error that hold U+0000 without it', async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;
      const output: Record<string, unknown> = {
        ...outputOf(ticket, planRun, 'plan', { 'log\u0000': ['binary \u0000 output'] }, 'failed'),
        error: 'stopped at \u0000',
      };
      const stored: Record<string, unknown> = {
        ...output,
        result: { log: ['binary  output'] },
        error: 'stopped at ',
      };

      const { status, data: body } = await API.reportRun(ticket.id, planRun.id, output);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: runOf(ticket, planRun, 'failed', 'stopped at ', { log: ['binary  output'] }),
      });
      expect(await DB.getRun(planRun.id)).toMatchObject({
        status: 'failed',
        reason: 'stopped at ',
        output: stored,
      });
    });
  });

  describe('4xx', function () {
    let ticket: Types.Ticket;
    let planRun: Types.RunSummary;

    beforeEach(async function () {
      ticket = await createTicket('R1');
      [planRun] = ticket.runs;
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
      const other: Types.Ticket = await createTicket('R1');

      const { status, data: body } = await API.reportRun(ticket.id, other.runs[0].id, {
        status: 'running',
      });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${other.runs[0].id}' does not exist` },
      });
      expect((await getTicket(other.id)).runs).toEqual(other.runs);
    });

    it.each([
      {
        name: 'an unknown status',
        report: { status: 'done' },
        description:
          '["body/status should be equal to one of the allowed values [running,succeeded,incomplete,failed]"]',
      },
      {
        name: 'the requested status',
        report: { status: 'requested' },
        description:
          '["body/status should be equal to one of the allowed values [running,succeeded,incomplete,failed]"]',
      },
      {
        name: 'a missing status',
        report: {},
        description: `["body should have required property 'status'"]`,
      },
      {
        name: 'a null error',
        report: { status: 'succeeded', error: null },
        description: '["body/error should be string"]',
      },
      {
        name: 'an empty error',
        report: { status: 'failed', error: '' },
        description: '["body/error should NOT be shorter than 1 characters"]',
      },
    ])('should reject $name with 400', async function ({ report, description }) {
      const { status, data: body } = await API.reportRun(ticket.id, planRun.id, report);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });

    it.each([
      {
        name: 'a review with an unknown verdict',
        result: { reviews: [{ repository: 'Grey-Mother/forge', number: 87, verdict: 'lgtm' }] },
        description:
          '["body/result.reviews[0].verdict should be equal to one of the allowed values [approve,request_changes,comment]"]',
      },
      {
        name: 'a pull request number that is not positive',
        result: {
          pull_requests: [
            {
              repository: 'Grey-Mother/forge',
              number: 0,
              url: 'https://github.com/Grey-Mother/forge',
            },
          ],
        },
        description: '["body/result.pull_requests[0].number should be >= 1"]',
      },
      {
        name: 'a pull request url that starts with http://',
        result: {
          pull_requests: [
            {
              repository: 'Grey-Mother/forge',
              number: 87,
              url: 'http://github.com/Grey-Mother/forge',
            },
          ],
        },
        description: '["body/result.pull_requests[0].url should match pattern \\"^https://\\""]',
      },
      {
        name: 'a javascript: pull request url',
        result: {
          pull_requests: [
            { repository: 'Grey-Mother/forge', number: 87, url: 'javascript:alert(1)' },
          ],
        },
        description: '["body/result.pull_requests[0].url should match pattern \\"^https://\\""]',
      },
      {
        name: 'an empty repositories list',
        result: { repositories: [] },
        description: '["body/result.repositories should NOT have fewer than 1 items"]',
      },
      {
        name: 'a repository that is not owner/name',
        result: { repositories: ['forge'] },
        description:
          '["body/result.repositories[0] should match pattern \\"^[A-Za-z0-9-]+/(?!\\\\.\\\\.?$)[A-Za-z0-9._-]+$\\""]',
      },
      {
        name: 'a risk with an unknown level',
        result: { risk: { level: 'R9', reason: 'touches billing' } },
        description:
          '["body/result.risk.level should be equal to one of the allowed values [R0,R1,R2,R3]"]',
      },
      {
        name: 'nothing to change without a reason',
        result: { nothing_to_change: {} },
        description: `["body/result.nothing_to_change should have required property 'reason'"]`,
      },
      {
        name: 'a reason of only whitespace for nothing to change',
        result: { nothing_to_change: { reason: '  ' } },
        description: '["body/result.nothing_to_change.reason should match pattern \\"\\\\S\\""]',
      },
      {
        name: 'a reason over 2,000 characters for nothing to change',
        result: { nothing_to_change: { reason: 'x'.repeat(2_001) } },
        description:
          '["body/result.nothing_to_change.reason should NOT be longer than 2000 characters"]',
      },
      {
        name: 'an unknown field in nothing to change',
        result: { nothing_to_change: { reason: 'On main', url: 'https://github.com' } },
        description: `["body/result.nothing_to_change should NOT have additional properties 'url'"]`,
      },
      {
        name: 'a workflow file without a path',
        result: { workflow_files: [{ repository: 'Grey-Mother/forge' }] },
        description: `["body/result.workflow_files[0] should have required property 'path'"]`,
      },
      {
        name: 'a workflow file outside .github/workflows/',
        result: { workflow_files: [{ repository: 'Grey-Mother/forge', path: 'src/app.ts' }] },
        description:
          '["body/result.workflow_files[0].path should match pattern \\"^\\\\.github/workflows/[^\\\\\\\\]+$\\""]',
      },
      {
        name: 'an unknown field in a workflow file',
        result: {
          workflow_files: [
            { repository: 'Grey-Mother/forge', path: '.github/workflows/a.yml', why: 'x' },
          ],
        },
        description: `["body/result.workflow_files[0] should NOT have additional properties 'why'"]`,
      },
      {
        name: 'more than 100 workflow files',
        result: {
          workflow_files: Array.from({ length: 101 }, () => ({
            repository: 'Grey-Mother/forge',
            path: '.github/workflows/a.yml',
          })),
        },
        description: '["body/result.workflow_files should NOT have more than 100 items"]',
      },
    ])(
      'should reject $name with 400 and keep the run open',
      async function ({ result, description }) {
        const report: Record<string, unknown> = { status: 'succeeded', result };

        const { status, data: body } = await API.reportRun(ticket.id, planRun.id, report);
        const after: Types.Ticket = await getTicket(ticket.id);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description },
        });
        expect(after).toEqual(ticket);
      },
    );

    it('should reject a report over 10 MB with 413', async function () {
      const report: Record<string, unknown> = { status: 'succeeded', log: 'x'.repeat(11_000_000) };

      const { status, data: body } = await API.reportRun(ticket.id, planRun.id, report);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.REQUEST_TOO_LONG,
        body: { description: 'request entity too large' },
      });
      expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'requested' });
    });
  });
});

describe('GET /v1/tickets/:id/runs/:run_id/instructions', function () {
  describe('2xx', function () {
    it('should give the build run of an R0 ticket, after its plan, the build instructions: a system prompt, a task and a context of the ticket alone', async function () {
      const ticket: Types.Ticket = await atBuild();
      const [, buildRun] = ticket.runs;
      const expected: Types.RunInstructions = await getInstructions('build', ticket);
      const { status, data: body }: AxiosResponse<Types.RunInstructions> =
        await API.getRunInstructions(ticket.id, buildRun.id);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
      expect(body.context).toEqual({
        ticket: {
          id: ticket.id,
          key: ticket.key,
          organization: ticket.organization,
          type: ticket.type,
          risk: ticket.risk,
          tags: [],
          repositories: ticket.repositories,
        },
      });
      expect(body.task).toBe(
        [
          `Implement ticket ${ticket.key}. Follow its plan, when it has one.`,
          '',
          `# ${ticket.title}`,
          ticket.description,
          '',
          '## Plan',
          '(none)',
          '',
          '## Repositories',
          ...ticket.repositories,
        ].join('\n'),
      );
    });

    it('should give a plan run a context of the ticket alone, with its artifacts without their content in attach order and the repositories it has now', async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;
      const repositories: string[] = ['Grey-Mother/forge-ui'];
      const created: Artifact[] = await API.createArtifacts(2, headers());
      const [first, second]: Artifact[] = created;

      await API.attachArtifacts(ticket.id, [second, first], headers());
      await API.updateTicket(ticket.id, { repositories }, headers());

      const updated: Types.Ticket = await getTicket(ticket.id);
      const expected: Types.RunInstructions = await getInstructions('plan', updated);
      const { status, data: body }: AxiosResponse<Types.RunInstructions> =
        await API.getRunInstructions(ticket.id, planRun.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...expected,
          context: {
            ticket: {
              id: ticket.id,
              key: ticket.key,
              organization: ticket.organization,
              type: ticket.type,
              risk: ticket.risk,
              tags: [],
              repositories,
              artifacts: [second, first].map(({ id, type, name }) => ({ id, type, name })),
            },
          },
        },
      });
    });

    it('should give a build run the content of the latest plan attached under its Plan', async function () {
      const ticket: Types.Ticket = await atBuild();
      const [, buildRun] = ticket.runs;
      const { data: earlier }: AxiosResponse<Artifact> = await API.createArtifact(
        { type: 'plan', name: 'Old plan', content: '## Goal\nKeep the flag.' },
        headers(),
      );

      const { data: latest }: AxiosResponse<Artifact> = await API.createArtifact(
        { type: 'plan', name: 'Plan', content: '## Goal\nNo flag.' },
        headers(),
      );

      await API.attachArtifacts(ticket.id, [earlier, latest], headers());

      const attached: Types.Ticket = await getTicket(ticket.id);
      const expected: Types.RunInstructions = await getInstructions('build', attached);
      const { status, data: body }: AxiosResponse<Types.RunInstructions> =
        await API.getRunInstructions(ticket.id, buildRun.id);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
      expect(body.task).toContain('## Plan\n## Goal\nNo flag.\n\n## Repositories');
      expect(body.task).not.toContain('Keep the flag.');
    });

    it('should give the review run a context of the ticket alone, with the pull requests the ticket has', async function () {
      const pull: PullRequestRef = newPullRequest();
      // NOTE: the agent gets no checks here: a fix run's task lists those that failed
      const { checks: _checks, ...contextPull }: Types.TicketPullRequest = shownPullRequestOf(pull);
      const ticket: Types.Ticket = await atBuild();
      const [, buildRun] = ticket.runs;

      await API.reportRun(
        ticket.id,
        buildRun.id,
        outputOf(ticket, buildRun, 'code', codeResultOf([pull])),
      );

      const reviewing: Types.Ticket = await checked(ticket.id);
      const reviewRun: Types.RunSummary = reviewing.runs[2];
      const expected: Types.RunInstructions = await getInstructions('review', reviewing);
      const { status, data: body }: AxiosResponse<Types.RunInstructions> =
        await API.getRunInstructions(ticket.id, reviewRun.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...expected,
          context: {
            ticket: {
              id: ticket.id,
              key: ticket.key,
              organization: ticket.organization,
              type: ticket.type,
              risk: ticket.risk,
              tags: [],
              repositories: ticket.repositories,
              pull_requests: [contextPull],
            },
          },
        },
      });
    });
  });

  describe('4xx', function () {
    it('should return 404 for a run that does not exist', async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const runId: string = uuid();

      const { status, data: body }: AxiosResponse<unknown> = await API.getRunInstructions(
        ticket.id,
        runId,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${runId}' does not exist` },
      });
    });

    it('should return 404 for a run that has ended', async function () {
      const ticket: Types.Ticket = await createTicket('R1');
      const [planRun] = ticket.runs;

      await API.reportRun(ticket.id, planRun.id, { status: 'failed' });

      const { status, data: body }: AxiosResponse<unknown> = await API.getRunInstructions(
        ticket.id,
        planRun.id,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${planRun.id}' has ended` },
      });
    });

    it('should reject a run id that is not a uuid with 400', async function () {
      const ticket: Types.Ticket = await createTicket('R1');

      const { status, data: body }: AxiosResponse<unknown> = await API.getRunInstructions(
        ticket.id,
        '__not_a_uuid__',
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/run_id should match format \\"uuid\\""]' },
      });
    });
  });
});

// NOTE: the running app's own sweep fails these runs; the tests only backdate them
describe('When runs time out', function () {
  // NOTE: mixed case, as an agent may report it; forge stores the repo lower-cased
  let pull: PullRequestRef;

  beforeEach(function () {
    pull = newPullRequest('Grey-Mother/Forge');
  });

  it('should fail an overdue requested run once and retry it', async function () {
    const ticket: Types.Ticket = await createTicket('R1');
    const [planRun] = ticket.runs;

    await DB.backdateRun(planRun.id, REQUESTED_OVERDUE);

    const after: Types.Ticket = await waitForRuns(ticket.id, 2);

    expect(after.runs).toEqual([
      { ...planRun, status: 'failed', created: expect.any(String), finished: expect.any(String) },
      {
        id: expect.any(String),
        station: 'plan',
        status: 'requested',
        attempt: 2,
        created: expect.any(String),
      },
    ]);
    expect(await DB.getRun(planRun.id)).toMatchObject({ reason: 'timeout', output: null });
    expect(await listener.waitFor(ticket.id, 2)).toEqual([
      event(ticket, planRun, 'plan'),
      event(ticket, after.runs[1], 'plan'),
    ]);

    await sleep(SWEEPS);

    expect(await listener.settled(ticket.id)).toHaveLength(2);
  });

  it('should time out the open review run of a ticket merged on GitHub, and keep the ticket done', async function () {
    const r0: Types.Ticket = await atBuild();
    const [, buildRun] = r0.runs;

    await API.reportRun(r0.id, buildRun.id, outputOf(r0, buildRun, 'code', codeResultOf([pull])));
    await checked(r0.id);
    await deliver(pullRequestEvent(pull, `octocat-${uuid()}`));

    const done: Types.Ticket = await getTicket(r0.id);
    const reviewRun: Types.RunSummary = done.runs[2];

    await DB.backdateRun(reviewRun.id, REQUESTED_OVERDUE);
    await waitForRun(reviewRun.id, 'failed');

    const after: Types.Ticket = await getTicket(r0.id);

    // NOTE: backdating moved the review run first; no run is requested again
    expect({ status: after.status, station: after.station, runs: after.runs }).toEqual({
      status: 'done',
      station: 'deploy',
      runs: [
        {
          ...reviewRun,
          status: 'failed',
          created: expect.any(String),
          finished: expect.any(String),
        },
        done.runs[0],
        done.runs[1],
      ],
    });
    expect(await DB.getRun(reviewRun.id)).toMatchObject({ reason: 'timeout' });
  });

  it('should leave a ticket waiting, not failed, when its plan run times out twice', async function () {
    const ticket: Types.Ticket = await createTicket('R1');

    await DB.backdateRun(ticket.runs[0].id, REQUESTED_OVERDUE);

    const retried: Types.Ticket = await waitForRuns(ticket.id, 2);

    await DB.backdateRun(retried.runs[1].id, REQUESTED_OVERDUE);
    await waitForRun(retried.runs[1].id, 'failed');

    const after: Types.Ticket = await getTicket(ticket.id);

    expect({ status: after.status, station: after.station }).toEqual({
      status: 'waiting',
      station: 'plan',
    });
    expect(after.runs.map(({ status }) => status)).toEqual(['failed', 'failed']);
  });

  it('should time a running run from when it started, not from when it was created', async function () {
    const ticket: Types.Ticket = await createTicket('R1');
    const [planRun] = ticket.runs;

    await API.reportRun(ticket.id, planRun.id, { status: 'running' });
    await DB.backdateRun(planRun.id, 2 * RUNNING_OVERDUE, ['created']);
    await sleep(SWEEPS);

    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'running', reason: null });

    await DB.backdateRun(planRun.id, RUNNING_OVERDUE, ['modified']);

    expect(await waitForRun(planRun.id, 'failed')).toMatchObject({ reason: 'timeout' });
  });

  it('should leave alone a run that finished', async function () {
    const ticket: Types.Ticket = await createTicket('R1');
    const [planRun] = ticket.runs;

    await API.reportRun(ticket.id, planRun.id, outputOf(ticket, planRun, 'plan', planResult));
    await DB.backdateRun(planRun.id, REQUESTED_OVERDUE);

    const before: Types.Ticket = await getTicket(ticket.id);

    await sleep(SWEEPS);

    expect(await getTicket(ticket.id)).toEqual(before);
    expect(await DB.getRun(planRun.id)).toMatchObject({ status: 'succeeded', reason: null });
  });
});
