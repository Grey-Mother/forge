import { CreateTicketInput, ArtifactTicket, Ticket } from '../../src/servers/tickets/tickets.types';
import { buildArtifactSummary, buildArtifactInput, buildTicketInput } from '../utils/builders';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { TicketList, TicketSummary } from '../../src/servers/tickets/tickets.types';
import { ArtifactSummary } from '../../src/servers/artifacts/artifacts.types';
import { buildImageInput } from '../utils/builders';
import { Artifacts, Common, Headers } from '../../src/helpers/constants';
import { deleteCreated } from '../utils/teardown';
import HttpStatusCodes from 'http-status-codes';
import { summaryOf } from '../utils/pipeline';
import { randomUUID as uuid } from 'crypto';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import DB from '../utils/db';

afterAll(async function () {
  await deleteCreated();
  await DB.close();
});

describe('POST /v1/tickets/:id/artifacts', function () {
  let artifactInput: CreateArtifactInput;
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let artifact: ArtifactSummary;
  let ticket: Ticket;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    artifactInput = buildArtifactInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    const { data: created }: AxiosResponse<Artifact> = await API.createArtifact(
      artifactInput,
      headers,
    );

    artifact = buildArtifactSummary(created);
  });

  describe('2xx', function () {
    it('should attach the artifact, return it without its content with 201 and show it on the ticket without it', async function () {
      const attachHeaders: Record<string, string> = { ...headers, [Headers.X_USER_ID]: uuid() };
      const input: object = { id: artifact.id };
      const expected: Ticket = { ...ticket, artifacts: [artifact] };
      const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
        ticket.id,
        input,
        attachHeaders,
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: artifact });

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });
    });

    it('should attach an image, and show what it is of and never its content', async function () {
      const { data: image }: AxiosResponse<Artifact> = await API.createArtifact(
        buildImageInput(),
        headers,
      );

      const { content: _content, ...expected }: Artifact = image;
      const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
        ticket.id,
        { id: image.id },
        headers,
      );

      const { data: read }: AxiosResponse<Ticket> = await API.getTicketById(ticket.id, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });
      expect(read).toEqual({ ...ticket, artifacts: [expected] });
    });

    it('should return 200 for an artifact the ticket has, and show it one time', async function () {
      const input: object = { id: artifact.id };
      const expected: Ticket = { ...ticket, artifacts: [artifact] };

      await API.attachArtifact(ticket.id, input, headers);

      const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
        ticket.id,
        input,
        headers,
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: artifact });

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });
    });

    it('should attach one artifact to two tickets and show it on each', async function () {
      const input: object = { id: artifact.id };
      const { data: other }: AxiosResponse<Ticket> = await API.createTicket(ticketInput, headers);

      const responses: AxiosResponse<any>[] = await Promise.all([
        API.attachArtifact(ticket.id, input, headers),
        API.attachArtifact(other.id, input, headers),
      ]);

      const attached: object[] = responses.map(({ status, data: body }) => ({ status, body }));
      const reads: AxiosResponse<any>[] = await Promise.all([
        API.getTicketById(ticket.id, headers),
        API.getTicketById(other.id, headers),
      ]);

      const read: object[] = reads.map(({ status, data: body }) => ({ status, body }));

      expect(attached).toEqual([
        { status: HttpStatusCodes.CREATED, body: artifact },
        { status: HttpStatusCodes.CREATED, body: artifact },
      ]);

      expect(read).toEqual([
        { status: HttpStatusCodes.OK, body: { ...ticket, artifacts: [artifact] } },
        { status: HttpStatusCodes.OK, body: { ...other, artifacts: [artifact] } },
      ]);
    });

    it('should save one link when attaches of the same artifact run in parallel', async function () {
      const attaches: number = 10;
      const input: object = { id: artifact.id };
      const expected: Ticket = { ...ticket, artifacts: [artifact] };
      const responses: AxiosResponse<any>[] = await Promise.all(
        Array.from({ length: attaches }, () => API.attachArtifact(ticket.id, input, headers)),
      );

      const statuses: number[] = responses.map(({ status }) => status).sort();
      const { status, data: body }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect(statuses).toEqual([
        ...Array.from({ length: attaches - 1 }, () => HttpStatusCodes.OK),
        HttpStatusCodes.CREATED,
      ]);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
    });
  });

  describe('4xx', function () {
    it('should return 404 for a ticket that does not exist', async function () {
      const ticketId: string = uuid();
      const input: object = { id: artifact.id };
      const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
        ticketId,
        input,
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${ticketId}' does not exist` },
      });
    });

    it('should return 404 for an artifact that does not exist, and attach nothing', async function () {
      const artifactId: string = uuid();
      const input: object = { id: artifactId };
      const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
        ticket.id,
        input,
        headers,
      );

      const { status: readStatus, data: read }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Artifact '${artifactId}' does not exist` },
      });

      expect({ status: readStatus, body: read }).toEqual({
        status: HttpStatusCodes.OK,
        body: ticket,
      });
    });

    it('should reject a non-uuid ticket id with 400', async function () {
      const input: object = { id: artifact.id };
      const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
        '__not_a_uuid__',
        input,
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/id should match format \\"uuid\\""]' },
      });
    });

    it.each([
      {
        name: 'an id that is not a uuid',
        input: { id: '__not_a_uuid__' },
        description: '["body/id should match format \\"uuid\\""]',
      },
      {
        name: 'an empty body',
        input: {},
        description: `["body should have required property 'id'"]`,
      },
      {
        name: 'an unknown field',
        input: { id: uuid(), type: 'plan' },
        description: `["body should NOT have additional properties 'type'"]`,
      },
    ])('should reject $name with 400', async function ({ input, description }) {
      const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
        ticket.id,
        input,
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });
  });
});

describe('When a ticket reaches its limit of artifacts', function () {
  const LIMIT: number = Artifacts.MAX_PER_TICKET;

  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let artifacts: ArtifactSummary[];
  let allowed: ArtifactSummary[];
  let extra: ArtifactSummary;
  let ticket: Ticket;

  // NOTE: parallel attaches can share a timestamp, so their order on the ticket is not known
  const byId = (a: ArtifactSummary, b: ArtifactSummary): number => a.id.localeCompare(b.id);
  const isCreated = ({ status }: AxiosResponse<any>): boolean => status === HttpStatusCodes.CREATED;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    const created: Artifact[] = await API.createArtifacts(LIMIT + 1, headers);

    artifacts = created.map(buildArtifactSummary);
    allowed = artifacts.slice(0, LIMIT);
    extra = artifacts[LIMIT];
  });

  it('should reject one more artifact with 409 and keep the ticket at the limit', async function () {
    const input: object = { id: extra.id };
    const expected: Ticket = { ...ticket, artifacts: allowed };
    const responses: AxiosResponse<any>[] = await API.attachArtifacts(ticket.id, allowed, headers);
    const statuses: number[] = responses.map(({ status }) => status);
    const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
      ticket.id,
      input,
      headers,
    );

    const { status: readStatus, data: read }: AxiosResponse<any> = await API.getTicketById(
      ticket.id,
      headers,
    );

    expect(statuses).toEqual(Array.from({ length: LIMIT }, () => HttpStatusCodes.CREATED));
    expect({ status, body }).toEqual({
      status: HttpStatusCodes.CONFLICT,
      body: { description: `Ticket '${ticket.id}' has ${LIMIT} artifacts` },
    });

    expect({ status: readStatus, body: read }).toEqual({
      status: HttpStatusCodes.OK,
      body: expected,
    });
  });

  it('should still return 200 for an artifact the full ticket has', async function () {
    const [first]: ArtifactSummary[] = allowed;
    const input: object = { id: first.id };

    await API.attachArtifacts(ticket.id, allowed, headers);

    const { status, data: body }: AxiosResponse<any> = await API.attachArtifact(
      ticket.id,
      input,
      headers,
    );

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: first });
  });

  it('should attach no more than the limit when attaches run in parallel', async function () {
    const responses: AxiosResponse<any>[] = await Promise.all(
      artifacts.map(({ id }: ArtifactSummary) => API.attachArtifact(ticket.id, { id }, headers)),
    );

    const statuses: number[] = responses.map(({ status }) => status).sort();
    const created: AxiosResponse<ArtifactSummary>[] = responses.filter(isCreated);
    const attached: ArtifactSummary[] = created.map(({ data: artifact }) => artifact).sort(byId);
    const expected: Ticket = { ...ticket, artifacts: attached };
    const { status, data: read }: AxiosResponse<Ticket> = await API.getTicketById(
      ticket.id,
      headers,
    );

    const sorted: ArtifactSummary[] = [...read.artifacts].sort(byId);
    const body: Ticket = { ...read, artifacts: sorted };

    expect(statuses).toEqual([
      ...Array.from({ length: LIMIT }, () => HttpStatusCodes.CREATED),
      HttpStatusCodes.CONFLICT,
    ]);

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
  });
});

describe('DELETE /v1/tickets/:id/artifacts/:artifact_id', function () {
  let artifactInput: CreateArtifactInput;
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let artifact: ArtifactSummary;
  let ticket: Ticket;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    artifactInput = buildArtifactInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    const { data: created }: AxiosResponse<Artifact> = await API.createArtifact(
      artifactInput,
      headers,
    );

    artifact = buildArtifactSummary(created);

    await API.attachArtifact(ticket.id, { id: artifact.id }, headers);
  });

  describe('2xx', function () {
    it('should remove the artifact from the ticket, return 204 and keep the artifact', async function () {
      const { status, data: body }: AxiosResponse<any> = await API.detachArtifact(
        ticket.id,
        artifact.id,
        headers,
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });

      const { status: readStatus, data: read }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getArtifactById(
        artifact.id,
        headers,
      );

      expect({ status: readStatus, body: read }).toEqual({
        status: HttpStatusCodes.OK,
        body: ticket,
      });

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...artifact, content: artifactInput.content, tickets: [] },
      });
    });

    it('should leave the artifact on another ticket that has it', async function () {
      const { data: other }: AxiosResponse<Ticket> = await API.createTicket(ticketInput, headers);
      const expected: Ticket = { ...other, artifacts: [artifact] };

      await API.attachArtifact(other.id, { id: artifact.id }, headers);

      const { status, data: body }: AxiosResponse<any> = await API.detachArtifact(
        ticket.id,
        artifact.id,
        headers,
      );

      const { status: readStatus, data: read }: AxiosResponse<any> = await API.getTicketById(
        other.id,
        headers,
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
      expect({ status: readStatus, body: read }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });
    });
  });

  describe('4xx', function () {
    it('should return 404 for a ticket that does not exist', async function () {
      const ticketId: string = uuid();
      const { status, data: body }: AxiosResponse<any> = await API.detachArtifact(
        ticketId,
        artifact.id,
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: {
          description: `Artifact '${artifact.id}' is not attached to ticket '${ticketId}'`,
        },
      });
    });

    it('should return 404 for an artifact the ticket does not have', async function () {
      const otherInput: CreateArtifactInput = buildArtifactInput();
      const { data: other }: AxiosResponse<Artifact> = await API.createArtifact(
        otherInput,
        headers,
      );

      const description: string = `Artifact '${other.id}' is not attached to ticket '${ticket.id}'`;
      const { status, data: body }: AxiosResponse<any> = await API.detachArtifact(
        ticket.id,
        other.id,
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description },
      });
    });

    it('should return 404 when removing an artifact a second time', async function () {
      const description: string = `Artifact '${artifact.id}' is not attached to ticket '${ticket.id}'`;

      await API.detachArtifact(ticket.id, artifact.id, headers);

      const { status, data: body }: AxiosResponse<any> = await API.detachArtifact(
        ticket.id,
        artifact.id,
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description },
      });
    });

    it.each([
      { name: 'ticket id', param: 'id', ids: (): string[] => ['__not_a_uuid__', uuid()] },
      {
        name: 'artifact_id',
        param: 'artifact_id',
        ids: (): string[] => [uuid(), '__not_a_uuid__'],
      },
    ])('should reject a non-uuid $name with 400', async function ({ param, ids }) {
      const [ticketId, artifactId]: string[] = ids();
      const { status, data: body }: AxiosResponse<any> = await API.detachArtifact(
        ticketId,
        artifactId,
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["path/${param} should match format \\"uuid\\""]` },
      });
    });
  });
});

describe('When reading a ticket that has artifacts', function () {
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let artifacts: ArtifactSummary[];
  let userId: string;
  let ticket: Ticket;

  beforeEach(async function () {
    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
    ticketInput = buildTicketInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    const created: Artifact[] = await API.createArtifacts(3, headers);

    artifacts = created.map(buildArtifactSummary);
  });

  it('should return the artifacts in the order they were attached, not created', async function () {
    const [first, second, third]: ArtifactSummary[] = artifacts;
    const attached: ArtifactSummary[] = [third, first, second];
    const expected: Ticket = { ...ticket, artifacts: attached };

    await API.attachArtifacts(ticket.id, attached, headers);

    const { status, data: body }: AxiosResponse<any> = await API.getTicketById(ticket.id, headers);

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
  });

  it('should return the ticket without artifacts in the list', async function () {
    const data: TicketSummary[] = [summaryOf(ticket)];
    const expected: TicketList = {
      metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 1 },
      data,
    };

    await API.attachArtifacts(ticket.id, artifacts, headers);

    const { status, data: body }: AxiosResponse<any> = await API.listTickets(
      { user_id: userId },
      headers,
    );

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
  });
});

describe('When reading an artifact that tickets have', function () {
  let artifactInput: CreateArtifactInput;
  let secondInput: CreateTicketInput;
  let headers: Record<string, string>;
  let firstInput: CreateTicketInput;
  let artifact: Artifact;
  let second: Ticket;
  let first: Ticket;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    firstInput = buildTicketInput();
    secondInput = buildTicketInput();
    artifactInput = buildArtifactInput();
    ({ data: first } = await API.createTicket(firstInput, headers));
    ({ data: second } = await API.createTicket(secondInput, headers));
    ({ data: artifact } = await API.createArtifact(artifactInput, headers));

    await API.attachArtifact(second.id, { id: artifact.id }, headers);
    await API.attachArtifact(first.id, { id: artifact.id }, headers);
  });

  it('should return the tickets in the order it was attached to them, not created', async function () {
    const tickets: ArtifactTicket[] = [second, first].map(
      ({ id, key, title, station, status }) => ({ id, key, title, station, status }),
    );

    const { status, data: body }: AxiosResponse<any> = await API.getArtifactById(
      artifact.id,
      headers,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...artifact, tickets },
    });
  });

  it('should list the artifact with its tickets in the same order', async function () {
    const { data: read }: AxiosResponse<any> = await API.getArtifactById(artifact.id, headers);
    const { data: list }: AxiosResponse<any> = await API.listArtifacts(
      { user_id: artifact.user_id },
      headers,
    );

    const { content: _content, ...listed } = read;

    expect(read.tickets).toHaveLength(2);
    expect(list.data).toEqual([listed]);
  });

  it('should give each listed artifact its own tickets only', async function () {
    const { data: other }: AxiosResponse<any> = await API.createArtifact(
      buildArtifactInput(),
      headers,
    );

    await API.attachArtifact(first.id, { id: other.id }, headers);

    const { data: list }: AxiosResponse<any> = await API.listArtifacts(
      { user_id: artifact.user_id },
      headers,
    );

    const found: Record<string, string[]> = Object.fromEntries(
      list.data.map(({ id, tickets }: any) => [id, tickets.map((ticket: any) => ticket.id)]),
    );

    expect(found).toEqual({ [artifact.id]: [second.id, first.id], [other.id]: [first.id] });
  });
});

describe('When deleting an artifact that tickets have, or a ticket that has artifacts', function () {
  let artifactInput: CreateArtifactInput;
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let artifact: ArtifactSummary;
  let ticket: Ticket;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    artifactInput = buildArtifactInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    const { data: created }: AxiosResponse<Artifact> = await API.createArtifact(
      artifactInput,
      headers,
    );

    artifact = buildArtifactSummary(created);

    await API.attachArtifact(ticket.id, { id: artifact.id }, headers);
  });

  it('should reject deleting the artifact with 409 and keep it on the ticket', async function () {
    const expected: Ticket = { ...ticket, artifacts: [artifact] };
    const { status, data: body }: AxiosResponse<any> = await API.deleteArtifactById(
      artifact.id,
      headers,
    );

    const { status: readStatus, data: read }: AxiosResponse<any> = await API.getTicketById(
      ticket.id,
      headers,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.CONFLICT,
      body: { description: `Artifact '${artifact.id}' is attached to a ticket` },
    });

    expect({ status: readStatus, body: read }).toEqual({
      status: HttpStatusCodes.OK,
      body: expected,
    });
  });

  it('should delete the artifact with 204 after it is removed from the ticket', async function () {
    await API.detachArtifact(ticket.id, artifact.id, headers);

    const { status, data: body }: AxiosResponse<any> = await API.deleteArtifactById(
      artifact.id,
      headers,
    );

    expect({ status, body }).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
  });

  it('should keep the artifact when its ticket is deleted, and then let it be deleted', async function () {
    const { status: ticketStatus, data: ticketBody }: AxiosResponse<any> =
      await API.deleteTicketById(ticket.id, headers);

    const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getArtifactById(
      artifact.id,
      headers,
    );

    const { status, data: body }: AxiosResponse<any> = await API.deleteArtifactById(
      artifact.id,
      headers,
    );

    expect({ status: ticketStatus, body: ticketBody }).toEqual({
      status: HttpStatusCodes.NO_CONTENT,
      body: '',
    });

    expect({ status: getStatus, body: getBody }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...artifact, content: artifactInput.content, tickets: [] },
    });

    expect({ status, body }).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
  });
});

describe('Ticket artifact request headers', function () {
  interface Endpoint {
    endpoint: string;
    call: (sent: object) => Promise<AxiosResponse<any>>;
  }

  const endpoints: Endpoint[] = [
    {
      endpoint: 'POST /v1/tickets/:id/artifacts',
      call: (sent: object) => API.attachArtifact(uuid(), { id: uuid() }, sent),
    },
    {
      endpoint: 'DELETE /v1/tickets/:id/artifacts/:artifact_id',
      call: (sent: object) => API.detachArtifact(uuid(), uuid(), sent),
    },
  ];

  let headers: Record<string, string>;

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
  });

  it.each(endpoints)(
    'should reject $endpoint without x-request-id with 400',
    async function ({ call }) {
      const { [Headers.X_REQUEST_ID]: _missing, ...rest }: Record<string, string> = headers;
      const { status, data: body }: AxiosResponse<any> = await call(rest);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    },
  );

  it.each(endpoints)(
    'should reject $endpoint with an empty x-request-id with 400',
    async function ({ call }) {
      const sent: Record<string, string> = {
        ...headers,
        [Headers.X_REQUEST_ID]: Common.EMPTY_STRING,
      };

      const { status, data: body }: AxiosResponse<any> = await call(sent);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers/${Headers.X_REQUEST_ID} should NOT be shorter than 1 characters"]`,
        },
      });
    },
  );
});
