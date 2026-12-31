import { ArtifactPage, Artifact } from '../../src/servers/artifacts/artifacts.types';
import { McpServerChange } from '../../src/servers/mcp-servers/mcp-servers.types';
import { PlanCommentRow, ScratchDatabase } from '../utils/migrations';
import { randomUUID } from 'crypto';

// NOTE: straight to Postgres, as forge itself never saves such an email
describe('The init migration', function () {
  let scratch: ScratchDatabase;

  beforeAll(async function () {
    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrate('0000_init');
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should refuse an email that is not in lower case, which no sign-in would find', async function () {
    await expect(scratch.insertUser('Maya@example.com')).rejects.toThrow('users_email_lower_check');
    await expect(scratch.insertUser('maya@example.com')).resolves.toBeUndefined();
  });
});

// NOTE: straight to Postgres, as forge refuses or corrects such a row before it saves one
describe('The migration of the MCP servers', function () {
  let scratch: ScratchDatabase;
  let row: McpServerChange;

  beforeAll(async function () {
    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrate('0006_mcp_servers');
  });

  beforeEach(function () {
    row = {
      auth_type: 'bearer',
      auth_header: null,
      organizations: ['grey-mother'],
      stations: ['plan', 'review'],
    };
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it.each<{ name: string; change: McpServerChange }>([
    { name: 'bearer', change: {} },
    { name: 'a header', change: { auth_type: 'header', auth_header: 'X-Api-Key' } },
    { name: 'no organization', change: { organizations: [] } },
  ])('should take a server with $name', async function ({ change }) {
    await expect(scratch.insertMcpServer({ ...row, ...change })).resolves.toBeUndefined();
  });

  it.each<{ name: string; change: McpServerChange; constraint: string }>([
    { name: 'no station', change: { stations: [] }, constraint: 'mcp_servers_stations_check' },
    {
      name: 'an unknown station',
      change: { stations: ['plan', 'deploy'] },
      constraint: 'mcp_servers_stations_check',
    },
    {
      name: 'an organization in capitals',
      change: { organizations: ['Grey-Mother'] },
      constraint: 'mcp_servers_organizations_lower_check',
    },
    {
      name: 'a header for bearer',
      change: { auth_header: 'X-Api-Key' },
      constraint: 'mcp_servers_auth_header_check',
    },
    {
      name: 'no header for header',
      change: { auth_type: 'header' },
      constraint: 'mcp_servers_auth_header_check',
    },
  ])('should refuse a server with $name', async function ({ change, constraint }) {
    await expect(scratch.insertMcpServer({ ...row, ...change })).rejects.toThrow(constraint);
  });
});

// NOTE: straight to Postgres, as only an older forge writes an artifact without the image column
describe('The migration of the images', function () {
  let scratch: ScratchDatabase;
  let artifactId: string;

  beforeAll(async function () {
    artifactId = randomUUID();
    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrate('0000_init');
    await scratch.insertArtifact(artifactId);
    await scratch.migrate('0007_artifact_images');
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should keep an artifact that was saved before it, read and listed as it was', async function () {
    const { content, ...summary }: Artifact = {
      id: artifactId,
      type: 'plan',
      name: 'Plan',
      content: '# Plan',
      user_id: '*',
      created: '1970-01-01T00:00:00.000Z',
      modified: '1970-01-01T00:00:00.000Z',
    };

    const read: Artifact | undefined = await scratch.artifacts().getById(artifactId);
    const page: ArtifactPage = await scratch
      .artifacts()
      .list({}, { page: 1, limit: 25, offset: 0, sort: 'desc', sortBy: 'created' });

    expect(read).toEqual({ ...summary, content });
    expect(page).toEqual({ data: [{ ...summary, tickets: [] }], total: 1 });
  });
});

// NOTE: straight to Postgres, as forge refuses such lines and always marks both sent columns together
describe('The migration of the plan comments', function () {
  let scratch: ScratchDatabase;
  let row: PlanCommentRow;

  beforeAll(async function () {
    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrate('0000_init');
    await scratch.migrate('0009_plan_comments');
  });

  beforeEach(function () {
    row = { start: 1, end: 1, sent: null, gateId: null };
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it.each<{ name: string; change: Partial<PlanCommentRow> }>([
    { name: 'one line', change: {} },
    { name: 'a range, sent', change: { end: 3, sent: 1, gateId: randomUUID() } },
  ])('should take a comment on $name', async function ({ change }) {
    await expect(scratch.insertPlanComment({ ...row, ...change })).resolves.toBeUndefined();
  });

  it.each<{ name: string; change: Partial<PlanCommentRow>; constraint: string }>([
    { name: 'line 0', change: { start: 0 }, constraint: 'plan_comments_lines_check' },
    {
      name: 'lines the wrong way round',
      change: { start: 2 },
      constraint: 'plan_comments_lines_check',
    },
    {
      name: 'no gate it was sent with',
      change: { sent: 1 },
      constraint: 'plan_comments_sent_check',
    },
    {
      name: 'a gate but no time it was sent',
      change: { gateId: randomUUID() },
      constraint: 'plan_comments_sent_check',
    },
  ])('should refuse a comment with $name', async function ({ change, constraint }) {
    await expect(scratch.insertPlanComment({ ...row, ...change })).rejects.toThrow(constraint);
  });
});

// NOTE: straight to Postgres, as only an older pod writes a ticket without the columns of a task
describe('The migration of the epics and their tasks', function () {
  const FAMILY_COLUMNS: string[] = ['parent_id', 'part_number', 'start_by_hand', 'parts_paused'];

  let scratch: ScratchDatabase;
  let savedBefore: string;
  let epicId: string;
  let taskId: string;

  beforeAll(async function () {
    savedBefore = randomUUID();
    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrateThrough('0010_gate_pull_requests');
    await scratch.insertTicket(savedBefore);
    await scratch.migrate('0011_ticket_parts');
  });

  beforeEach(async function () {
    epicId = randomUUID();
    taskId = randomUUID();

    await scratch.insertTicket(epicId);
    await scratch.insertTicket(taskId);
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should make a ticket saved before it neither an epic nor a task', async function () {
    const rows: object[] = await scratch.readTicket(savedBefore, FAMILY_COLUMNS);

    expect(rows).toEqual([
      { parent_id: null, part_number: null, start_by_hand: false, parts_paused: false },
    ]);
  });

  it('should let an older pod insert and read a ticket without the new columns', async function () {
    const old: object[] = await scratch.readTicket(taskId, ['id', 'title', 'status']);
    const added: object[] = await scratch.readTicket(taskId, FAMILY_COLUMNS);

    expect(old).toEqual([{ id: taskId, title: 'Ticket', status: 'ready' }]);
    expect(added).toEqual([
      { parent_id: null, part_number: null, start_by_hand: false, parts_paused: false },
    ]);
  });

  it('should keep a task whose epic is deleted, without its parent', async function () {
    await scratch.setParent(taskId, epicId, 3);
    await scratch.deleteTicket(epicId);

    const rows: object[] = await scratch.readTicket(taskId, ['id', 'parent_id', 'part_number']);

    expect(rows).toEqual([{ id: taskId, parent_id: null, part_number: 3 }]);
  });

  it('should refuse a parent that does not exist', async function () {
    await expect(scratch.setParent(taskId, randomUUID(), 1)).rejects.toThrow(
      'tickets_parent_id_tickets_id_fk',
    );
  });
});

// NOTE: straight to Postgres, as forge numbers the tasks of a split itself
describe('The migration of the task numbers', function () {
  let scratch: ScratchDatabase;
  let firstId: string;
  let otherId: string;
  let epicId: string;

  beforeAll(async function () {
    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrateThrough('0013_sturdy_union_jack');
  });

  beforeEach(async function () {
    firstId = randomUUID();
    otherId = randomUUID();
    epicId = randomUUID();

    await scratch.insertTicket(epicId);
    await scratch.insertTicket(firstId);
    await scratch.insertTicket(otherId);
    await scratch.setParent(firstId, epicId, 1);
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should refuse a second task with the same number in one epic', async function () {
    await expect(scratch.setParent(otherId, epicId, 1)).rejects.toThrow(
      'tickets_parent_id_part_number_idx',
    );

    await expect(scratch.setParent(otherId, epicId, 2)).resolves.toBeUndefined();
  });

  it.each<{ name: string; partNumber: number | null }>([
    { name: 'no number', partNumber: null },
    { name: 'number 0', partNumber: 0 },
  ])('should refuse a task with $name', async function ({ partNumber }) {
    await expect(scratch.setParent(otherId, epicId, partNumber)).rejects.toThrow(
      'tickets_part_number_check',
    );
  });

  it('should keep the numbers of the tasks of a deleted epic, also when two are the same', async function () {
    const secondEpicId: string = randomUUID();

    await scratch.insertTicket(secondEpicId);
    await scratch.setParent(otherId, secondEpicId, 1);
    await scratch.deleteTicket(epicId);
    await scratch.deleteTicket(secondEpicId);

    const first: object[] = await scratch.readTicket(firstId, ['parent_id', 'part_number']);
    const other: object[] = await scratch.readTicket(otherId, ['parent_id', 'part_number']);

    expect(first).toEqual([{ parent_id: null, part_number: 1 }]);
    expect(other).toEqual([{ parent_id: null, part_number: 1 }]);
  });
});
