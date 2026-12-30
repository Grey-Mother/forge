import { koaPinoLogger } from '../../src/middlewares/koa-pino-logger';
import type {} from 'koa-bodyparser'; // types ctx.request.body
import { Logs } from '../../src/helpers/constants';
import { logger } from '../../src/helpers/logger';
import { randomUUID } from 'crypto';
import pino, { Logger } from 'pino';
import { Context } from 'koa';
import { vi } from 'vitest';

vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When logging an inbound request', function () {
  const middleware = koaPinoLogger();
  const requestBody: Record<string, unknown> = {
    status: 'succeeded',
    result: { plan_md: '## Goal' },
  };
  const responseBody: Record<string, unknown> = { id: randomUUID(), status: 'succeeded' };

  // NOTE: a request the router matched to `route`, or matched to no route
  function contextFor(path: string, route?: string): Context {
    const ctx = {
      path,
      originalUrl: path,
      _matchedRoute: route,
      context: {},
      query: {},
      request: { method: 'PATCH', headers: {}, body: requestBody },
      response: { status: 200, headers: {}, body: responseBody },
    };

    return ctx as unknown as Context;
  }

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should log the bodies of a ticket request', async function () {
    await middleware(contextFor(`/v1/tickets/${randomUUID()}`, '/v1/tickets/:id'), vi.fn());

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ body: requestBody }),
        response: expect.objectContaining({ body: responseBody }),
      }),
      expect.any(String),
    );
  });

  it.each([
    { name: 'a run report', path: '/v1/tickets/1/runs/2', route: '/v1/tickets/:id/runs/:run_id' },
    {
      name: 'run instructions',
      path: '/v1/tickets/1/runs/2/instructions',
      route: '/v1/tickets/:id/runs/:run_id/instructions',
    },
    {
      name: 'the events of a run',
      path: '/v1/tickets/1/runs/2/events',
      route: '/v1/tickets/:id/runs/:run_id/events',
    },
    {
      name: 'a run report in other letters',
      path: '/V1/TICKETS/1/RUNS/2',
      route: '/v1/tickets/:id/runs/:run_id',
    },
    { name: 'a GitHub hook delivery', path: '/v1/hooks/github', route: '/v1/hooks/github' },
    { name: 'an invite', path: '/v1/users', route: '/v1/users' },
    { name: 'a request refused before its route is known', path: '/v1/users', route: undefined },
    {
      name: 'a saved AI plan token',
      path: '/v1/users/me/ai-credentials/claude',
      route: '/v1/users/me/ai-credentials/:provider',
    },
    {
      name: "a run's AI plan token",
      path: '/v1/tickets/1/runs/2/ai-credentials/claude',
      route: '/v1/tickets/:id/runs/:run_id/ai-credentials/:provider',
    },
    { name: 'a new MCP server', path: '/v1/mcp-servers', route: '/v1/mcp-servers' },
    {
      name: 'a changed MCP server',
      path: '/v1/mcp-servers/1',
      route: '/v1/mcp-servers/:id',
    },
    {
      name: "a run's MCP servers",
      path: '/v1/tickets/1/runs/2/mcp-servers',
      route: '/v1/tickets/:id/runs/:run_id/mcp-servers',
    },
    { name: 'a new artifact', path: '/v1/artifacts', route: '/v1/artifacts' },
    { name: 'an artifact', path: '/v1/artifacts/1', route: '/v1/artifacts/:id' },
    {
      name: 'the comments on a plan',
      path: '/v1/tickets/1/plan-comments',
      route: '/v1/tickets/:id/plan-comments',
    },
    {
      name: 'a changed comment on a plan',
      path: '/v1/tickets/1/plan-comments/2',
      route: '/v1/tickets/:id/plan-comments/:comment_id',
    },
    { name: 'the pipeline', path: '/v1/pipeline', route: '/v1/pipeline' },
    {
      name: 'a run report with a trailing slash',
      path: '/v1/tickets/1/runs/2/',
      route: '/v1/tickets/:id/runs/:run_id',
    },
  ])('should leave the bodies of $name out', async function ({ path, route }) {
    await middleware(contextFor(path, route), vi.fn());

    const [[log]] = vi.mocked(logger.info).mock.calls as unknown as [[Record<string, object>]];

    expect(log.request).not.toHaveProperty('body');
    expect(log.response).not.toHaveProperty('body');
  });

  it("should leave the one-time code of a sign-in's callback out", async function () {
    const route: string = '/v1/auth/callback';
    const ctx: Context = contextFor(`${route}?code=one-time`, route);

    ctx.query = { code: 'one-time' };
    await middleware(ctx, vi.fn());

    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain('one-time');
  });

  it.each([
    { name: 'a list', route: '/v1/tickets' },
    { name: 'a request refused before its route is known', route: undefined },
  ])('should log the query of $name once, and nowhere the email in it', async function ({ route }) {
    const email: string = 'maya@example.com';
    const ctx: Context = contextFor('/v1/tickets', route);

    ctx.originalUrl = `/v1/tickets?page=2&user_id=${email}`;
    ctx.query = { page: '2', user_id: email };
    await middleware(ctx, vi.fn());

    const [[log]] = vi.mocked(logger.info).mock.calls as unknown as [[Record<string, object>]];
    const lines: string[] = [];
    // NOTE: pino itself, as helpers/logger sets it up, since it is what takes the email out
    const redacting: Logger = pino(
      { redact: { paths: Logs.REDACT_PATHS, censor: Logs.CENSOR } },
      { write: (line: string) => void lines.push(line) },
    );

    redacting.info(log);

    expect(JSON.parse(lines[0]).request).toMatchObject({
      url: '/v1/tickets',
      query: { page: '2', user_id: Logs.CENSOR },
    });

    expect(lines[0]).not.toContain(email);
  });

  it.each([
    { name: 'the run code', header: 'x-run-code' },
    { name: 'the MCP code', header: 'x-mcp-code' },
  ])('should censor $name an agent pod sends', function ({ header }) {
    const lines: string[] = [];
    const redacting: Logger = pino(
      { redact: { paths: Logs.REDACT_PATHS, censor: Logs.CENSOR } },
      { write: (line: string) => void lines.push(line) },
    );

    redacting.info({ request: { headers: { [header]: 'a1'.repeat(32) } } });

    expect(JSON.parse(lines[0]).request.headers).toEqual({ [header]: Logs.CENSOR });
  });

  it('should log a ticket with every email in it censored', function () {
    const email: string = 'maya@example.com';
    const lines: string[] = [];
    const redacting: Logger = pino(
      { redact: { paths: Logs.REDACT_PATHS, censor: Logs.CENSOR } },
      { write: (line: string) => void lines.push(line) },
    );
    const ticket: Record<string, unknown> = {
      key: 'GM-1',
      user_id: email,
      artifacts: [{ name: 'Plan', user_id: email }],
      gates: [{ kind: 'plan_approval', decided_by: email }, { kind: 'code_review' }],
    };
    const expected: Record<string, unknown> = {
      key: 'GM-1',
      user_id: Logs.CENSOR,
      artifacts: [{ name: 'Plan', user_id: Logs.CENSOR }],
      gates: [{ kind: 'plan_approval', decided_by: Logs.CENSOR }, { kind: 'code_review' }],
    };

    redacting.info({ response: { body: ticket } });

    expect(JSON.parse(lines[0]).response.body).toEqual(expected);
  });

  it("should log an agent's saved settings without the admin's email", function () {
    const lines: string[] = [];
    const redacting: Logger = pino(
      { redact: { paths: Logs.REDACT_PATHS, censor: Logs.CENSOR } },
      { write: (line: string) => void lines.push(line) },
    );

    redacting.info({ response: { body: { name: 'planner', modified_by: 'maya@example.com' } } });

    expect(JSON.parse(lines[0]).response.body).toEqual({
      name: 'planner',
      modified_by: Logs.CENSOR,
    });
  });
});
