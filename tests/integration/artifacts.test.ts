import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { ARTIFACT_TYPES, ArtifactList } from '../../src/servers/artifacts/artifacts.types';
import { ArtifactSummary, ListedArtifact } from '../../src/servers/artifacts/artifacts.types';
import { Common, Headers } from '../../src/helpers/constants';
import { buildArtifactContent } from '../utils/builders';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import { AxiosResponse } from 'axios';
import API from '../utils/api';

afterAll(async function () {
  await API.deleteCreatedArtifacts();
});

describe('POST /v1/artifacts', function () {
  const UUID_PATTERN: RegExp = /^[0-9a-f-]{36}$/;
  const NAME_MAX_LENGTH: number = 300;
  const CONTENT_MAX_LENGTH: number = 1_048_576;

  let artifactInput: CreateArtifactInput;
  let headers: Record<string, string>;
  let userId: string;

  const listOfUser = (): Promise<AxiosResponse<any>> =>
    API.listArtifacts({ user_id: userId }, headers);

  // NOTE: the artifact the API should answer for an input this test's user created
  const toSaved = (input: CreateArtifactInput): Artifact => ({
    ...input,
    id: expect.stringMatching(UUID_PATTERN),
    user_id: userId,
    created: expect.any(String),
    modified: expect.any(String),
  });

  beforeEach(function () {
    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
    artifactInput = {
      type: 'plan',
      name: 'Plan for the checkout flag removal',
      content: buildArtifactContent(),
    };
  });

  describe('2xx', function () {
    it('should create an artifact owned by X-User-Id with its content and return 201', async function () {
      const before: number = Date.now();
      const { status, data: body } = await API.createArtifact(artifactInput, headers);
      const created: number = new Date(body.created).getTime();
      const after: number = Date.now();

      expect(created).toBeGreaterThanOrEqual(before);
      expect(created).toBeLessThanOrEqual(after);

      const expected: Artifact = {
        ...artifactInput,
        id: expect.stringMatching(UUID_PATTERN),
        user_id: userId,
        created: expect.any(String),
        modified: body.created,
      };

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });
    });

    it.each([
      {
        name: "a link's content, its link",
        input: (): CreateArtifactInput => ({
          type: 'link',
          name: 'Link',
          content: `https://docs.example.com/${uuid()}`,
        }),
      },
      {
        name: 'content of 1 MB',
        input: (): CreateArtifactInput => ({
          type: 'data',
          name: 'Data set',
          content: `${uuid()}`.padEnd(CONTENT_MAX_LENGTH, 'a'),
        }),
      },
      {
        name: 'a name of 300 characters',
        input: (): CreateArtifactInput => ({
          type: 'plan',
          name: 'a'.repeat(NAME_MAX_LENGTH),
          content: buildArtifactContent(),
        }),
      },
    ])('should accept $name', async function ({ input }) {
      const sent: CreateArtifactInput = input();
      const expected: Artifact = toSaved(sent);
      const { status, data: body } = await API.createArtifact(sent, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });
    });

    it('should create two artifacts for the same content, since nothing is unique', async function () {
      const { data: first } = await API.createArtifact(artifactInput, headers);
      const { status, data: second } = await API.createArtifact(artifactInput, headers);
      const { data: list } = await listOfUser();

      expect({ status, body: second }).toEqual({
        status: HttpStatusCodes.CREATED,
        body: toSaved(artifactInput),
      });

      expect(second.id).not.toBe(first.id);
      expect(list.metadata).toEqual({ limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 2 });
    });
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'an empty body',
        change: { type: undefined, name: undefined, content: undefined },
        description: `["body should have required property 'type'","body should have required property 'name'","body should have required property 'content'"]`,
      },
      {
        name: 'a missing type',
        change: { type: undefined },
        description: `["body should have required property 'type'"]`,
      },
      {
        name: 'a missing name',
        change: { name: undefined },
        description: `["body should have required property 'name'"]`,
      },
      {
        name: 'a missing content',
        change: { content: undefined },
        description: `["body should have required property 'content'"]`,
      },
      {
        name: 'an unknown type',
        change: { type: 'video' },
        description:
          '["body/type should be equal to one of the allowed values [plan,design,data,link]"]',
      },
      {
        name: 'an empty name',
        change: { name: '' },
        description: '["body/name should NOT be shorter than 1 characters"]',
      },
      {
        name: 'a name of 301 characters',
        change: { name: 'a'.repeat(NAME_MAX_LENGTH + 1) },
        description: '["body/name should NOT be longer than 300 characters"]',
      },
      {
        name: 'an empty content',
        change: { content: '' },
        description: '["body/content should NOT be shorter than 1 characters"]',
      },
      {
        name: 'content over 1 MB',
        change: { content: 'a'.repeat(CONTENT_MAX_LENGTH + 1) },
        description: '["body/content should NOT be longer than 1048576 characters"]',
      },
      {
        name: 'a url, which an artifact no longer has',
        change: { url: 'https://docs.example.com/plan' },
        description: `["body should NOT have additional properties 'url'"]`,
      },
      {
        name: 'a user_id in the body',
        change: { user_id: uuid() },
        description: `["body should NOT have additional properties 'user_id'"]`,
      },
    ])('should reject $name with 400 and save nothing', async function ({ change, description }) {
      const request: Record<string, unknown> = { ...artifactInput, ...change };
      const { status, data: body } = await API.createArtifact(request, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });

      const { data: list } = await listOfUser();

      expect(list).toEqual({
        metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 0 },
        data: [],
      });
    });
  });
});

describe('GET /v1/artifacts', function () {
  const USER_ID_MAX_LENGTH: number = 100;
  const PAGE_MAX: number = 10000;

  const PAGE_SIZE: number = 2;
  const SEEDED: number = 20;
  const SORTS: { sort: string }[] = [
    { sort: '-created' },
    { sort: 'created' },
    { sort: '-modified' },
    { sort: 'modified' },
  ];

  let headers: Record<string, string>;
  let otherUserArtifact: ArtifactSummary;
  let otherUserId: string;
  let seeded: ArtifactSummary[];
  let userId: string;

  // NOTE: the table holds artifacts of other tests, so the lists are narrowed to this run's user
  const listArtifacts = (params: Record<string, unknown> = {}): Promise<AxiosResponse<any>> =>
    API.listArtifacts({ user_id: userId, ...params }, headers);

  const isPlan = ({ type }: ArtifactSummary): boolean => type === 'plan';

  // NOTE: an artifact that no ticket has as the list answers it, without its content
  const toSummary = ({ content: _content, ...summary }: Artifact): ListedArtifact => ({
    ...summary,
    tickets: [],
  });

  // NOTE: in the order the API should return for a sort: by the field, then by id
  const sortBy = (artifacts: ArtifactSummary[], sort: string = '-created'): ArtifactSummary[] => {
    const field: 'created' | 'modified' = sort.endsWith('created') ? 'created' : 'modified';
    const direction: number = sort.startsWith('-') ? -1 : 1;

    const sorted: ArtifactSummary[] = [...artifacts].sort(
      (a: ArtifactSummary, b: ArtifactSummary): number =>
        direction * (a[field].localeCompare(b[field]) || a.id.localeCompare(b.id)),
    );

    return sorted;
  };

  beforeAll(async function () {
    userId = uuid();
    otherUserId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };

    const inputs: CreateArtifactInput[] = Array.from(
      { length: SEEDED },
      (_seed, index: number) => ({
        type: ARTIFACT_TYPES[index % ARTIFACT_TYPES.length],
        name: `Artifact ${index}`,
        content: buildArtifactContent(),
      }),
    );

    // NOTE: created in parallel so that some share a timestamp and only the id orders them
    const responses: AxiosResponse<any>[] = await Promise.all(
      inputs.map((input: CreateArtifactInput) =>
        API.createArtifact(input, { ...headers, [Headers.X_USER_ID]: userId }),
      ),
    );

    const { data: otherUserCreated } = await API.createArtifact(
      { type: 'plan', name: 'Plan of another user', content: buildArtifactContent() },
      { ...headers, [Headers.X_USER_ID]: otherUserId },
    );

    seeded = responses.map(({ data: artifact }) => toSummary(artifact));
    otherUserArtifact = toSummary(otherUserCreated);
  });

  describe('2xx', function () {
    it('should return the newest artifacts first with the default paging', async function () {
      const { status, data: body } = await API.listArtifacts({}, headers);
      const createdValues: string[] = body.data.map(({ created }: ArtifactSummary) => created);
      const withContent: ArtifactSummary[] = body.data.filter((artifact: object) =>
        Object.hasOwn(artifact, 'content'),
      );

      expect({ status, metadata: body.metadata }).toEqual({
        status: HttpStatusCodes.OK,
        metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: expect.any(Number) },
      });

      expect(Object.keys(body)).toEqual(['metadata', 'data']);
      expect(body.metadata.total).toBeGreaterThan(seeded.length);
      expect(body.data.length).toBe(Math.min(body.metadata.total, Common.DEFAULT_PAGE_SIZE));
      expect(createdValues).toEqual([...createdValues].sort().reverse());
      expect(withContent).toEqual([]);
    });

    it('should return every artifact of the user in user_id, whoever makes the request', async function () {
      const { status, data: body } = await listArtifacts();

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: seeded.length },
          data: sortBy(seeded),
        },
      });
    });

    it.each(ARTIFACT_TYPES.map((type: Artifact['type']) => ({ type })))(
      'should filter by user_id and type $type',
      async function ({ type }) {
        const matching: ArtifactSummary[] = seeded.filter(
          (artifact: ArtifactSummary) => artifact.type === type,
        );

        const { status, data: body } = await listArtifacts({ type });

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: {
            metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: matching.length },
            data: sortBy(matching),
          },
        });
      },
    );

    it('should return only artifacts of the type when user_id is not sent', async function () {
      const params: Record<string, unknown> = { type: 'plan', limit: Common.MAX_PAGE_SIZE };
      const plans: ArtifactSummary[] = seeded.filter(isPlan);
      const planIds: string[] = [...plans, otherUserArtifact].map(({ id }: ArtifactSummary) => id);
      const { status, data: body } = await API.listArtifacts(params, headers);
      const types: Set<string> = new Set(body.data.map(({ type }: ArtifactSummary) => type));
      const ids: string[] = body.data.map(({ id }: ArtifactSummary) => id);

      expect({ status, types }).toEqual({ status: HttpStatusCodes.OK, types: new Set(['plan']) });
      expect(ids).toEqual(expect.arrayContaining(planIds));
    });

    it('should return only the artifacts of the user in user_id', async function () {
      const { status, data: body } = await listArtifacts({ user_id: otherUserId });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 1 },
          data: [otherUserArtifact],
        },
      });
    });

    it.each(SORTS)('should sort by $sort, with ties ordered by id', async function ({ sort }) {
      const { status, data: body } = await listArtifacts({ sort });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: seeded.length },
          data: sortBy(seeded, sort),
        },
      });
    });

    it.each(SORTS)(
      'should page through sort=$sort without repeating or skipping an artifact',
      async function ({ sort }) {
        const pages: number = Math.ceil(seeded.length / PAGE_SIZE);
        const responses: AxiosResponse<any>[] = await Promise.all(
          Array.from({ length: pages }, (_page, index: number) =>
            listArtifacts({ sort, page: index + 1, limit: PAGE_SIZE }),
          ),
        );

        const paged: { metadata: ArtifactList['metadata'][]; data: ArtifactSummary[] } = {
          metadata: responses.map(({ data: body }) => body.metadata),
          data: responses.flatMap(({ data: body }) => body.data),
        };

        expect(paged).toEqual({
          metadata: Array.from({ length: pages }, (_page, index: number) => ({
            limit: PAGE_SIZE,
            page: index + 1,
            total: seeded.length,
          })),
          data: sortBy(seeded, sort),
        });
      },
    );

    it('should return the slice of the requested page and the filtered total', async function () {
      const params: Record<string, unknown> = { type: 'plan', page: 2, limit: PAGE_SIZE };
      const plans: ArtifactSummary[] = seeded.filter(isPlan);
      const { status, data: body } = await listArtifacts(params);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: PAGE_SIZE, page: 2, total: plans.length },
          data: sortBy(plans).slice(PAGE_SIZE, PAGE_SIZE * 2),
        },
      });
    });

    it('should return no artifacts and the same total for a page past the end', async function () {
      const page: number = seeded.length + 1;
      const { status, data: body } = await listArtifacts({ page, limit: PAGE_SIZE });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { metadata: { limit: PAGE_SIZE, page, total: seeded.length }, data: [] },
      });
    });

    it('should return no artifacts and total 0 when nothing matches', async function () {
      const { status, data: body } = await listArtifacts({ user_id: uuid() });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 0 }, data: [] },
      });
    });

    it('should accept the maximum limit', async function () {
      const { status, data: body } = await listArtifacts({ limit: Common.MAX_PAGE_SIZE });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: Common.MAX_PAGE_SIZE, page: 1, total: seeded.length },
          data: sortBy(seeded),
        },
      });
    });
  });

  describe('4xx', function () {
    // NOTE: calls the API directly, so the query string really is type=plan&type=design
    it('should reject a filter sent twice with 400', async function () {
      const params: URLSearchParams = new URLSearchParams([
        ['type', 'plan'],
        ['type', 'design'],
      ]);

      const { status, data: body } = await API.listArtifacts(params, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description:
            '["query/type should be string","query/type should be equal to one of the allowed values [plan,design,data,link]"]',
        },
      });
    });

    // NOTE: each value breaks one swagger rule (enum, length or range)
    it.each([
      {
        param: 'type',
        value: 'video',
        description:
          '["query/type should be equal to one of the allowed values [plan,design,data,link]"]',
      },
      {
        param: 'sort',
        value: 'name',
        description:
          '["query/sort should be equal to one of the allowed values [-created,created,-modified,modified]"]',
      },
      {
        param: 'user_id',
        value: '',
        description: '["query/user_id should NOT be shorter than 1 characters"]',
      },
      {
        param: 'user_id',
        value: 'a'.repeat(USER_ID_MAX_LENGTH + 1),
        description: `["query/user_id should NOT be longer than ${USER_ID_MAX_LENGTH} characters"]`,
      },
      { param: 'page', value: 0, description: '["query/page should be >= 1"]' },
      {
        param: 'page',
        value: PAGE_MAX + 1,
        description: `["query/page should be <= ${PAGE_MAX}"]`,
      },
      { param: 'limit', value: 0, description: '["query/limit should be >= 1"]' },
      {
        param: 'limit',
        value: Common.MAX_PAGE_SIZE + 1,
        description: `["query/limit should be <= ${Common.MAX_PAGE_SIZE}"]`,
      },
    ])('should reject $param=$value with 400', async function ({ param, value, description }) {
      const { status, data: body } = await listArtifacts({ [param]: value });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });
  });
});

describe('GET /v1/artifacts/:id', function () {
  let headers: Record<string, string>;
  let artifactId: string;

  beforeEach(function () {
    artifactId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
  });

  describe('2xx', function () {
    it('should return the created artifact with its content and no tickets', async function () {
      const input: CreateArtifactInput = {
        type: 'design',
        name: 'Design',
        content: buildArtifactContent(),
      };
      const { data: artifact } = await API.createArtifact(input, headers);
      const { status, data: body } = await API.getArtifactById(artifact.id, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...artifact, tickets: [] },
      });
    });
  });

  describe('4xx', function () {
    it('should return 404 for an artifact that does not exist', async function () {
      const { status, data: body } = await API.getArtifactById(artifactId, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Artifact '${artifactId}' does not exist` },
      });
    });

    it('should reject a non-uuid id with 400', async function () {
      const { status, data: body } = await API.getArtifactById('__not_a_uuid__', headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/id should match format \\"uuid\\""]' },
      });
    });
  });
});

describe('PATCH /v1/artifacts/:id', function () {
  const CONTENT_MAX_LENGTH: number = 1_048_576;

  let headers: Record<string, string>;
  let artifact: Artifact;
  let content: string;

  beforeEach(async function () {
    const input: CreateArtifactInput = {
      type: 'plan',
      name: 'Plan',
      content: buildArtifactContent(),
    };

    content = buildArtifactContent();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ({ data: artifact } = await API.createArtifact(input, headers));
  });

  describe('2xx', function () {
    it.each([
      { name: 'its name', change: (): Record<string, string> => ({ name: 'Plan, revised' }) },
      { name: 'its content', change: (): Record<string, string> => ({ content }) },
      {
        name: 'its name and its content',
        change: (): Record<string, string> => ({ name: 'Plan, revised', content }),
      },
    ])(
      'should change $name, set modified and answer the artifact with its content',
      async function ({ change }) {
        const sent: Record<string, string> = change();
        const { status, data: body } = await API.updateArtifact(artifact.id, sent, headers);
        const { data: read } = await API.getArtifactById(artifact.id, headers);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: { ...artifact, ...sent, modified: expect.any(String) },
        });

        expect(Date.parse(body.modified)).toBeGreaterThanOrEqual(Date.parse(artifact.modified));
        expect(read).toEqual({ ...body, tickets: [] });
      },
    );
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'an empty body',
        sent: {},
        description: '["body should NOT have fewer than 1 properties"]',
      },
      {
        name: 'a type, which cannot change',
        sent: { type: 'design' },
        description: `["body should NOT have additional properties 'type'"]`,
      },
      {
        name: 'an empty content',
        sent: { content: '' },
        description: '["body/content should NOT be shorter than 1 characters"]',
      },
      {
        name: 'content over 1 MB',
        sent: { content: 'a'.repeat(CONTENT_MAX_LENGTH + 1) },
        description: '["body/content should NOT be longer than 1048576 characters"]',
      },
    ])('should reject $name with 400 and change nothing', async function ({ sent, description }) {
      const { status, data: body } = await API.updateArtifact(artifact.id, sent, headers);
      const { data: read } = await API.getArtifactById(artifact.id, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });

      expect(read).toEqual({ ...artifact, tickets: [] });
    });

    it('should reject a non-uuid id with 400', async function () {
      const { status, data: body } = await API.updateArtifact(
        '__not_a_uuid__',
        { content },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/id should match format \\"uuid\\""]' },
      });
    });

    it('should return 404 for an artifact that does not exist', async function () {
      const artifactId: string = uuid();
      const { status, data: body } = await API.updateArtifact(artifactId, { content }, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Artifact '${artifactId}' does not exist` },
      });
    });
  });
});

describe('DELETE /v1/artifacts/:id', function () {
  let headers: Record<string, string>;
  let artifactId: string;
  let artifact: Artifact;

  beforeEach(async function () {
    artifactId = uuid();
    const input: CreateArtifactInput = {
      type: 'data',
      name: 'Data set',
      content: buildArtifactContent(),
    };

    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ({ data: artifact } = await API.createArtifact(input, headers));
  });

  describe('2xx', function () {
    it('should delete the artifact and return 204 with no body', async function () {
      const { status, data: body } = await API.deleteArtifactById(artifact.id, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });

      const { status: getStatus, data: getBody } = await API.getArtifactById(artifact.id, headers);

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Artifact '${artifact.id}' does not exist` },
      });
    });
  });

  describe('4xx', function () {
    it('should return 404 for an artifact that does not exist', async function () {
      const { status, data: body } = await API.deleteArtifactById(artifactId, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Artifact '${artifactId}' does not exist` },
      });
    });

    it('should return 404 when deleting an artifact a second time', async function () {
      const { status: firstStatus, data: firstBody } = await API.deleteArtifactById(
        artifact.id,
        headers,
      );

      expect({ status: firstStatus, body: firstBody }).toEqual({
        status: HttpStatusCodes.NO_CONTENT,
        body: '',
      });

      const { status, data: body } = await API.deleteArtifactById(artifact.id, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Artifact '${artifact.id}' does not exist` },
      });
    });

    it('should reject a non-uuid id with 400', async function () {
      const { status, data: body } = await API.deleteArtifactById('__not_a_uuid__', headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/id should match format \\"uuid\\""]' },
      });
    });
  });
});

describe('Artifact request headers', function () {
  let headers: Record<string, string>;

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
  });

  interface Endpoint {
    endpoint: string;
    call: (sent: object) => Promise<AxiosResponse<any>>;
  }

  const endpoints: Endpoint[] = [
    {
      endpoint: 'POST /v1/artifacts',
      call: (sent: object) =>
        API.createArtifact({ type: 'plan', name: 'Plan', content: buildArtifactContent() }, sent),
    },
    { endpoint: 'GET /v1/artifacts', call: (sent: object) => API.listArtifacts({}, sent) },
    {
      endpoint: 'GET /v1/artifacts/:id',
      call: (sent: object) => API.getArtifactById(uuid(), sent),
    },
    {
      endpoint: 'PATCH /v1/artifacts/:id',
      call: (sent: object) => API.updateArtifact(uuid(), { name: 'Plan' }, sent),
    },
    {
      endpoint: 'DELETE /v1/artifacts/:id',
      call: (sent: object) => API.deleteArtifactById(uuid(), sent),
    },
  ];

  it.each(endpoints)(
    'should reject $endpoint without x-request-id with 400',
    async function ({ call }) {
      const { [Headers.X_REQUEST_ID]: _missing, ...rest }: Record<string, string> = headers;
      const { status, data: body } = await call(rest);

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
      const { status, data: body } = await call({
        ...headers,
        [Headers.X_REQUEST_ID]: Common.EMPTY_STRING,
      });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers/${Headers.X_REQUEST_ID} should NOT be shorter than 1 characters"]`,
        },
      });
    },
  );
});
