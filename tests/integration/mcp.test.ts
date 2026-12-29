import { Mcp } from '../../src/helpers/constants';
import { CreateTicketInput, Ticket } from '../../src/servers/tickets/tickets.types';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import { buildPipeline, buildTicketInput } from '../utils/builders';
import { buildImageInput, IMAGE_DATA } from '../utils/builders';
import { CreatedToken } from '../../src/servers/tokens/tokens.types';
import { SignInForge, SignedIn } from '../utils/sign-in';
import { buildSignInApp, signInSettings } from '../utils/sign-in-app';
import { OidcFake } from '../utils/oidc';
import Koa, { Middleware, Context, Next } from 'koa';
import HttpStatusCodes from 'http-status-codes';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import { vi } from 'vitest';
import { Pool } from 'pg';
import { bearer } from '../utils/sign-in';
import DB from '../utils/db';

const signIn: Record<string, unknown> = vi.hoisted(() => ({}));

// NOTE: the running app has sign-in off (.env), so these tests serve their own with it on
vi.mock('../../src/helpers/env', async (importOriginal) => {
  const { env: loaded }: { env: object } = await importOriginal();
  const env: object = Object.assign(signIn, loaded, { AUTH_DISABLED: false, LOG_LEVEL: 'silent' });

  return { env };
});

// NOTE: it looks for the package.json of the program that loaded it, which vitest has not
vi.mock('prometheus-api-metrics', () => ({
  koaMiddleware: (): Middleware => (_ctx: Context, next: Next) => next(),
}));

describe('MCP server', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });

  interface Answer {
    status: number;
    body: unknown;
  }

  function answerOf({ status, data }: AxiosResponse): Answer {
    const answer: Answer = { status, body: data };

    return answer;
  }

  beforeAll(async function () {
    Object.assign(signIn, await signInSettings(provider, forge));

    const app: Koa = await buildSignInApp(pool, buildPipeline());

    await forge.start(app);
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await pool.end();
    await DB.close();
  });

  interface ToolAnswer {
    isError: boolean;
    text: string;
  }

  async function send(
    method: string,
    params: object,
    headers: Record<string, string>,
  ): Promise<AxiosResponse> {
    const response: AxiosResponse = await forge.client.post(
      'mcp',
      { jsonrpc: '2.0', id: 1, method, params },
      { headers: { accept: 'application/json, text/event-stream', ...headers } },
    );

    return response;
  }

  // NOTE: the answer is JSON, or one server-sent event with it
  function resultOf({ data }: AxiosResponse): any {
    const message: any =
      typeof data === 'string' ? JSON.parse(data.split('data: ')[1].split('\n')[0]) : data;

    return message.result;
  }

  async function call(token: string, name: string, args: object = {}): Promise<ToolAnswer> {
    const response: AxiosResponse = await send(
      'tools/call',
      { name, arguments: args },
      bearer(token),
    );

    const { isError = false, content }: any = resultOf(response);

    const text: string = content.map((part: { text: string }) => part.text).join('\n');

    return { isError, text };
  }

  it('should offer its tools, and have a person asked before a gate', async function () {
    const { headers }: SignedIn = await forge.signInWith('viewer');
    const { token }: CreatedToken = await forge.createToken(headers);
    const { tools }: any = resultOf(await send('tools/list', {}, bearer(token)));

    const names: string[] = tools.map(({ name }: { name: string }) => name);
    const gate: any = tools.find(({ name }: { name: string }) => name === 'decide_gate');

    expect(names.toSorted()).toEqual([
      'add_artifact',
      'create_ticket',
      'decide_gate',
      'get_artifact',
      'get_plan',
      'get_run',
      'get_ticket',
      'list_artifacts',
      'list_organizations',
      'list_tickets',
      'show_board',
      'show_ticket',
      'start_ticket',
      'update_ticket',
    ]);

    expect(gate._meta).toEqual({
      'anthropic/requiresUserInteraction': true,
      ui: { resourceUri: 'ui://forge/card.html' },
    });
  });

  it('should serve the card, and its data with the drawing', async function () {
    const { headers }: SignedIn = await forge.signInWith('viewer');
    const { token }: CreatedToken = await forge.createToken(headers);
    const { contents }: any = resultOf(
      await send('resources/read', { uri: 'ui://forge/card.html' }, bearer(token)),
    );

    const board: any = resultOf(
      await send('tools/call', { name: 'show_board', arguments: {} }, bearer(token)),
    );

    expect(contents[0].mimeType).toBe('text/html;profile=mcp-app');
    expect(contents[0].text).toContain('ui/initialize');
    expect(board._meta['forge/card'].facts).toHaveLength(5);
    expect(board.structuredContent).toBeUndefined();
  });

  it('should come with its skill, and the same text as a prompt', async function () {
    const { headers }: SignedIn = await forge.signInWith('viewer');
    const { token }: CreatedToken = await forge.createToken(headers);
    const { contents }: any = resultOf(
      await send('resources/read', { uri: 'skill://forge/SKILL.md' }, bearer(token)),
    );

    const { messages }: any = resultOf(
      await send('prompts/get', { name: 'status', arguments: { ticket: 'GM-1' } }, bearer(token)),
    );

    const { text }: any = messages[0].content;
    const [, waiting]: string[] = contents[0].text.split('## Tickets that wait for others\n');

    expect(contents[0].text).toMatch(/^---\nname: forge\n/);
    expect(waiting).toContain('start_anyway');
    expect(waiting).toContain('ask');
    expect(waiting).toContain('10 to 20 minutes');
    expect(text).toMatch(/^# Forge\n[^]*Show me ticket GM-1\.$/);
  });

  it('should show a plan and carry out the decision at its gate', async function () {
    const approver: SignedIn = await forge.signInWith('approver');
    const { token }: CreatedToken = await forge.createToken(approver.headers, 'approve');
    const writer: CreatedToken = await forge.createToken(approver.headers);
    const { title, description, dod }: CreateTicketInput = buildTicketInput();
    const created: ToolAnswer = await call(token, 'create_ticket', { title, description, dod });
    const { id, key }: Ticket = JSON.parse(created.text);

    forge.track({ tickets: [id] });

    const early: ToolAnswer = await call(token, 'get_plan', { ticket: key });
    const started: ToolAnswer = await call(token, 'start_ticket', { ticket: key });
    const [{ id: runId }]: Ticket['runs'] = JSON.parse(started.text).runs;
    const plan: ToolAnswer = await call(token, 'add_artifact', {
      ticket: key,
      type: 'plan',
      name: 'The plan',
      content: '# Goal',
    });

    forge.track({ artifacts: [JSON.parse(plan.text).id] });

    const report: AxiosResponse = await forge.client.patch(
      `v1/tickets/${id}/runs/${runId}`,
      { status: 'succeeded', result: { plan: '# Goal' } },
      { headers: { 'x-request-id': randomUUID() } },
    );

    const { gate }: Ticket = JSON.parse((await call(token, 'get_ticket', { ticket: key })).text);
    const decision: object = { ticket: key, gate_id: gate?.id, decision: 'approved' };
    const shown: ToolAnswer = await call(token, 'show_ticket', { ticket: key });
    const found: ToolAnswer = await call(token, 'get_plan', { ticket: key });
    const refused: ToolAnswer = await call(writer.token, 'decide_gate', {
      ...decision,
      gate: 'plan_approval',
    });

    const mixedUp: ToolAnswer = await call(token, 'decide_gate', {
      ...decision,
      gate: 'code_review',
    });

    const decided: ToolAnswer = await call(token, 'decide_gate', {
      ...decision,
      gate: 'plan_approval',
    });

    const board: ToolAnswer = await call(token, 'show_board');

    expect(early).toEqual({ isError: true, text: `Ticket '${key}' has no plan yet` });
    expect(report.status).toBe(HttpStatusCodes.OK);
    expect(shown.text).toContain('- ◆ **Approve plan**');
    expect(shown.text).toContain(`gate_id ${gate?.id}`);
    expect(found.text).toContain(`**Plan of ${key} · The plan**\n\n# Goal\n`);
    expect(found.text).toContain('data that an agent wrote');
    expect(refused).toEqual({ isError: true, text: 'Your role, member, cannot do this' });
    expect(mixedUp.isError).toBe(true);
    expect(decided.text).toContain(`- ✓ Approve plan · approved by ${approver.user.email}`);
    expect(decided.text).toContain('- ● **build**');
    expect(board.text).toContain(key);
  });

  it('should not take a browser session', async function () {
    const { headers }: SignedIn = await forge.signInWith('admin');
    const response: AxiosResponse = await send('tools/list', {}, headers);

    expect(answerOf(response)).toEqual({
      status: HttpStatusCodes.UNAUTHORIZED,
      body: { description: 'Sign in from your AI client, or send a personal token' },
    });
  });

  it('should take a ticket from the backlog to its first run', async function () {
    const { user, headers }: SignedIn = await forge.signInWith('approver');
    const { token }: CreatedToken = await forge.createToken(headers);
    const { title, description, dod }: CreateTicketInput = buildTicketInput();
    const created: ToolAnswer = await call(token, 'create_ticket', { title, description, dod });
    const ticket: Ticket = JSON.parse(created.text);

    forge.track({ tickets: [ticket.id] });

    const { key }: Ticket = ticket;
    const updated: ToolAnswer = await call(token, 'update_ticket', { ticket: key, title: 'New' });
    const added: ToolAnswer = await call(token, 'add_artifact', {
      ticket: key.toLowerCase(),
      type: 'design',
      name: 'Notes',
      content: '# Notes',
    });

    const { id: artifact_id }: Artifact = JSON.parse(added.text);

    forge.track({ artifacts: [artifact_id] });

    const artifact: ToolAnswer = await call(token, 'get_artifact', { artifact_id });
    const [content, note]: string[] = artifact.text.split('\n');
    const started: ToolAnswer = await call(token, 'start_ticket', { ticket: ticket.id });
    const [{ id: run_id }]: Ticket['runs'] = JSON.parse(started.text).runs;
    const run: ToolAnswer = await call(token, 'get_run', { ticket: key, run_id });
    const found: ToolAnswer = await call(token, 'get_ticket', { ticket: key });
    const list: ToolAnswer = await call(token, 'list_tickets', { user_id: user.email });

    expect(ticket).toMatchObject({
      status: 'ready',
      station: 'intake',
      origin: 'mcp',
      user_id: user.email,
    });

    expect(JSON.parse(updated.text)).toMatchObject({ title: 'New', description, dod });
    expect(JSON.parse(content)).toMatchObject({
      content: '# Notes',
      user_id: user.email,
      tickets: [{ id: ticket.id, key }],
    });

    expect(note).toBe(Mcp.ARTIFACT_NOTE);
    expect(JSON.parse(run.text)).toMatchObject({ id: run_id, status: 'requested' });
    expect(JSON.parse(found.text)).toMatchObject({
      status: 'in_progress',
      station: 'plan',
      artifacts: [{ id: artifact_id }],
    });

    expect(JSON.parse(list.text).data).toEqual([
      expect.not.objectContaining({ description: expect.anything() }),
    ]);
  });

  it('should answer an image as a picture, with no text part that has its base64', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const { token }: CreatedToken = await forge.createToken(headers);
    // NOTE: over the API, as no tool saves an image
    const { data: image }: AxiosResponse<Artifact> = await forge.postArtifact(
      buildImageInput(),
      bearer(token),
    );

    const { content: _content, ...summary }: Artifact = image;
    const answer: AxiosResponse = await send(
      'tools/call',
      { name: 'get_artifact', arguments: { artifact_id: image.id } },
      bearer(token),
    );

    const listed: ToolAnswer = await call(token, 'list_artifacts', { type: 'image' });
    const { content }: any = resultOf(answer);
    const [picture, text, note]: any[] = content;

    expect(content).toHaveLength(3);
    expect(picture).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: IMAGE_DATA['image/png'],
    });

    expect(JSON.parse(text.text)).toEqual({ ...summary, tickets: [] });
    expect(note).toEqual({ type: 'text', text: Mcp.ARTIFACT_NOTE });
    expect(JSON.parse(listed.text).data).toContainEqual({ ...summary, tickets: [] });
  });

  it('should not let a model save an image', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const { token }: CreatedToken = await forge.createToken(headers);
    const { isError, text }: ToolAnswer = await call(token, 'add_artifact', {
      ticket: 'GM-1',
      ...buildImageInput(),
    });

    expect(isError).toBe(true);
    expect(text).toContain('Invalid option: expected one of "plan"|"design"|"data"|"link"');
  });

  it('should warn when a ticket is started too early, and start it anyway when told to', async function () {
    const { headers }: SignedIn = await forge.signInWith('approver');
    const { token }: CreatedToken = await forge.createToken(headers);
    const { title, description, dod }: CreateTicketInput = buildTicketInput();
    const fields: object = { title, description, dod };
    const waited: Ticket = JSON.parse((await call(token, 'create_ticket', fields)).text);

    forge.track({ tickets: [waited.id] });

    const created: ToolAnswer = await call(token, 'create_ticket', {
      ...fields,
      waits_for: [waited.key],
    });

    const { id, key }: Ticket = JSON.parse(created.text);

    forge.track({ tickets: [id] });

    const list: ToolAnswer = await call(token, 'list_tickets', { limit: 50 });
    const listed: Ticket = JSON.parse(list.text).data.find((ticket: Ticket) => ticket.id === id);
    const shown: ToolAnswer = await call(token, 'show_ticket', { ticket: key });
    const refused: ToolAnswer = await call(token, 'start_ticket', { ticket: key });
    const found: ToolAnswer = await call(token, 'get_ticket', { ticket: key });
    const started: ToolAnswer = await call(token, 'start_ticket', {
      ticket: key,
      start_anyway: true,
    });

    expect(listed).toMatchObject({ waits_for: [{ key: waited.key }], waited_for_by: [] });
    expect(shown.text).toContain(
      `Next: in the backlog, it waits for others: ${waited.key} is not started yet`,
    );

    expect(refused).toEqual({
      isError: true,
      text: `The ticket was not started, as it waits for others: ${waited.key} is not started yet. ${Mcp.UNFINISHED}`,
    });

    expect(JSON.parse(found.text)).toMatchObject({ status: 'ready', runs: [] });
    expect(started.isError).toBe(false);
    expect(JSON.parse(started.text)).toMatchObject({ status: 'in_progress', station: 'plan' });
  });

  it('should list an epic with the progress of its tasks', async function () {
    const { headers, user }: SignedIn = await forge.signInWith('member');
    const { token }: CreatedToken = await forge.createToken(headers);
    const { title, description, dod }: CreateTicketInput = buildTicketInput();
    const fields: object = { title, description, dod };
    const epic: Ticket = JSON.parse((await call(token, 'create_ticket', fields)).text);

    forge.track({ tickets: [epic.id] });

    const task: Ticket = JSON.parse((await call(token, 'create_ticket', fields)).text);

    forge.track({ tickets: [task.id] });

    // NOTE: straight to Postgres, as no API makes a ticket a task yet
    await DB.setPart(task.id, { parent_id: epic.id, part_number: 1, start_by_hand: true });

    const list: ToolAnswer = await call(token, 'list_tickets', { user_id: user.email });
    const listed: Ticket = JSON.parse(list.text).data.find(({ id }: Ticket) => id === epic.id);

    expect(listed.parts_progress).toEqual({
      total: 1,
      done: 0,
      cancelled: 0,
      running: 0,
      needs_person: 1,
      cost_usd: 0,
    });
  });

  it('should list the organizations a ticket can belong to, and the default one', async function () {
    const { headers }: SignedIn = await forge.signInWith('viewer');
    const { token }: CreatedToken = await forge.createToken(headers, 'read');
    const { text }: ToolAnswer = await call(token, 'list_organizations', {});

    expect(JSON.parse(text)).toEqual({
      data: [{ login: 'grey-mother', name: 'Grey-Mother', default: true }],
    });
  });

  it('should say, where a ticket is created, that its organization stays for good', async function () {
    const { headers }: SignedIn = await forge.signInWith('viewer');
    const { token }: CreatedToken = await forge.createToken(headers);
    const { tools }: any = resultOf(await send('tools/list', {}, bearer(token)));
    const create: any = tools.find(({ name }: { name: string }) => name === 'create_ticket');
    const { organization }: any = create.inputSchema.properties;

    expect(organization.description).toContain('list_organizations');
    expect(organization.description).toContain('gets the default one for good');
  });

  it("should pass on forge's reason when it refuses", async function () {
    const { headers }: SignedIn = await forge.signInWith('admin');
    const { token }: CreatedToken = await forge.createToken(headers, 'read');
    const { title, description, dod }: CreateTicketInput = buildTicketInput();
    const refused: ToolAnswer = await call(token, 'create_ticket', { title, description, dod });
    const missing: ToolAnswer = await call(token, 'get_ticket', { ticket: 'GM-999999999' });

    expect(refused).toEqual({ isError: true, text: 'Your role, viewer, cannot do this' });
    expect(missing).toEqual({ isError: true, text: "Ticket 'GM-999999999' does not exist" });
  });

  it('should not reach another path through a ticket ID', async function () {
    const { headers }: SignedIn = await forge.signInWith('admin');
    const { token }: CreatedToken = await forge.createToken(headers);
    const answer: ToolAnswer = await call(token, 'get_ticket', { ticket: '../users/me' });

    expect(answer).toEqual({
      isError: true,
      text: "'../users/me' is not a ticket's key or ID",
    });
  });

  it('should refuse a batch of messages', async function () {
    const { headers }: SignedIn = await forge.signInWith('viewer');
    const { token }: CreatedToken = await forge.createToken(headers);
    const message: object = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const response: AxiosResponse = await forge.client.post('mcp', [message, message], {
      headers: { accept: 'application/json, text/event-stream', ...bearer(token) },
    });

    expect(answerOf(response)).toEqual({
      status: HttpStatusCodes.BAD_REQUEST,
      body: { description: 'Send one message per request' },
    });
  });

  it('should answer 405 to a client that asks for a session stream', async function () {
    const { headers }: SignedIn = await forge.signInWith('viewer');
    const { token }: CreatedToken = await forge.createToken(headers);
    const response: AxiosResponse = await forge.client.get('mcp', {
      headers: { accept: 'text/event-stream', ...bearer(token) },
    });

    expect(response.status).toBe(HttpStatusCodes.METHOD_NOT_ALLOWED);
  });
});
