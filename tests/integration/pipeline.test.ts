import { TicketSummary, StationRecord, RunPrompt } from '../../src/servers/tickets/tickets.types';
import { createTicket, getPipeline, getRunStation, getTicket } from '../utils/pipeline';
import { TicketList, OpenGate, Ticket } from '../../src/servers/tickets/tickets.types';
import { PipelineStation, Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { openGateOf, headers, stateOf, succeed } from '../utils/pipeline';
import { PipelineCheck } from '../../src/servers/pipeline/pipeline.types';
import { Common, Headers } from '../../src/helpers/constants';
import { buildPipelineSource } from '../utils/builders';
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
  const path: string = join(__dirname, '../../chart/forge/pipeline.json');

  describe('2xx', function () {
    it('should return the loaded pipeline in its resolved form', async function () {
      const expected: Pipeline = await new PipelineService().load(path);

      const { status, data: body }: AxiosResponse<Pipeline> = await API.getPipeline(headers());

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
    });
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'without X-Request-Id',
        sent: { [Headers.X_USER_ID]: randomUUID() },
        description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
      },
      {
        name: 'without X-User-Id',
        sent: { [Headers.X_REQUEST_ID]: randomUUID() },
        description: `["headers should have required property '${Headers.X_USER_ID}'"]`,
      },
      {
        name: 'with an empty X-User-Id',
        sent: { [Headers.X_REQUEST_ID]: randomUUID(), [Headers.X_USER_ID]: Common.EMPTY_STRING },
        description: `["headers/${Headers.X_USER_ID} should NOT be shorter than 1 characters"]`,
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

describe('GET /v1/tickets/:id/pipeline', function () {
  let loaded: Pipeline;

  // NOTE: the ticket as the list answers it to its owner, who has this one ticket
  async function listOf(ticket: Ticket): Promise<AxiosResponse<TicketList>> {
    const response: AxiosResponse<TicketList> = await API.listTickets(
      { user_id: ticket.user_id },
      headers(),
    );

    return response;
  }

  function summaryOf(ticket: Ticket): TicketSummary {
    const { stations: _stations, artifacts: _artifacts, ...summary }: Ticket = ticket;

    return summary;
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

  describe('2xx', function () {
    it('should return the pipeline a new ticket was stamped with, the loaded one, and its source on the ticket', async function () {
      const ticket: Ticket = await createTicket('R2');

      const { status, data: body }: AxiosResponse<Pipeline> = await API.getTicketPipeline(
        ticket.id,
        headers(),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: loaded });
      expect(ticket.pipeline_source).toEqual(loaded.source);
    });

    it('should list the ticket with its pipeline_source and without its pipeline', async function () {
      const ticket: Ticket = await createTicket('R1');
      const summary: TicketSummary = summaryOf(ticket);

      const { status, data: body }: AxiosResponse<TicketList> = await listOf(ticket);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: listed(summary) });
      expect(summary.pipeline_source).toEqual(loaded.source);
    });

    it("should give the plan run its station of the ticket's pipeline, without the agents that are off", async function () {
      const ticket: Ticket = await createTicket('R2');
      const [planRun]: StationRecord[] = ticket.stations;
      const expected: PipelineStation = await getRunStation('plan');

      const { status, data: body }: AxiosResponse<RunPrompt> = await API.getRunPrompt(
        ticket.id,
        planRun.id,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { task: expect.any(String), station: expected },
      });
    });
  });

  // NOTE: the copy is written through the database: no API changes a ticket's pipeline once it is stamped
  describe('When the ticket has a copy that differs from the loaded pipeline', function () {
    let ticket: Ticket;
    let copy: Pipeline;
    let planWithoutOff: PipelineStation;

    // NOTE: the loaded pipeline with another source, R2 with no gates and every plan check off
    function alter(pipeline: Pipeline): Pipeline {
      const [plan, ...rest]: PipelineStation[] = pipeline.stations;
      const { checks = [] }: PipelineStation = plan;
      const checksOff: PipelineCheck[] = checks.map((check) => ({ ...check, enabled: false }));
      const altered: Pipeline = {
        ...pipeline,
        stations: [{ ...plan, checks: checksOff }, ...rest],
        risks: { ...pipeline.risks, R2: { gates: [] } },
        source: buildPipelineSource(),
      };

      return altered;
    }

    beforeEach(async function () {
      const created: Ticket = await createTicket('R2');
      const { checks: _checks, ...plan }: PipelineStation = await getRunStation('plan');

      copy = alter(loaded);
      planWithoutOff = plan;

      await DB.setTicketPipeline(created.id, copy);

      ticket = await getTicket(created.id);
    });

    it("should return the ticket's copy, not the loaded pipeline, and its source on the ticket", async function () {
      const { status, data: body }: AxiosResponse<Pipeline> = await API.getTicketPipeline(
        ticket.id,
        headers(),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: copy });
      expect(body.source).not.toEqual(loaded.source);
      expect(ticket.pipeline_source).toEqual(copy.source);
    });

    it("should give the plan run the copy's station, without the check the copy turns off", async function () {
      const [planRun]: StationRecord[] = ticket.stations;

      const { status, data: body }: AxiosResponse<RunPrompt> = await API.getRunPrompt(
        ticket.id,
        planRun.id,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { task: expect.any(String), station: planWithoutOff },
      });
    });

    it('should request build with no plan_approval gate once the plan succeeds on R2, as the copy says', async function () {
      const planned: Ticket = await succeed(ticket, 'plan');

      expect(stateOf(planned)).toEqual({ status: 'in_progress', station: 'build' });
      expect(planned.stations.map(({ name, status }) => ({ name, status }))).toEqual([
        { name: 'plan', status: 'succeeded' },
        { name: 'build', status: 'requested' },
      ]);
    });
  });

  // NOTE: a ticket created before forge stamped pipelines; made through the database, as no API removes a copy
  describe('When the ticket has no copy', function () {
    let ticket: Ticket;

    beforeEach(async function () {
      const created: Ticket = await createTicket('R2');

      await DB.setTicketPipeline(created.id, null);

      ticket = await getTicket(created.id);
    });

    it('should return the loaded pipeline', async function () {
      const { status, data: body }: AxiosResponse<Pipeline> = await API.getTicketPipeline(
        ticket.id,
        headers(),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: loaded });
    });

    it('should answer the ticket and the list without pipeline_source', async function () {
      const summary: TicketSummary = summaryOf(ticket);

      const { status, data: body }: AxiosResponse<TicketList> = await listOf(ticket);

      expect(ticket).not.toHaveProperty('pipeline_source');
      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: listed(summary) });
    });

    it('should open plan_approval once the plan succeeds on R2, as the loaded pipeline says', async function () {
      const planned: Ticket = await succeed(ticket, 'plan');
      const gate: OpenGate = openGateOf(planned);

      expect(stateOf(planned)).toEqual({ status: 'waiting', station: 'plan', gate });
      expect(gate.kind).toEqual('plan_approval');
    });
  });

  describe('4xx', function () {
    it('should return 404 for a ticket that does not exist', async function () {
      const ticketId: string = randomUUID();

      const { status, data: body }: AxiosResponse<unknown> = await API.getTicketPipeline(
        ticketId,
        headers(),
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${ticketId}' does not exist` },
      });
    });

    it('should reject a non-uuid id with 400', async function () {
      const { status, data: body }: AxiosResponse<unknown> = await API.getTicketPipeline(
        '__not_a_uuid__',
        headers(),
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/id should match format \\"uuid\\""]' },
      });
    });

    it('should reject a request without X-User-Id with 400', async function () {
      const ticket: Ticket = await createTicket('R1');
      const sent: Record<string, string> = { [Headers.X_REQUEST_ID]: randomUUID() };

      const { status, data: body }: AxiosResponse<unknown> = await API.getTicketPipeline(
        ticket.id,
        sent,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["headers should have required property '${Headers.X_USER_ID}'"]` },
      });
    });
  });
});
