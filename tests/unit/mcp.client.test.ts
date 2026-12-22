import { buildArtifactSummary, buildArtifact, buildTicket, buildGate } from '../utils/builders';
import { ForgeClient } from '../../src/servers/mcp/mcp.client';
import { ForgeRefusal } from '../../src/helpers/errors';
import { Ticket } from '../../src/servers/tickets/tickets.types';
import { ArtifactSummary } from '../../src/servers/artifacts/artifacts.types';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';

vi.mock('../../src/helpers/env', () => ({ env: { HTTP_TIMEOUT: 1_000 } }));

describe('ForgeClient', function () {
  const client: ForgeClient = new ForgeClient({ url: 'http://forge', headers: {}, context: {} });
  const ticket: Ticket = buildTicket();
  const api: Mock = vi.fn();

  // NOTE: what forge's API answers to each `METHOD /path`; anything else is a 404
  function answerWith(answers: Record<string, { status?: number; body: object }>): void {
    api.mockImplementation((url: string, { method }: RequestInit) => {
      const route: string = `${method} ${url.replace('http://forge', '')}`;
      const { status = 200, body } = answers[route] ?? {
        status: 404,
        body: { description: `No ${route}` },
      };

      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    });
  }

  function calls(): string[] {
    const made: string[] = api.mock.calls.map(
      ([url, { method }]) => `${method} ${url.replace('http://forge', '')}`,
    );

    return made;
  }

  beforeEach(function () {
    vi.stubGlobal('fetch', api);
  });

  afterEach(function () {
    api.mockReset();
    vi.unstubAllGlobals();
  });

  it('should read the plan that was attached last, as the build does, also when it is the older one', async function () {
    const plan: ArtifactSummary = buildArtifactSummary(
      buildArtifact({ type: 'plan', name: 'The plan', content: '#' }),
    );

    const newer: ArtifactSummary = {
      ...plan,
      id: randomUUID(),
      created: '2026-12-02T00:00:00.000Z',
    };

    const older: ArtifactSummary = {
      ...plan,
      id: randomUUID(),
      created: '2026-12-01T00:00:00.000Z',
    };

    answerWith({
      [`GET /v1/tickets/${ticket.id}`]: { body: { ...ticket, artifacts: [newer, older] } },
      [`GET /v1/artifacts/${newer.id}`]: { body: { content: 'newer' } },
      [`GET /v1/artifacts/${older.id}`]: { body: { content: 'older' } },
    });

    await expect(client.getPlan(ticket.id)).resolves.toContain('older');
  });

  it.each(['', '.', '..', '../users/me', 'a ticket'])(
    'should refuse %j as a ticket before it calls anything',
    async function (name) {
      await expect(client.addArtifact(name, {})).rejects.toThrow(ForgeRefusal);

      expect(api).not.toHaveBeenCalled();
    },
  );

  it('should say that an artifact was saved when attaching it is refused', async function () {
    answerWith({
      [`GET /v1/tickets/${ticket.id}`]: { body: ticket },
      'POST /v1/artifacts': { status: 201, body: { id: 'saved' } },
      [`POST /v1/tickets/${ticket.id}/artifacts`]: { status: 403, body: { description: 'No.' } },
    });

    await expect(client.addArtifact(ticket.id, {})).rejects.toThrow(
      /'saved' was saved but not attached: No.*Do not save it again/,
    );
  });

  it.each([
    { name: 'of another kind', change: { kind: 'code_review' as const } },
    { name: 'of another ticket', change: { ticket_id: randomUUID() } },
  ])('should not decide a gate $name', async function ({ change }) {
    const gate = buildGate({ kind: 'plan_approval', ticket_id: ticket.id, ...change });

    answerWith({ [`GET /v1/gates/${gate.id}`]: { body: gate } });

    const deciding: Promise<void> = client.decideGate({
      ticket: ticket.id,
      gate: 'plan_approval',
      gate_id: gate.id,
      decision: 'approved',
    });

    await expect(deciding).rejects.toThrow(/is not the plan_approval gate/);

    expect(calls()).toEqual([`GET /v1/gates/${gate.id}`]);
  });
});
