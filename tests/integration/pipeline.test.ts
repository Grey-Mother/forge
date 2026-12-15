import {
  PipelineStation,
  PipelineCheck,
  Pipeline,
} from '../../src/servers/pipeline/pipeline.types';
import { TicketSummary, TicketList, Ticket } from '../../src/servers/tickets/tickets.types';
import { createTicket, getPipeline, getRunStation, headers } from '../utils/pipeline';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { Common, Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID } from 'crypto';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import { join } from 'path';

afterAll(async function () {
  await API.deleteCreatedTickets();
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

    it('should return the four stations in order, each agent with its title, prompt and on/off state, and the gates with their titles and positions', async function () {
      const { data: body }: AxiosResponse<Pipeline> = await API.getPipeline(headers());
      const examiners: PipelineCheck[] = body.stations.flatMap(
        ({ checks = [], advisors = [] }: PipelineStation) => [...checks, ...advisors],
      );
      const workers: string[] = body.stations.map(({ work }) => work.title);

      expect(body.stations.map(({ key }) => key)).toEqual(['plan', 'build', 'review', 'deploy']);
      expect(workers).toEqual(['Plan agent', 'Build agent', 'Review agent', 'Deploy agent']);
      expect(examiners.map(({ title, enabled }) => ({ title, enabled }))).toEqual([
        { title: 'DoD & scope checker', enabled: true },
        { title: 'Cost estimator', enabled: true },
        { title: 'Silent failure hunter (from ECC)', enabled: true },
        { title: 'Test gap analyzer (from ECC)', enabled: true },
        { title: 'Simplifier', enabled: true },
        { title: 'Standards checker', enabled: true },
        { title: 'TypeScript reviewer (from ECC)', enabled: true },
        { title: 'Postgres reviewer (from ECC)', enabled: true },
        { title: 'Security reviewer (from ECC)', enabled: true },
        { title: 'Standards reviewer', enabled: true },
      ]);
      expect(body.stations[0].work.prompt).toMatch(/^# Planning agent: standing instructions\n\n/);
      expect(body.gates).toEqual([
        { name: 'plan_approval', title: 'Approve plan', after: 'plan' },
        { name: 'code_review', title: 'Check and merge', after: 'review' },
      ]);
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
  let pipeline: Pipeline;

  beforeAll(async function () {
    pipeline = await getPipeline();
  });

  describe('2xx', function () {
    it('should return the pipeline a new ticket was stamped with, the loaded one, and its source on the ticket', async function () {
      const ticket: Ticket = await createTicket('R2');

      const { status, data: body }: AxiosResponse<Pipeline> = await API.getTicketPipeline(
        ticket.id,
        headers(),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: pipeline });
      expect(ticket.pipeline_source).toEqual(pipeline.source);
    });

    it('should list the ticket with its pipeline_source and without its pipeline', async function () {
      const ticket: Ticket = await createTicket('R1');

      const { data: list }: AxiosResponse<TicketList> = await API.listTickets(
        { user_id: ticket.user_id },
        headers(),
      );
      const [summary]: TicketSummary[] = list.data;

      expect(summary).toMatchObject({ id: ticket.id, pipeline_source: pipeline.source });
      expect(summary).not.toHaveProperty('pipeline');
    });

    it("should give the plan run its station of the ticket's pipeline, without the agents that are off", async function () {
      const ticket: Ticket = await createTicket('R2');
      const [planRun] = ticket.stations;
      const expected: PipelineStation = await getRunStation('plan');

      const { status, data: body } = await API.getRunPrompt(ticket.id, planRun.id);

      expect({ status, station: body.station }).toEqual({
        status: HttpStatusCodes.OK,
        station: expected,
      });
      expect(expected.work.title).toEqual('Plan agent');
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
