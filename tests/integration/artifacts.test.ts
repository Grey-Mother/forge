import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { ARTIFACT_TYPES, ArtifactList } from '../../src/servers/artifacts/artifacts.types';
import { Common, Headers } from '../../src/helpers/constants';
import { buildArtifactUrl } from '../utils/builders';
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
  const URL_MAX_LENGTH: number = 512;

  let artifactInput: CreateArtifactInput;
  let headers: Record<string, string>;
  let userId: string;

  const listOfUser = (): Promise<AxiosResponse<any>> =>
    API.listArtifacts({ user_id: userId }, headers);

  const isCreated = ({ status }: AxiosResponse<unknown>): boolean =>
    status === HttpStatusCodes.CREATED;

  const isConflict = ({ status }: AxiosResponse<unknown>): boolean =>
    status === HttpStatusCodes.CONFLICT;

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
      url: buildArtifactUrl(),
    };
  });

  describe('2xx', function () {
    it('should create an artifact owned by X-User-Id and return 201', async function () {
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
      { name: 'an https url', url: (): string => `https://docs.example.com/${uuid()}` },
      { name: 'an http url', url: (): string => `http://docs.example.com/${uuid()}` },
      { name: 'an s3 url', url: (): string => `s3://plans/${uuid()}.md` },
      {
        name: 'a url of 512 characters',
        url: (): string => `https://docs.example.com/${uuid()}/`.padEnd(URL_MAX_LENGTH, 'a'),
      },
    ])('should accept $name', async function ({ url }) {
      const input: CreateArtifactInput = { ...artifactInput, url: url() };
      const expected: Artifact = toSaved(input);
      const { status, data: body } = await API.createArtifact(input, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });
    });

    it('should accept a name of 300 characters', async function () {
      const input: CreateArtifactInput = { ...artifactInput, name: 'a'.repeat(NAME_MAX_LENGTH) };
      const expected: Artifact = toSaved(input);
      const { status, data: body } = await API.createArtifact(input, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });
    });

    it('should answer 409 for a url that is saved, and change nothing', async function () {
      const { data: first } = await API.createArtifact(artifactInput, headers);
      const second: CreateArtifactInput = { type: 'link', name: 'Another', url: first.url };
      const otherHeaders: Record<string, string> = { ...headers, [Headers.X_USER_ID]: uuid() };
      const { status, data: body } = await API.createArtifact(second, otherHeaders);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: 'An artifact with this url already exists' },
      });

      const { status: listStatus, data: list } = await listOfUser();

      expect({ status: listStatus, body: list }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 1 },
          data: [first],
        },
      });
    });

    it.each([
      { name: 'only in case', change: (url: string): string => url.replace('/plans/', '/PLANS/') },
      { name: 'only by a trailing slash', change: (url: string): string => `${url}/` },
    ])('should create a second artifact for a url that differs $name', async function ({ change }) {
      const { data: first } = await API.createArtifact(artifactInput, headers);
      const input: CreateArtifactInput = { ...artifactInput, url: change(first.url) };
      const expected: Artifact = toSaved(input);
      const { status, data: body } = await API.createArtifact(input, headers);
      const { data: list } = await listOfUser();

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });
      expect(list.metadata).toEqual({ limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 2 });
    });

    it('should save one artifact when creates of the same url run in parallel', async function () {
      const creates: number = 10;
      const responses: AxiosResponse<any>[] = await Promise.all(
        Array.from({ length: creates }, () => API.createArtifact(artifactInput, headers)),
      );

      const statuses: number[] = responses.map(({ status }) => status).sort();
      const [created]: AxiosResponse<any>[] = responses.filter(isCreated);
      const conflict: string = 'An artifact with this url already exists';
      const conflicts: string[] = responses
        .filter(isConflict)
        .map(({ data: body }) => body.description);

      const { data: list } = await listOfUser();

      expect(statuses).toEqual([
        HttpStatusCodes.CREATED,
        ...Array.from({ length: creates - 1 }, () => HttpStatusCodes.CONFLICT),
      ]);

      expect(conflicts).toEqual(Array.from({ length: creates - 1 }, () => conflict));
      expect(list).toEqual({
        metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 1 },
        data: [created.data],
      });
    });
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'an empty body',
        change: { type: undefined, name: undefined, url: undefined },
        description: `["body should have required property 'type'","body should have required property 'name'","body should have required property 'url'"]`,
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
        name: 'a missing url',
        change: { url: undefined },
        description: `["body should have required property 'url'"]`,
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
        name: 'a url of 513 characters',
        change: { url: 'https://docs.example.com/'.padEnd(URL_MAX_LENGTH + 1, 'a') },
        description: '["body/url should NOT be longer than 512 characters"]',
      },
      {
        name: 'a url that starts with ftp://',
        change: { url: 'ftp://docs.example.com/plan' },
        description: '["body/url should match pattern \\"^(https|http|s3)://\\""]',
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
  let otherUserArtifact: Artifact;
  let otherUserId: string;
  let seeded: Artifact[];
  let userId: string;

  // NOTE: the table holds artifacts of other tests, so the lists are narrowed to this run's owner
  const listArtifacts = (params: Record<string, unknown> = {}): Promise<AxiosResponse<any>> =>
    API.listArtifacts({ user_id: userId, ...params }, headers);

  const isPlan = ({ type }: Artifact): boolean => type === 'plan';

  // NOTE: in the order the API should return for a sort: by the field, then by id
  const sortBy = (artifacts: Artifact[], sort: string = '-created'): Artifact[] => {
    const field: 'created' | 'modified' = sort.endsWith('created') ? 'created' : 'modified';
    const direction: number = sort.startsWith('-') ? -1 : 1;

    const sorted: Artifact[] = [...artifacts].sort(
      (a: Artifact, b: Artifact): number =>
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
        url: buildArtifactUrl(),
      }),
    );

    // NOTE: created in parallel so that some share a timestamp and only the id orders them
    const responses: AxiosResponse<any>[] = await Promise.all(
      inputs.map((input: CreateArtifactInput) =>
        API.createArtifact(input, { ...headers, [Headers.X_USER_ID]: userId }),
      ),
    );

    const { data: otherUserCreated } = await API.createArtifact(
      { type: 'plan', name: 'Plan of another user', url: buildArtifactUrl() },
      { ...headers, [Headers.X_USER_ID]: otherUserId },
    );

    seeded = responses.map(({ data: artifact }) => artifact);
    otherUserArtifact = otherUserCreated;
  });

  describe('2xx', function () {
    it('should return the newest artifacts first with the default paging', async function () {
      const { status, data: body } = await API.listArtifacts({}, headers);
      const createdValues: string[] = body.data.map(({ created }: Artifact) => created);

      expect({ status, metadata: body.metadata }).toEqual({
        status: HttpStatusCodes.OK,
        metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: expect.any(Number) },
      });

      expect(Object.keys(body)).toEqual(['metadata', 'data']);
      expect(body.metadata.total).toBeGreaterThan(seeded.length);
      expect(body.data.length).toBe(Math.min(body.metadata.total, Common.DEFAULT_PAGE_SIZE));
      expect(createdValues).toEqual([...createdValues].sort().reverse());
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
        const matching: Artifact[] = seeded.filter((artifact: Artifact) => artifact.type === type);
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
      const plans: Artifact[] = seeded.filter(isPlan);
      const planIds: string[] = [...plans, otherUserArtifact].map(({ id }: Artifact) => id);
      const { status, data: body } = await API.listArtifacts(params, headers);
      const types: Set<string> = new Set(body.data.map(({ type }: Artifact) => type));
      const ids: string[] = body.data.map(({ id }: Artifact) => id);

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

        const paged: { metadata: ArtifactList['metadata'][]; data: Artifact[] } = {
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
      const plans: Artifact[] = seeded.filter(isPlan);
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
    it('should return the created artifact', async function () {
      const input: CreateArtifactInput = {
        type: 'design',
        name: 'Design',
        url: buildArtifactUrl(),
      };
      const { data: artifact } = await API.createArtifact(input, headers);
      const { status, data: body } = await API.getArtifactById(artifact.id, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: artifact });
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

describe('DELETE /v1/artifacts/:id', function () {
  const UUID_PATTERN: RegExp = /^[0-9a-f-]{36}$/;

  let headers: Record<string, string>;
  let artifactId: string;
  let artifact: Artifact;

  beforeEach(async function () {
    artifactId = uuid();
    const input: CreateArtifactInput = { type: 'data', name: 'Data set', url: buildArtifactUrl() };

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

    it('should create a new artifact for the url of a deleted one', async function () {
      const input: CreateArtifactInput = { type: 'data', name: 'Data set', url: artifact.url };
      const expected: Artifact = {
        ...artifact,
        id: expect.stringMatching(UUID_PATTERN),
        created: expect.any(String),
        modified: expect.any(String),
      };

      const { status: deleteStatus } = await API.deleteArtifactById(artifact.id, headers);
      const { status, data: body } = await API.createArtifact(input, headers);

      expect({ deleteStatus, status, body }).toEqual({
        deleteStatus: HttpStatusCodes.NO_CONTENT,
        status: HttpStatusCodes.CREATED,
        body: expected,
      });

      expect(body.id).not.toBe(artifact.id);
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

  interface HeaderCase extends Endpoint {
    header: string;
  }

  const endpoints: Endpoint[] = [
    {
      endpoint: 'POST /v1/artifacts',
      call: (sent: object) =>
        API.createArtifact({ type: 'plan', name: 'Plan', url: buildArtifactUrl() }, sent),
    },
    { endpoint: 'GET /v1/artifacts', call: (sent: object) => API.listArtifacts({}, sent) },
    {
      endpoint: 'GET /v1/artifacts/:id',
      call: (sent: object) => API.getArtifactById(uuid(), sent),
    },
    {
      endpoint: 'DELETE /v1/artifacts/:id',
      call: (sent: object) => API.deleteArtifactById(uuid(), sent),
    },
  ];

  const cases: HeaderCase[] = endpoints.flatMap(({ endpoint, call }: Endpoint) =>
    [Headers.X_REQUEST_ID, Headers.X_USER_ID].map((header: string) => ({ endpoint, call, header })),
  );

  it.each(cases)(
    'should reject $endpoint without $header with 400',
    async function ({ call, header }) {
      const { [header]: _missing, ...rest }: Record<string, string> = headers;
      const { status, data: body } = await call(rest);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["headers should have required property '${header}'"]` },
      });
    },
  );

  it.each(cases)(
    'should reject $endpoint with an empty $header with 400',
    async function ({ call, header }) {
      const { status, data: body } = await call({ ...headers, [header]: Common.EMPTY_STRING });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["headers/${header} should NOT be shorter than 1 characters"]` },
      });
    },
  );
});
