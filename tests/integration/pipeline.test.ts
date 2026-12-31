import { PipelineStation, Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { TicketSummary, RunSummary } from '../../src/servers/tickets/tickets.types';
import { getInstructions, getPipeline, createTicket } from '../utils/pipeline';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { TicketList, Ticket } from '../../src/servers/tickets/tickets.types';
import { buildPipelineConfig, buildInstructions } from '../utils/builders';
import { RunInstructions } from '../../src/servers/tickets/tickets.types';
import { PipelineCheck } from '../../src/servers/pipeline/pipeline.types';
import { headers, stateOf, succeed } from '../utils/pipeline';
import { Common, Headers } from '../../src/helpers/constants';
import { createBacklogTicket, getTicket, summaryOf } from '../utils/pipeline';
import HttpStatusCodes from 'http-status-codes';
import { tearDown } from '../utils/teardown';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import API from '../utils/api';
import DB from '../utils/db';
import { join } from 'path';

afterAll(async function () {
  await tearDown();
});

describe('GET /v1/pipeline', function () {
  // NOTE: the file the running app loaded: ./loadEnv.sh local points PIPELINE_CONFIG_PATH at it
  const path: string = join(__dirname, '../../chart/forge/pipeline.yaml');

  describe('2xx', function () {
    it('should return the loaded pipeline in its resolved form', async function () {
      const expected: Pipeline = await new PipelineService().load(path);

      const { status, data: body }: AxiosResponse<Pipeline> = await API.getPipeline(headers());

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
    });

    it('should keep every key it had, and add only tasks and briefs.station', async function () {
      const text: string = expect.any(String);
      const entry: object = expect.any(Object);
      const { status, data: body }: AxiosResponse<Pipeline> = await API.getPipeline(headers());

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          version: 1,
          defaults: entry,
          briefs: { work: text, rework: text, check: text, advise: text, station: text },
          tasks: { plan: entry, build: entry, review: entry, deploy: entry },
          stations: expect.any(Array),
          gates: expect.any(Array),
          risks: entry,
          config: text,
        },
      });
    });
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'without X-Request-Id',
        sent: { [Headers.X_USER_ID]: randomUUID() },
        description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
      },
    ])('should reject a request $name with 400', async function ({ sent, description }) {
      const { status, data: body }: AxiosResponse<unknown> = await API.getPipeline(sent);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });
  });
});

describe("A ticket's pipeline copy", function () {
  let loaded: Pipeline;

  // NOTE: the ticket as the list answers it to its creator, who has this one ticket
  async function listOf(ticket: Ticket): Promise<AxiosResponse<TicketList>> {
    const response: AxiosResponse<TicketList> = await API.listTickets(
      { user_id: ticket.user_id },
      headers(),
    );

    return response;
  }

  function listed(summary: TicketSummary): TicketList {
    const list: TicketList = {
      metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: Common.DEFAULT_PAGE, total: 1 },
      data: [summary],
    };

    return list;
  }

  beforeAll(async function () {
    loaded = await getPipeline();
  });

  describe('When a ticket is created', function () {
    it('should stamp it with the loaded pipeline, and answer its id, config and version in the list', async function () {
      const ticket: Ticket = await createTicket('R1');
      const summary: TicketSummary = summaryOf(ticket);

      const { status, data: body }: AxiosResponse<TicketList> = await listOf(ticket);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: listed(summary) });
      expect(summary.pipeline).toEqual({
        id: summary.pipeline.id,
        config: loaded.config,
        version: loaded.version,
      });
    });

    it("should give the plan run the instructions of its station of the ticket's pipeline", async function () {
      const ticket: Ticket = await createTicket('R2');
      const [planRun]: RunSummary[] = ticket.runs;
      const expected: RunInstructions = await getInstructions('plan', ticket);
      const { status, data: body }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
        ticket.id,
        planRun.id,
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
    });
  });

  describe('When a backlog ticket was saved under an older pipeline', function () {
    it('should start it on the loaded one, and give its plan run those instructions', async function () {
      const saved: Ticket = await createBacklogTicket('R2');
      const { tasks: _tasks, ...older }: Pipeline = { ...loaded, config: buildPipelineConfig() };

      await DB.setTicketPipeline(saved.id, older as Pipeline);

      const { status, data: started }: AxiosResponse<Ticket> = await API.updateTicket(
        saved.id,
        { status: 'in_progress' },
        headers(),
      );

      const [planRun]: RunSummary[] = started.runs;
      const expected: RunInstructions = await getInstructions('plan', started);
      const { data: instructions }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
        saved.id,
        planRun.id,
      );

      expect(status).toBe(HttpStatusCodes.OK);
      expect(started.pipeline).toEqual(saved.pipeline);
      expect(instructions).toEqual(expected);
    });
  });

  // NOTE: the copy is written through the database: no API changes the pipeline of a ticket that has started
  describe('When the ticket has a copy that differs from the loaded pipeline', function () {
    let ticket: Ticket;
    let copy: Pipeline;

    // NOTE: the loaded pipeline with another config, R2 with no gates and every plan check off
    function alter(pipeline: Pipeline): Pipeline {
      const [plan, ...rest]: PipelineStation[] = pipeline.stations;
      const { checks = [] }: PipelineStation = plan;
      const checksOff: PipelineCheck[] = checks.map((check) => ({ ...check, enabled: false }));
      const altered: Pipeline = {
        ...pipeline,
        stations: [{ ...plan, checks: checksOff }, ...rest],
        risks: { ...pipeline.risks, R2: { gates: [] } },
        config: buildPipelineConfig(),
      };

      return altered;
    }

    beforeEach(async function () {
      const created: Ticket = await createTicket('R2');

      copy = alter(loaded);

      await DB.setTicketPipeline(created.id, copy);

      ticket = await getTicket(created.id);
    });

    it("should answer the copy's config and version on the ticket, not the loaded pipeline's", async function () {
      const expected: Ticket = {
        ...ticket,
        pipeline: { id: ticket.pipeline.id, config: copy.config, version: copy.version },
      };

      const { status, data: body }: AxiosResponse<Ticket> = await API.getTicketById(
        ticket.id,
        headers(),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
      expect(body.pipeline.config).not.toEqual(loaded.config);
    });

    it("should give the plan run the copy's station, without the check the copy turns off", async function () {
      const [planRun]: RunSummary[] = ticket.runs;

      const planWithoutOff: RunInstructions = buildInstructions(copy, 'plan', ticket);
      const { status, data: body }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
        ticket.id,
        planRun.id,
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: planWithoutOff });
      expect(body.system_prompt).not.toContain('<check name="');
    });

    it('should return 404 for the plan run once the copy has no tasks, as one stamped before tasks existed', async function () {
      const [planRun]: RunSummary[] = ticket.runs;
      const { tasks: _tasks, ...stamped }: Pipeline = copy;

      // NOTE: through the database, since no API can stamp a ticket with an older pipeline
      await DB.setTicketPipeline(ticket.id, stamped as Pipeline);

      const { status, data: body }: AxiosResponse<unknown> = await API.getRunInstructions(
        ticket.id,
        planRun.id,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: {
          description: `Ticket '${ticket.id}' has a pipeline without a task for the plan station`,
        },
      });
    });

    it('should request build with no plan_approval gate once the plan succeeds on R2, as the copy says', async function () {
      const planned: Ticket = await succeed(ticket, 'plan');

      expect(stateOf(planned)).toEqual({ status: 'in_progress', station: 'build' });
      expect(planned.runs.map(({ station, status }) => ({ station, status }))).toEqual([
        { station: 'plan', status: 'succeeded' },
        { station: 'build', status: 'requested' },
      ]);
    });
  });
});
