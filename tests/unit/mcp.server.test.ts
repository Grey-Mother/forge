import { createMcpHandler, McpHttpHandler } from '@modelcontextprotocol/server';
import { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { createMcpServer } from '../../src/servers/mcp/mcp.server';
import { loadSkill } from '../../src/servers/mcp/mcp.skill';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';

vi.mock('../../src/helpers/env', () => ({ env: { HTTP_TIMEOUT: 1_000 } }));
vi.mock('../../src/helpers/logger', () => ({ logger: { warn: vi.fn() } }));

describe('MCP server', function () {
  const api: Mock = vi.fn();

  let skills: SkillCatalog;

  // NOTE: one tool call as a client sends it; the answer is one server-sent event
  async function call(name: string, args: object): Promise<object> {
    const handler: McpHttpHandler = createMcpHandler(() =>
      createMcpServer({ url: 'http://forge', headers: {}, context: {} }, skills),
    );

    const request: Request = new Request('http://forge/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });

    const response: Response = await handler.fetch(request);
    const event: string = await response.text();
    const data: string = event.split('data: ')[1];
    const { result }: { result: object } = JSON.parse(data);

    return result;
  }

  beforeAll(async function () {
    skills = await loadSkill();
  });

  beforeEach(function () {
    vi.stubGlobal('fetch', api);
  });

  afterEach(function () {
    api.mockReset();
    vi.unstubAllGlobals();
  });

  it('should refuse a misspelled pull_requests at decide_gate, and ask forge nothing', async function () {
    const result: object = await call('decide_gate', {
      ticket: 'GM-1',
      gate: 'code_review',
      gate_id: randomUUID(),
      decision: 'approved',
      pullRequests: [{ repository: 'grey-mother/forge', number: 7 }],
    });

    expect(result).toEqual({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Input validation error: Invalid arguments for tool decide_gate: Unrecognized key: "pullRequests"',
        },
      ],
    });

    expect(api).not.toHaveBeenCalled();
  });
});
