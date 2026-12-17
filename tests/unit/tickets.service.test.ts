import { TicketFilters, TicketList, TicketSummary } from '../../src/servers/tickets/tickets.types';
import { PipelineAgent, PipelineCheck, Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { RunArtifact, StationRequested, Ticket } from '../../src/servers/tickets/tickets.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { AttachedArtifact, PipelineTicket } from '../../src/servers/tickets/tickets.types';
import { buildPipelineAgent, buildPipelineCheck, buildPipeline } from '../utils/builders';
import { RunPrompt, StationRecord } from '../../src/servers/tickets/tickets.types';
import { buildPipelineTicket, buildRun, buildTicket } from '../utils/builders';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { GitHubClient } from '../../src/integrations/github/github.client';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { RunInstructions } from '../../src/servers/tickets/tickets.types';
import { ConflictError, NotFoundError } from '../../src/helpers/errors';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { buildArtifact, buildArtifactInput } from '../utils/builders';
import { Artifacts, Headers } from '../../src/helpers/constants';
import { RequestContext } from '../../src/middlewares/context';
import { Pagination } from '../../src/middlewares/paginate';
import { logger } from '../../src/helpers/logger';
import { env } from '../../src/helpers/env';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';
import { ZodError } from 'zod';
import { Context } from 'koa';
import { join } from 'path';

// env.ts hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/env', () => ({
  env: { KAFKA_ACKS: -1, KAFKA_STATION_REQUESTED_TOPIC: 'forge.station.requested' },
}));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When publishing station.requested', function () {
  const input: StationRequested = {
    run_id: randomUUID(),
    ticket_id: randomUUID(),
    ticket_key: 'FAC-123',
    station: 'build',
    agent_type: 'code',
    attempt: 2,
    repositories: ['ludeo/forge'],
  };
  const send = vi.fn();
  const producer = { send } as unknown as KafkaProducer;
  const ticketsService: TicketsService = new TicketsService(
    {} as TicketsModel,
    {} as ArtifactsModel,
    producer,
    {} as GitHubClient,
    buildPipeline(),
  );

  let requestId: string;
  let context: RequestContext;

  beforeEach(function () {
    vi.resetAllMocks();

    requestId = randomUUID();
    context = { [Headers.X_REQUEST_ID]: requestId };
  });

  it('should send the event keyed by ticket_key with the request id and the configured acks', async function () {
    const event: StationRequested = await ticketsService.publishStationRequested(context, input);

    expect(event).toEqual(input);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      topic: env.KAFKA_STATION_REQUESTED_TOPIC,
      acks: env.KAFKA_ACKS,
      messages: [
        {
          key: input.ticket_key,
          value: JSON.stringify(input),
          headers: { [Headers.X_REQUEST_ID]: requestId },
        },
      ],
    });
    expect(logger.info).toHaveBeenCalledWith(
      {
        context,
        run_id: input.run_id,
        ticket_id: input.ticket_id,
        ticket_key: input.ticket_key,
        station: input.station,
        attempt: input.attempt,
      },
      expect.any(String),
    );
  });

  it('should share one producer between concurrent calls', async function () {
    const calls: number = 5;
    const runIds: string[] = Array.from({ length: calls }, () => randomUUID());

    const events: StationRequested[] = await Promise.all(
      runIds.map((run_id) => ticketsService.publishStationRequested(context, { ...input, run_id })),
    );

    expect(send).toHaveBeenCalledTimes(calls);
    expect(events.map((event) => event.run_id)).toEqual(runIds);
  });

  it('should send without the header when the request has no id', async function () {
    await ticketsService.publishStationRequested({}, input);

    expect(send.mock.calls[0][0].messages[0].headers).toEqual({});
  });

  it.each([
    { name: 'attempt 0', invalid: { ...input, attempt: 0 } },
    { name: 'a missing run_id', invalid: { ...input, run_id: undefined } },
    { name: 'an unknown agent_type', invalid: { ...input, agent_type: 'deploy' } },
  ])('should log and throw before sending an event with $name', async function ({ invalid }) {
    await expect(
      ticketsService.publishStationRequested(context, invalid as StationRequested),
    ).rejects.toBeInstanceOf(ZodError);

    expect(send).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(ZodError), ticket_key: input.ticket_key }),
      'Failed to publish station.requested',
    );
  });

  it('should let a send error reach the caller', async function () {
    const err: Error = new Error('broker unavailable');
    send.mockRejectedValue(err);

    await expect(ticketsService.publishStationRequested(context, input)).rejects.toBe(err);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err, run_id: input.run_id, ticket_key: input.ticket_key }),
      expect.any(String),
    );
    expect(logger.info).not.toHaveBeenCalled();
  });
});

describe('When getting the prompt of a run', function () {
  const model = {
    getLatestGate: vi.fn(),
    getLatestSucceededOutput: vi.fn(),
    getPipeline: vi.fn(),
  };

  // NOTE: the ticket's copy, which is also the loaded pipeline unless a test stamps another
  const loaded: Pipeline = buildPipeline();
  const ticketsService: TicketsService = new TicketsService(
    model as unknown as TicketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
    loaded,
  );

  // NOTE: an agent of buildPipeline as a run gets it: its system prompt, then its brief filled in
  function runAgentOf(name: string, brief: string): PipelineAgent {
    const agent: PipelineAgent = {
      name,
      title: `The ${name}`,
      description: `What the ${name} does`,
      skills: [],
      system_prompt: `You are the ${name}.\n\n${brief}`,
    };

    return agent;
  }

  // NOTE: the instructions of the loaded pipeline's stations, which have no agent off
  const loadedInstructions: Record<'plan' | 'build' | 'review', RunInstructions> = {
    plan: {
      station: 'plan',
      max_rounds: 2,
      work: runAgentOf('planner', 'You work at plan.\n\nFix what checks find, up to 2 rounds.'),
      checks: [runAgentOf('dod_scope_checker', 'You are one of 1 checks at plan.')],
      advisors: [runAgentOf('cost_estimator', 'You advise plan.')],
    },
    build: {
      station: 'build',
      max_rounds: 2,
      work: runAgentOf('builder', 'You work at build.\n\nFix what checks find, up to 2 rounds.'),
      checks: [runAgentOf('simplifier', 'You are one of 1 checks at build.')],
    },
    review: {
      station: 'review',
      max_rounds: 1,
      work: runAgentOf('reviewer', 'You work at review.'),
    },
  };

  const context: RequestContext = { [Headers.X_REQUEST_ID]: randomUUID() };
  const ticket: Ticket = buildTicket({
    title: 'Remove the legacy checkout flag',
    description: 'The flag has been fully rolled out since March.',
    dod: ['The flag is removed', 'The config is cleaned up'],
  });
  const task: string = [
    '# Remove the legacy checkout flag',
    'The flag has been fully rolled out since March.',
    '## Done when\n\n- The flag is removed\n- The config is cleaned up',
  ].join('\n\n');

  // NOTE: the agent pod's request for `runId`, with the ticket ticketById read
  function requestFor(read: Ticket, runId: string): Context {
    const ctx = { context, state: { ticket: read }, params: { id: read.id, run_id: runId } };

    return ctx as unknown as Context;
  }

  function promptOf(run: StationRecord, changes: Partial<Ticket> = {}): Promise<RunPrompt> {
    const read: Ticket = { ...ticket, ...changes, stations: [run] };
    const ctx: Context = requestFor(read, run.id);
    const prompt: Promise<RunPrompt> = ticketsService.getRunPrompt(ctx);

    return prompt;
  }

  beforeEach(function () {
    vi.resetAllMocks();
    model.getPipeline.mockResolvedValue(loaded);
  });

  it('should build a plan run task from the ticket', async function () {
    const run: StationRecord = buildRun({ name: 'plan' });
    const expected: RunPrompt = { task, instructions: loadedInstructions.plan };

    const prompt: RunPrompt = await promptOf(run);

    expect(prompt).toEqual(expected);
    expect(model.getPipeline).toHaveBeenCalledWith(ticket.id);
    expect(model.getLatestGate).toHaveBeenCalledWith(
      ticket.id,
      'plan_approval',
      'changes_requested',
    );
  });

  it('should add the comment of a plan approval that asked for changes', async function () {
    const run: StationRecord = buildRun({ name: 'plan', attempt: 2 });
    const comment: string = 'Keep the flag in the admin panel.';
    const expected: RunPrompt = {
      task: `${task}\n\n## Changes requested on the last plan\n\n${comment}`,
      instructions: loadedInstructions.plan,
    };

    model.getLatestGate.mockResolvedValue({ comment });

    const prompt: RunPrompt = await promptOf(run);

    expect(prompt).toEqual(expected);
  });

  it.each([
    { name: 'code', station: 'build', from: 'plan' },
    { name: 'review', station: 'review', from: 'build' },
  ] as const)(
    'should give a $name run the latest succeeded $from output',
    async function ({ station, from }) {
      const run: StationRecord = buildRun({ name: station });
      const output: Record<string, unknown> = { status: 'succeeded', result: { from } };
      const expected: RunPrompt = { ...output, instructions: loadedInstructions[station] };

      model.getLatestSucceededOutput.mockResolvedValue(output);

      const prompt: RunPrompt = await promptOf(run);

      expect(prompt).toEqual(expected);
      expect(model.getLatestSucceededOutput).toHaveBeenCalledWith(ticket.id, from);
    },
  );

  it('should quietly give the build run of an R0 ticket, which skipped plan, the task', async function () {
    const run: StationRecord = buildRun({ name: 'build' });
    const expected: RunPrompt = { task, instructions: loadedInstructions.build };

    model.getLatestSucceededOutput.mockResolvedValue(undefined);

    const prompt: RunPrompt = await promptOf(run, { risk: { level: 'R0' } });

    expect(prompt).toEqual(expected);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'R1', changes: { risk: { level: 'R1' } } },
    { name: 'R3', changes: { risk: { level: 'R3' } } },
    { name: 'no risk', changes: {} },
  ] as const)(
    'should give a build run on $name without a succeeded plan the task, and warn',
    async function ({ changes }) {
      const run: StationRecord = buildRun({ name: 'build' });
      const expected: RunPrompt = { task, instructions: loadedInstructions.build };

      model.getLatestSucceededOutput.mockResolvedValue(undefined);

      const prompt: RunPrompt = await promptOf(run, changes);

      expect(prompt).toEqual(expected);
      expect(logger.warn).toHaveBeenCalledWith(
        { context, ticket_id: ticket.id, run_id: run.id },
        expect.any(String),
      );
    },
  );

  it('should answer not found for a review run with no succeeded code output', async function () {
    const run: StationRecord = buildRun({ name: 'review' });

    model.getLatestSucceededOutput.mockResolvedValue(undefined);

    await expect(promptOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has no prompt`));
  });

  it("should give the run its station of the ticket's copy, without the agents that are off", async function () {
    const run: StationRecord = buildRun({ name: 'build' });
    const output: Record<string, unknown> = { status: 'succeeded' };
    const work: PipelineAgent = buildPipelineAgent('builder');
    const checkOn: PipelineCheck = buildPipelineCheck('standards');
    const checkOff: PipelineCheck = buildPipelineCheck('simplifier', false);
    const advisor: PipelineCheck = buildPipelineCheck('cost_estimator');
    const advisorOff: PipelineCheck = buildPipelineCheck('doc_advisor', false);
    const copy: Pipeline = buildPipeline({
      stations: [
        { key: 'plan', max_rounds: 2, work: buildPipelineAgent('planner') },
        {
          key: 'build',
          max_rounds: 3,
          work,
          checks: [checkOn, checkOff],
          advisors: [advisorOff, advisor],
        },
        { key: 'review', max_rounds: 1, work: buildPipelineAgent('reviewer') },
        { key: 'deploy', max_rounds: 2, work: buildPipelineAgent('promoter') },
      ],
    });

    const expected: RunPrompt = {
      ...output,
      instructions: {
        station: 'build',
        max_rounds: 3,
        work: runAgentOf('builder', 'You work at build.\n\nFix what checks find, up to 3 rounds.'),
        checks: [runAgentOf('standards', 'You are one of 1 checks at build.')],
        advisors: [runAgentOf('cost_estimator', 'You advise build.')],
      },
    };

    model.getPipeline.mockResolvedValue(copy);
    model.getLatestSucceededOutput.mockResolvedValue(output);

    const prompt: RunPrompt = await promptOf(run);

    expect(prompt).toEqual(expected);
  });

  it('should leave out the checks of a station whose checks are all off', async function () {
    const run: StationRecord = buildRun({ name: 'plan' });
    const work: PipelineAgent = buildPipelineAgent('planner');
    const copy: Pipeline = buildPipeline({
      stations: [
        { key: 'plan', max_rounds: 2, work, checks: [buildPipelineCheck('dod', false)] },
        { key: 'build', max_rounds: 2, work: buildPipelineAgent('builder') },
        { key: 'review', max_rounds: 1, work: buildPipelineAgent('reviewer') },
        { key: 'deploy', max_rounds: 2, work: buildPipelineAgent('promoter') },
      ],
    });

    const expected: RunPrompt = {
      task,
      instructions: {
        station: 'plan',
        max_rounds: 2,
        work: runAgentOf('planner', 'You work at plan.'),
      },
    };

    model.getPipeline.mockResolvedValue(copy);

    const prompt: RunPrompt = await promptOf(run);

    expect(prompt).toEqual(expected);
  });

  it("should warn about a missing plan by the ticket's copy, not the loaded pipeline", async function () {
    const run: StationRecord = buildRun({ name: 'build' });
    const copy: Pipeline = buildPipeline({
      risks: {
        R0: { gates: [] },
        R1: { skip: ['plan'], gates: [] },
        R2: { gates: [] },
        R3: { gates: [] },
      },
    });

    model.getPipeline.mockResolvedValue(copy);
    model.getLatestSucceededOutput.mockResolvedValue(undefined);

    await promptOf(run, { risk: { level: 'R1' } });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('should answer not found for a station no agent runs', async function () {
    const run: StationRecord = buildRun({ name: 'deploy' });

    await expect(promptOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has no prompt`));
  });

  it.each([
    { name: 'succeeded', status: 'succeeded' },
    { name: 'was incomplete', status: 'incomplete' },
    { name: 'failed', status: 'failed' },
  ] as const)('should answer not found for a run that $name', async function ({ status }) {
    const run: StationRecord = buildRun({ name: 'plan', status });

    await expect(promptOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has ended`));
  });

  it('should answer not found for a requested run of a cancelled ticket', async function () {
    const run: StationRecord = buildRun({ name: 'plan', status: 'requested' });

    await expect(promptOf(run, { status: 'cancelled' })).rejects.toEqual(
      new NotFoundError(`Ticket '${ticket.id}' was cancelled`),
    );

    expect(model.getLatestGate).not.toHaveBeenCalled();
  });

  it('should answer not found for a requested run of a done ticket', async function () {
    const run: StationRecord = buildRun({ name: 'review', status: 'requested' });

    await expect(promptOf(run, { status: 'done', station: 'deploy' })).rejects.toEqual(
      new NotFoundError(`Ticket '${ticket.id}' is done`),
    );

    expect(model.getLatestSucceededOutput).not.toHaveBeenCalled();
  });

  it('should answer not found for a run of another ticket', async function () {
    const runId: string = randomUUID();
    const read: Ticket = { ...ticket, stations: [buildRun()] };
    const ctx: Context = requestFor(read, runId);

    await expect(ticketsService.getRunPrompt(ctx)).rejects.toEqual(
      new NotFoundError(`Run '${runId}' does not exist`),
    );
  });

  describe('When the build run follows a succeeded one (a fix run)', function () {
    const branch: string = 'agent/1f0c';
    const repo: string = 'Grey-Mother/forge';
    const url: string = `https://github.com/${repo}/pull/7`;
    const comment: string = 'Keep the flag in the admin panel.';
    const merged: string = '2026-12-15T00:00:00Z';
    const planOutput: Record<string, unknown> = {
      status: 'succeeded',
      task: 'The plan task',
      result: { repos: [{ repo, access: 'write' }], plan_md: '# Plan' },
    };

    const pullRequests: Ticket['pull_requests'] = [
      { repo, number: 7, url },
      { repo: 'Grey-Mother/agent', number: 3, url: 'https://x/3', merged },
    ];

    let built: StationRecord;
    let run: StationRecord;

    // NOTE: the outputs the model answers by station; build's carries the pull requests' branch
    function outputs(plan?: Record<string, unknown>, build?: Record<string, unknown>): void {
      const byStation: Record<string, Record<string, unknown> | undefined> = { plan, build };

      model.getLatestSucceededOutput.mockImplementation((_id: string, name: string) =>
        Promise.resolve(byStation[name]),
      );
    }

    function fixPromptOf(changes: Partial<Ticket> = {}): Promise<RunPrompt> {
      const read: Ticket = {
        ...ticket,
        pull_requests: pullRequests,
        stations: [built, run],
        ...changes,
      };

      const ctx: Context = requestFor(read, run.id);
      const prompt: Promise<RunPrompt> = ticketsService.getRunPrompt(ctx);

      return prompt;
    }

    beforeEach(function () {
      built = buildRun({ name: 'build', status: 'succeeded', attempt: 1 });
      run = buildRun({ name: 'build', status: 'requested', attempt: 2 });
    });

    it('should give the plan output with the comment in its task and result.fix', async function () {
      const expected: RunPrompt = {
        ...planOutput,
        task: `The plan task\n\n## Changes requested at code review\n\n${comment}`,
        result: {
          repos: [{ repo, access: 'write' }],
          plan_md: '# Plan',
          fix: { branch, pull_requests: [{ repo, url }] },
        },
        instructions: loadedInstructions.build,
      };

      outputs(planOutput, { status: 'succeeded', result: { branch } });
      model.getLatestGate.mockResolvedValue({ comment });

      const prompt: RunPrompt = await fixPromptOf();

      expect(prompt).toEqual(expected);
      expect(model.getLatestGate).toHaveBeenCalledWith(
        ticket.id,
        'code_review',
        'changes_requested',
      );
    });

    it('should give a retry of a fix run the same prompt and fix', async function () {
      const failed: StationRecord = buildRun({ name: 'build', status: 'failed', attempt: 2 });
      const expected: RunPrompt = {
        ...planOutput,
        task: `The plan task\n\n## Changes requested at code review\n\n${comment}`,
        result: {
          repos: [{ repo, access: 'write' }],
          plan_md: '# Plan',
          fix: { branch, pull_requests: [{ repo, url }] },
        },
        instructions: loadedInstructions.build,
      };

      run = buildRun({ name: 'build', status: 'requested', attempt: 3 });
      outputs(planOutput, { status: 'succeeded', result: { branch } });
      model.getLatestGate.mockResolvedValue({ comment });

      const prompt: RunPrompt = await fixPromptOf({ stations: [built, failed, run] });

      expect(prompt).toEqual(expected);
    });

    it('should answer not found, and log no error, for a fix run whose ticket was merged on GitHub', async function () {
      const mergedPulls: Ticket['pull_requests'] = [{ repo, number: 7, url, merged }];

      await expect(
        fixPromptOf({ status: 'done', station: 'deploy', pull_requests: mergedPulls }),
      ).rejects.toEqual(new NotFoundError(`Ticket '${ticket.id}' is done`));

      expect(model.getLatestSucceededOutput).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should keep the task when the code review has no comment', async function () {
      const expected: RunPrompt = {
        ...planOutput,
        result: {
          repos: [{ repo, access: 'write' }],
          plan_md: '# Plan',
          fix: { branch, pull_requests: [{ repo, url }] },
        },
        instructions: loadedInstructions.build,
      };

      outputs(planOutput, { status: 'succeeded', result: { branch } });
      model.getLatestGate.mockResolvedValue({});

      const prompt: RunPrompt = await fixPromptOf();

      expect(prompt).toEqual(expected);
    });

    it('should give an R0 ticket, which skipped plan, the task and result.fix', async function () {
      const expected: RunPrompt = {
        task: `${task}\n\n## Changes requested at code review\n\n${comment}`,
        result: { fix: { branch, pull_requests: [{ repo, url }] } },
        instructions: loadedInstructions.build,
      };

      outputs(undefined, { status: 'succeeded', result: { branch } });
      // NOTE: the plan_approval read of the planless task comes first, then the code_review one
      model.getLatestGate.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ comment });

      const prompt: RunPrompt = await fixPromptOf({ risk: { level: 'R0' } });

      expect(prompt).toEqual(expected);
    });

    it.each([
      {
        name: 'the build run has no output',
        plan: planOutput,
        build: undefined,
        pulls: pullRequests,
        problem: 'no build output',
        reads: 1,
      },
      {
        name: 'the build output has no branch',
        plan: planOutput,
        build: { status: 'succeeded', result: {} },
        pulls: pullRequests,
        problem: 'no branch',
        reads: 1,
      },
      {
        name: 'every pull request is merged',
        plan: planOutput,
        build: { status: 'succeeded', result: { branch } },
        pulls: [{ repo, number: 7, url, merged }],
        problem: 'no unmerged pull request',
        reads: 0,
      },
      {
        name: 'the plan output has no task',
        plan: { status: 'succeeded', result: { plan_md: '# Plan' } },
        build: { status: 'succeeded', result: { branch } },
        pulls: pullRequests,
        problem: 'no readable task or result',
        reads: 2,
      },
    ])(
      'should answer not found and log when $name',
      async function ({ plan, build, pulls, problem, reads }) {
        outputs(plan, build);

        await expect(fixPromptOf({ pull_requests: pulls })).rejects.toEqual(
          new NotFoundError(`Run '${run.id}' has no fix input: ${problem}`),
        );

        expect(logger.error).toHaveBeenCalledWith(
          { context, ticket_id: ticket.id, ticket_key: ticket.key, run_id: run.id, problem },
          'A fix run has no input',
        );
        expect(model.getLatestSucceededOutput).toHaveBeenCalledTimes(reads);
      },
    );
  });
});

describe("When compiling a run's instructions from the chart's pipeline.yaml", function () {
  const seedPath: string = join(__dirname, '../../chart/forge/pipeline.yaml');
  let seed: Pipeline;
  let ticketsService: TicketsService;

  beforeAll(async function () {
    seed = await new PipelineService().load(seedPath);
    ticketsService = new TicketsService(
      {} as TicketsModel,
      {} as ArtifactsModel,
      {} as KafkaProducer,
      {} as GitHubClient,
      seed,
    );
  });

  function instructionsOf(key: StationRecord['name']): RunInstructions {
    const run: StationRecord = buildRun({ name: key });
    const instructions: RunInstructions = ticketsService['getRunInstructions'](seed, run);

    return instructions;
  }

  it('should leave no placeholder in the system prompt of any agent of any station', function () {
    const prompts: string[] = seed.stations.flatMap(({ key }) => {
      const { work, checks = [], advisors = [] }: RunInstructions = instructionsOf(key);
      const texts: string[] = [work, ...checks, ...advisors].map(
        ({ system_prompt }) => system_prompt,
      );

      return texts;
    });

    expect(prompts).toHaveLength(14);
    expect(prompts.filter((prompt) => /\{[A-Za-z0-9_]+\}/.test(prompt))).toEqual([]);
  });

  it.each([
    { station: 'plan', rework: true },
    { station: 'build', rework: true },
    { station: 'review', rework: false },
    { station: 'deploy', rework: false },
  ] as const)(
    'should give the $station worker the rework brief: $rework (a check on and more than one round)',
    function ({ station, rework }) {
      const { work }: RunInstructions = instructionsOf(station);

      expect(work.system_prompt.includes('## When checks ask for changes')).toBe(rework);
    },
  );
});

describe('When listing tickets', function () {
  const list = vi.fn();
  const ticketsModel = { list } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
    buildPipeline(),
  );

  let pagination: Pagination;
  let filters: TicketFilters;
  let ctx: Context;
  let data: TicketSummary[];
  let total: number;

  beforeEach(function () {
    vi.resetAllMocks();

    pagination = { page: 3, limit: 2, offset: 4, sort: 'asc', sortBy: 'modified' };
    filters = { status: 'ready', user_id: randomUUID() };
    ctx = { state: { pagination } } as Context;
    data = [{ id: randomUUID() } as TicketSummary];
    total = 7;

    list.mockResolvedValue({ data, total });
  });

  it('should list with the filters and the pagination and build the metadata', async function () {
    const expected: TicketList = {
      metadata: { limit: pagination.limit, page: pagination.page, total },
      data,
    };

    expect(await ticketsService.listTickets(ctx, filters)).toEqual(expected);

    expect(list).toHaveBeenCalledWith(filters, pagination);
  });

  it('should put metadata before data', async function () {
    expect(Object.keys(await ticketsService.listTickets(ctx, filters))).toEqual([
      'metadata',
      'data',
    ]);
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    list.mockRejectedValue(err);

    await expect(ticketsService.listTickets(ctx, filters)).rejects.toBe(err);
  });
});

describe('When deleting a ticket', function () {
  const getByIdForUpdate: Mock = vi.fn();
  const finishRuns: Mock = vi.fn();
  const deleteById: Mock = vi.fn();
  const locked: object = { getByIdForUpdate, finishRuns, deleteById };

  // NOTE: runs the work with the mocks, as the model bound to the transaction
  const transaction: Mock = vi.fn((work: (model: TicketsModel) => unknown) =>
    work(locked as TicketsModel),
  );

  const ticketsModel: TicketsModel = { transaction } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
    buildPipeline(),
  );

  let ticket: PipelineTicket;

  beforeEach(function () {
    vi.clearAllMocks();

    ticket = buildPipelineTicket({ stations: [buildRun({ status: 'running' })] });

    getByIdForUpdate.mockResolvedValue(ticket);
    deleteById.mockResolvedValue(true);
  });

  it('should lock the ticket, finish its runs, then delete it', async function () {
    await expect(ticketsService.deleteTicketById(ticket.id)).resolves.toBeUndefined();

    const [lockOrder]: number[] = getByIdForUpdate.mock.invocationCallOrder;
    const [finishOrder]: number[] = finishRuns.mock.invocationCallOrder;
    const [deleteOrder]: number[] = deleteById.mock.invocationCallOrder;

    expect(transaction).toHaveBeenCalledOnce();
    expect(getByIdForUpdate).toHaveBeenCalledExactlyOnceWith(ticket.id, false);
    expect(finishRuns).toHaveBeenCalledExactlyOnceWith(ticket.id);
    expect(deleteById).toHaveBeenCalledExactlyOnceWith(ticket.id);
    expect(lockOrder).toBeLessThan(finishOrder);
    expect(finishOrder).toBeLessThan(deleteOrder);
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    deleteById.mockRejectedValue(err);

    await expect(ticketsService.deleteTicketById(ticket.id)).rejects.toBe(err);

    expect(deleteById).toHaveBeenCalledWith(ticket.id);
  });

  it('should reject with NotFoundError and change nothing when the ticket does not exist', async function () {
    getByIdForUpdate.mockResolvedValue(undefined);

    await expect(ticketsService.deleteTicketById(ticket.id)).rejects.toEqual(
      new NotFoundError(`Ticket '${ticket.id}' does not exist`),
    );

    expect(finishRuns).not.toHaveBeenCalled();
    expect(deleteById).not.toHaveBeenCalled();
  });
});

describe('When attaching an artifact to a ticket', function () {
  const getByIdForUpdate: Mock = vi.fn();
  const getById: Mock = vi.fn();
  const hasArtifact: Mock = vi.fn();
  const countArtifacts: Mock = vi.fn();
  const attachArtifact: Mock = vi.fn();
  const locked: object = {
    getByIdForUpdate,
    hasArtifact,
    countArtifacts,
    attachArtifact,
  };

  // NOTE: runs the work with the mocks, as the model bound to the transaction
  const transaction: Mock = vi.fn((work: (model: TicketsModel) => unknown) =>
    work(locked as TicketsModel),
  );

  const ticketsModel: TicketsModel = { transaction } as unknown as TicketsModel;
  const artifactsModel: ArtifactsModel = { getById } as unknown as ArtifactsModel;
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    artifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
    buildPipeline(),
  );

  let ticket: PipelineTicket;
  let artifact: Artifact;
  let userId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.clearAllMocks();

    userId = randomUUID();
    ticket = buildPipelineTicket();
    artifact = { id: randomUUID() } as Artifact;
    ctx = { params: { id: ticket.id }, get: () => userId } as unknown as Context;

    getByIdForUpdate.mockResolvedValue(ticket);
    getById.mockResolvedValue(artifact);
    hasArtifact.mockResolvedValue(false);
    countArtifacts.mockResolvedValue(0);
  });

  it('should lock the ticket, save the link for the user in X-User-Id and say it was created', async function () {
    const expected: AttachedArtifact = { artifact, created: true };

    const result: AttachedArtifact = await ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    expect(result).toEqual(expected);
    expect(getByIdForUpdate).toHaveBeenCalledWith(ticket.id, false);
    expect(attachArtifact).toHaveBeenCalledWith(ticket.id, artifact.id, userId);
  });

  it('should save the last link the limit allows', async function () {
    const expected: AttachedArtifact = { artifact, created: true };
    const last: number = Artifacts.MAX_PER_TICKET - 1;
    countArtifacts.mockResolvedValue(last);

    const result: AttachedArtifact = await ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    expect(result).toEqual(expected);
    expect(attachArtifact).toHaveBeenCalledTimes(1);
  });

  it('should say an artifact the ticket has was not created and save nothing, even at the limit', async function () {
    const expected: AttachedArtifact = { artifact, created: false };
    hasArtifact.mockResolvedValue(true);
    countArtifacts.mockResolvedValue(Artifacts.MAX_PER_TICKET);

    const result: AttachedArtifact = await ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    expect(result).toEqual(expected);
    expect(hasArtifact).toHaveBeenCalledWith(ticket.id, artifact.id);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should reject with ConflictError and save nothing when the ticket is full', async function () {
    const expected: ConflictError = new ConflictError(
      `Ticket '${ticket.id}' has ${Artifacts.MAX_PER_TICKET} artifacts`,
    );

    countArtifacts.mockResolvedValue(Artifacts.MAX_PER_TICKET);

    const result: Promise<AttachedArtifact> = ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    await expect(result).rejects.toEqual(expected);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should reject with NotFoundError when the ticket does not exist', async function () {
    const expected: NotFoundError = new NotFoundError(`Ticket '${ticket.id}' does not exist`);
    getByIdForUpdate.mockResolvedValue(undefined);

    const result: Promise<AttachedArtifact> = ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    await expect(result).rejects.toEqual(expected);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should reject with NotFoundError when the artifact does not exist', async function () {
    const expected: NotFoundError = new NotFoundError(`Artifact '${artifact.id}' does not exist`);
    getById.mockResolvedValue(undefined);

    const result: Promise<AttachedArtifact> = ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    await expect(result).rejects.toEqual(expected);
    expect(getById).toHaveBeenCalledWith(artifact.id);
    expect(attachArtifact).not.toHaveBeenCalled();
  });
});

describe('When removing an artifact from a ticket', function () {
  const getByIdForUpdate: Mock = vi.fn();
  const detachArtifact: Mock = vi.fn();
  const locked: object = { getByIdForUpdate, detachArtifact };
  // NOTE: runs the work with the mocks, as the model bound to the transaction
  const transaction: Mock = vi.fn();
  const ticketsModel: TicketsModel = { transaction } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
    buildPipeline(),
  );

  let artifactId: string;
  let ticketId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    ticketId = randomUUID();
    artifactId = randomUUID();
    ctx = {
      params: { id: ticketId, artifact_id: artifactId },
      state: { user: { role: 'member' } },
    } as unknown as Context;

    transaction.mockImplementation((work: (model: TicketsModel) => unknown) =>
      work(locked as TicketsModel),
    );

    getByIdForUpdate.mockResolvedValue(buildPipelineTicket({ id: ticketId }));
  });

  it('should delete the link of the ticket and the artifact in the path', async function () {
    detachArtifact.mockResolvedValue(true);

    const result: Promise<void> = ticketsService.detachArtifact(ctx);

    await expect(result).resolves.toBeUndefined();
    expect(getByIdForUpdate).toHaveBeenCalledWith(ticketId, false);
    expect(detachArtifact).toHaveBeenCalledWith(ticketId, artifactId);
  });

  it('should reject with NotFoundError when the ticket does not have the artifact', async function () {
    const expected: NotFoundError = new NotFoundError(
      `Artifact '${artifactId}' is not attached to ticket '${ticketId}'`,
    );

    detachArtifact.mockResolvedValue(false);

    const result: Promise<void> = ticketsService.detachArtifact(ctx);

    await expect(result).rejects.toEqual(expected);
  });
});

describe('When saving the artifacts of a run report', function () {
  const createOrGet: Mock = vi.fn();
  const artifacts: Mock = vi.fn();
  const hasArtifact: Mock = vi.fn();
  const attachArtifact: Mock = vi.fn();
  const countArtifacts: Mock = vi.fn();
  const artifactsModel: ArtifactsModel = { createOrGet } as unknown as ArtifactsModel;
  const model: TicketsModel = {
    artifacts,
    hasArtifact,
    attachArtifact,
    countArtifacts,
  } as unknown as TicketsModel;

  const ticketsService: TicketsService = new TicketsService(
    {} as TicketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
    buildPipeline(),
  );

  let item: CreateArtifactInput;
  let artifact: Artifact;
  let ticketId: string;

  beforeEach(function () {
    vi.resetAllMocks();

    ticketId = randomUUID();
    item = buildArtifactInput();
    artifact = buildArtifact(item);

    artifacts.mockReturnValue(artifactsModel);
    hasArtifact.mockResolvedValue(false);
    countArtifacts.mockResolvedValue(0);
  });

  it('should save a new artifact and attach it, both as the agent', async function () {
    createOrGet.mockResolvedValue(artifact);

    const saved: RunArtifact[] = await ticketsService.saveRunArtifacts(model, ticketId, [item]);

    expect(saved).toEqual([{ id: artifact.id, ...item }]);
    expect(createOrGet).toHaveBeenCalledWith(item, Artifacts.AGENT_USER_ID);
    expect(attachArtifact).toHaveBeenCalledWith(ticketId, artifact.id, Artifacts.AGENT_USER_ID);
  });

  it('should attach the artifact that already has the url and answer it as saved', async function () {
    const sent: CreateArtifactInput = { ...item, name: 'Another name' };

    createOrGet.mockResolvedValue(artifact);

    const saved: RunArtifact[] = await ticketsService.saveRunArtifacts(model, ticketId, [sent]);

    const { id, type, name, url }: Artifact = artifact;

    expect(saved).toEqual([{ id, type, name, url }]);
    expect(attachArtifact).toHaveBeenCalledWith(ticketId, id, Artifacts.AGENT_USER_ID);
  });

  it('should save no new link for an artifact the ticket already has', async function () {
    createOrGet.mockResolvedValue(artifact);
    hasArtifact.mockResolvedValue(true);

    await ticketsService.saveRunArtifacts(model, ticketId, [item]);

    expect(hasArtifact).toHaveBeenCalledWith(ticketId, artifact.id);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should save the items sorted by url, keeping the first of a repeated url, and answer each as saved', async function () {
    const later: CreateArtifactInput = { ...item, url: `https://b.example.com/${randomUUID()}` };
    const earlier: CreateArtifactInput = { ...item, url: `https://a.example.com/${randomUUID()}` };
    const repeat: CreateArtifactInput = { ...later, name: 'Repeat' };

    const earlierArtifact: Artifact = buildArtifact(earlier);
    const laterArtifact: Artifact = buildArtifact(later);

    createOrGet.mockResolvedValueOnce(earlierArtifact).mockResolvedValueOnce(laterArtifact);

    const saved: RunArtifact[] = await ticketsService.saveRunArtifacts(model, ticketId, [
      later,
      earlier,
      repeat,
    ]);

    expect(createOrGet.mock.calls).toEqual([
      [earlier, Artifacts.AGENT_USER_ID],
      [later, Artifacts.AGENT_USER_ID],
    ]);
    expect(saved).toEqual([
      { id: laterArtifact.id, ...later },
      { id: earlierArtifact.id, ...earlier },
      { id: laterArtifact.id, ...later },
    ]);
  });

  it('should reject with ConflictError when the ticket is full', async function () {
    const expected: ConflictError = new ConflictError(
      `Ticket '${ticketId}' has ${Artifacts.MAX_PER_TICKET} artifacts`,
    );

    createOrGet.mockResolvedValue(artifact);
    countArtifacts.mockResolvedValue(Artifacts.MAX_PER_TICKET);

    const saved: Promise<RunArtifact[]> = ticketsService.saveRunArtifacts(model, ticketId, [item]);

    await expect(saved).rejects.toEqual(expected);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should write nothing for an empty list', async function () {
    const saved: RunArtifact[] = await ticketsService.saveRunArtifacts(model, ticketId, []);

    expect(saved).toEqual([]);
    expect(createOrGet).not.toHaveBeenCalled();
    expect(attachArtifact).not.toHaveBeenCalled();
  });
});
