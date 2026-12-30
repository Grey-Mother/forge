import { CreatePlanCommentInput, PlanCommentList } from '../../src/servers/tickets/tickets.types';
import { CreateTicketInput, RunInstructions } from '../../src/servers/tickets/tickets.types';
import { PlanComment, OpenGate, Ticket } from '../../src/servers/tickets/tickets.types';
import { Mcp } from '../../src/helpers/constants';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import { buildPipeline, buildTicketInput } from '../utils/builders';
import { buildImageInput, IMAGE_DATA } from '../utils/builders';
import { CreatedToken } from '../../src/servers/tokens/tokens.types';
import { SignInForge, SignedIn } from '../utils/sign-in';
import { buildSignInApp, signInSettings } from '../utils/sign-in-app';
import { OidcFake } from '../utils/oidc';
import Koa, { Middleware, Context, Next } from 'koa';
import { deleteCreated } from '../utils/teardown';
import HttpStatusCodes from 'http-status-codes';
import * as Pipeline from '../utils/pipeline';
import githubFake from '../utils/github';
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
    await githubFake.serve();
    Object.assign(signIn, await signInSettings(provider, forge));

    const app: Koa = await buildSignInApp(pool, buildPipeline());

    await forge.start(app);
  });

  afterAll(async function () {
    await deleteCreated();
    await githubFake.stop();
    await forge.stop();
    await provider.stop();
    await pool.end();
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
      'add_plan_comment',
      'create_ticket',
      'decide_gate',
      'delete_plan_comment',
      'edit_plan_comment',
      'get_artifact',
      'get_plan',
      'get_run',
      'get_ticket',
      'list_artifacts',
      'list_organizations',
      'list_plan_comments',
      'list_tickets',
      'show_board',
      'show_ticket',
      'start_ticket',
      'update_ticket',
    ]);

    expect(
      tools
        .filter(
          ({ _meta }: { _meta?: Record<string, unknown> }) =>
            _meta?.['anthropic/requiresUserInteraction'],
        )
        .map(({ name }: { name: string }) => name),
    ).toEqual(['start_ticket', 'decide_gate']);

    expect(gate.description).toContain('only those in pull_requests');
    expect(gate.inputSchema.properties).toHaveProperty('pull_requests');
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
    const [, comments]: string[] = contents[0].text.split('## Plan comments\n');

    expect(contents[0].text).toMatch(/^---\nname: forge\n/);
    expect(comments).toContain('add_plan_comment');
    expect(comments).toMatch(/Before you approve[^]*list_plan_comments[^]*ask again/);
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

    const narrowed: ToolAnswer = await call(token, 'decide_gate', {
      ...decision,
      gate: 'plan_approval',
      pull_requests: [{ repository: 'grey-mother/forge', number: 7 }],
    });

    const mistyped: ToolAnswer = await call(token, 'decide_gate', {
      ...decision,
      gate: 'plan_approval',
      pullRequests: [{ repository: 'grey-mother/forge', number: 7 }],
    });

    const unchanged: ToolAnswer = await call(token, 'get_ticket', { ticket: key });
    const { gate: undecided }: Ticket = JSON.parse(unchanged.text);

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
    expect(narrowed).toEqual({
      isError: true,
      text: `Gate '${gate?.id}' is a plan_approval gate; pull requests can only be chosen at a code_review gate`,
    });

    expect(mistyped).toEqual({
      isError: true,
      text: 'Input validation error: Invalid arguments for tool decide_gate: Unrecognized key: "pullRequests"',
    });

    expect(undecided).toEqual(gate);
    expect(decided.text).toContain(`- ✓ Approve plan · approved by ${approver.user.email}`);
    expect(decided.text).toContain('- ● **build**');
    expect(board.text).toContain(key);
  });

  describe('When a ticket waits at Check the UI', function () {
    let token: string;
    let ticket: Ticket;

    beforeEach(async function () {
      const { headers }: SignedIn = await forge.signInWith('approver');

      ({ token } = await forge.createToken(headers, 'approve'));
      ticket = await Pipeline.atUiCheck();
    });

    it.each([
      {
        decision: 'approved',
        comment: undefined,
        moved: { status: 'in_progress', station: 'review' },
      },
      {
        decision: 'changes_requested',
        comment: '### Board, desktop\nToo wide',
        moved: { status: 'in_progress', station: 'build' },
      },
      {
        decision: 'rejected',
        comment: undefined,
        moved: { status: 'cancelled', station: 'build' },
      },
    ])(
      'should show its gate and carry out $decision',
      async function ({ decision, comment, moved }) {
        const { id: gate_id }: OpenGate = Pipeline.openGateOf(ticket);
        const shown: ToolAnswer = await call(token, 'show_ticket', { ticket: ticket.key });
        const decided: ToolAnswer = await call(token, 'decide_gate', {
          ticket: ticket.key,
          gate: 'ui_check',
          gate_id,
          decision,
          comment,
        });

        const after: Ticket = await Pipeline.getTicket(ticket.id);

        expect(shown.text).toContain('- ◆ **Check the UI**');
        expect(shown.text).toContain(`gate_id ${gate_id}`);
        expect(decided.isError).toBe(false);
        expect(Pipeline.stateOf(after)).toEqual(moved);
        expect(after.gates.at(-1)).toMatchObject({ kind: 'ui_check', status: decision });
      },
    );

    it('should refuse changes_requested without a comment, and leave the gate open', async function () {
      const { id: gate_id }: OpenGate = Pipeline.openGateOf(ticket);
      const refused: ToolAnswer = await call(token, 'decide_gate', {
        ticket: ticket.key,
        gate: 'ui_check',
        gate_id,
        decision: 'changes_requested',
      });

      const after: Ticket = await Pipeline.getTicket(ticket.id);

      expect(refused).toEqual({
        isError: true,
        text: `Gate '${gate_id}' needs a comment that says what to change`,
      });
      expect(after.gate).toEqual(ticket.gate);
    });
  });

  describe('When a plan waits for comments', function () {
    let approver: SignedIn;
    let token: string;
    let ticket: Ticket;
    let plan: Artifact;

    // NOTE: over the API, as the UI does it
    async function commentAs(
      { headers }: SignedIn,
      comment: Partial<CreatePlanCommentInput>,
    ): Promise<PlanComment> {
      const { data }: AxiosResponse<PlanComment> = await forge.client.post(
        `v1/tickets/${ticket.id}/plan-comments`,
        { artifact_id: plan.id, version: plan.modified, start_line: 1, body: 'Why?', ...comment },
        { headers },
      );

      return data;
    }

    async function listAs({ headers }: SignedIn): Promise<PlanCommentList> {
      const { data }: AxiosResponse<PlanCommentList> = await forge.client.get(
        `v1/tickets/${ticket.id}/plan-comments`,
        { headers },
      );

      return data;
    }

    beforeEach(async function () {
      approver = await forge.signInWith('approver');
      ({ token } = await forge.createToken(approver.headers, 'approve'));

      const created: Ticket = await forge.createTicketOf(approver, { risk: { level: 'R2' } });

      await forge.client.patch(
        `v1/tickets/${created.id}/runs/${created.runs[0].id}`,
        { status: 'succeeded', result: { plan: '# Goal' } },
        { headers: { 'x-request-id': randomUUID() } },
      );

      const added: ToolAnswer = await call(token, 'add_artifact', {
        ticket: created.key,
        type: 'plan',
        name: 'The plan',
        content: '# Goal\nNo flag.\nAt all.\n',
      });

      const found: ToolAnswer = await call(token, 'get_ticket', { ticket: created.key });

      ticket = JSON.parse(found.text);
      plan = JSON.parse(added.text);
      forge.track({ artifacts: [plan.id] });
    });

    it('should let a viewer list the comments over the API', async function () {
      const viewer: SignedIn = await forge.signInWith('viewer');
      const comment: PlanComment = await commentAs(approver, {});
      const { status, data: body }: AxiosResponse<PlanCommentList> = await forge.client.get(
        `v1/tickets/${ticket.id}/plan-comments`,
        { headers: viewer.headers },
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { metadata: { total: 1 }, data: [comment] },
      });
    });

    it('should number the plan, with a comment from the UI after its last line, and say in a part of its own that it is data', async function () {
      const { id }: PlanComment = await commentAs(approver, { start_line: 1, end_line: 2 });
      const response: AxiosResponse = await send(
        'tools/call',
        { name: 'get_plan', arguments: { ticket: ticket.key, lines: true } },
        bearer(token),
      );

      expect(resultOf(response).content.map(({ text }: { text: string }) => text)).toEqual([
        `Plan of ${ticket.key} · The plan · artifact_id ${plan.id} · version ${plan.modified} · 3 lines`,
        [
          '1 | # Goal',
          '2 | No flag.',
          `      ↳ comment ${id} by ${approver.user.email} on lines 1-2: "# Goal No flag." — Why?`,
          '3 | At all.',
        ].join('\n'),
        Mcp.PLAN_COMMENTS_NOTE,
      ]);
    });

    it("should add, list, edit and delete the caller's own comments, and refuse wrong lines or another version", async function () {
      const writer: CreatedToken = await forge.createToken(approver.headers);
      const input: object = {
        ticket: ticket.key,
        artifact_id: plan.id,
        version: plan.modified,
        start_line: 2,
        body: 'Which flag?',
      };

      const added: ToolAnswer = await call(writer.token, 'add_plan_comment', input);
      const comment: PlanComment = JSON.parse(added.text);
      const own: object = { ticket: ticket.key, comment_id: comment.id };
      const outside: ToolAnswer = await call(writer.token, 'add_plan_comment', {
        ...input,
        end_line: 4,
      });

      const stale: ToolAnswer = await call(writer.token, 'add_plan_comment', {
        ...input,
        version: '2026-01-01T00:00:00.000Z',
      });

      const { data }: PlanCommentList = await listAs(approver);
      const edited: ToolAnswer = await call(writer.token, 'edit_plan_comment', {
        ...own,
        body: 'All of them?',
      });

      const listed: ToolAnswer = await call(writer.token, 'list_plan_comments', {
        ticket: ticket.key,
        unsent_only: true,
      });

      const deleted: ToolAnswer = await call(writer.token, 'delete_plan_comment', own);
      const [list, note]: string[] = listed.text.split('\n');

      expect(comment).toMatchObject({ user_id: approver.user.email, quote: 'No flag.' });
      expect(data).toEqual([comment]);
      expect(outside).toEqual({
        isError: true,
        text: 'Lines 2-4 are outside the plan, which has 3 lines',
      });

      expect(stale).toEqual({
        isError: true,
        text: `This is not the latest version of ${ticket.key}'s plan; comment on artifact ${plan.id}, version ${plan.modified}`,
      });

      expect(JSON.parse(edited.text)).toMatchObject({ id: comment.id, body: 'All of them?' });
      expect(JSON.parse(list)).toEqual({
        metadata: { total: 1 },
        data: [JSON.parse(edited.text)],
      });

      expect(note).toBe(Mcp.COMMENTS_NOTE);
      expect(deleted).toEqual({ isError: false, text: `Comment ${comment.id} is deleted` });
      await expect(listAs(approver)).resolves.toEqual({ metadata: { total: 0 }, data: [] });
    });

    it("should refuse to change someone else's comment, also to an admin's token", async function () {
      const { id }: PlanComment = await commentAs(approver, {});
      const admin: SignedIn = await forge.signInWith('admin');
      const other: CreatedToken = await forge.createToken(admin.headers);
      const theirs: object = { ticket: ticket.key, comment_id: id };
      const refusal: ToolAnswer = { isError: true, text: 'Only its author can change a comment' };

      await expect(
        call(other.token, 'edit_plan_comment', { ...theirs, body: 'x' }),
      ).resolves.toEqual(refusal);

      await expect(call(other.token, 'delete_plan_comment', theirs)).resolves.toEqual(refusal);
    });

    it('should send the comments with a decision that has no comment of its own, and keep them then', async function () {
      const { id }: PlanComment = await commentAs(approver, { start_line: 2, body: 'Which?' });
      const decided: ToolAnswer = await call(token, 'decide_gate', {
        ticket: ticket.key,
        gate: 'plan_approval',
        gate_id: ticket.gate?.id,
        decision: 'changes_requested',
      });

      const { runs }: Ticket = JSON.parse(
        (await call(token, 'get_ticket', { ticket: ticket.key })).text,
      );

      const { data }: AxiosResponse<RunInstructions> = await forge.client.get(
        `v1/tickets/${ticket.id}/runs/${runs[1].id}/instructions`,
        { headers: { 'x-request-id': randomUUID() } },
      );

      const deleted: ToolAnswer = await call(token, 'delete_plan_comment', {
        ticket: ticket.key,
        comment_id: id,
      });

      expect(decided.isError).toBe(false);
      expect(data.task).toContain('\n  - Line 2 · Goal, quoting:\n    > No flag.\n    Which?');

      expect(deleted).toEqual({
        isError: true,
        text: `Comment '${id}' was sent; it can no longer change`,
      });
    });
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

  it('should say which pull request the reviewer still refuses once the rounds are used up', async function () {
    const { headers }: SignedIn = await forge.signInWith('viewer');
    const { token }: CreatedToken = await forge.createToken(headers);
    const pull: Pipeline.PullRequestRef = Pipeline.newPullRequest();
    const other: Pipeline.PullRequestRef = Pipeline.newPullRequest('Grey-Mother/agent');
    const built: Record<string, unknown> = Pipeline.codeResultOf([pull, other]);
    const reviews: object[] = [
      { ...pull, verdict: 'request_changes' },
      { ...other, verdict: 'approve' },
    ];

    const first: Ticket = await Pipeline.inReview([pull, other]);
    const fixing: Ticket = await Pipeline.succeed(first, 'review', { reviews });
    const second: Ticket = await Pipeline.succeed(fixing, 'code', built);
    const fixingAgain: Ticket = await Pipeline.succeed(second, 'review', { reviews });
    const early: ToolAnswer = await call(token, 'show_ticket', { ticket: first.key });
    const third: Ticket = await Pipeline.succeed(fixingAgain, 'code', built);

    await Pipeline.succeed(third, 'review', { reviews });

    const shown: ToolAnswer = await call(token, 'show_ticket', { ticket: first.key });
    const refused: string = `https://github.com/${pull.repository}/pull/${pull.number}`;
    const approved: string = `https://github.com/${other.repository}/pull/${other.number}`;
    const reason: string = 'the reviewer still asks for changes after 2 rounds';

    expect(early.text).not.toContain('the reviewer still asks for changes');
    expect(shown.text).toContain(`${refused} · ${reason}`);
    expect(shown.text).not.toContain(`${approved} · ${reason}`);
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
