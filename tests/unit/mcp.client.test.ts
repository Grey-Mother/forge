import { buildArtifactSummary, buildArtifact, buildTicket, buildGate } from '../utils/builders';
import { Artifact, ArtifactSummary } from '../../src/servers/artifacts/artifacts.types';
import { ForgeClient } from '../../src/servers/mcp/mcp.client';
import { ForgeUnanswered, ForgeRefusal } from '../../src/helpers/errors';
import { PullRequestKey, Ticket, Gate } from '../../src/servers/tickets/tickets.types';
import { buildImageInput, IMAGE_DATA } from '../utils/builders';
import { randomUUID } from 'crypto';
import { Mock, MockInstance, vi } from 'vitest';
import { Mcp } from '../../src/helpers/constants';

vi.mock('../../src/helpers/env', () => ({ env: { HTTP_TIMEOUT: 1_000 } }));

describe('ForgeClient', function () {
  const client: ForgeClient = new ForgeClient({ url: 'http://forge', headers: {}, context: {} });
  const ticket: Ticket = buildTicket();
  const api: Mock = vi.fn();
  const timedOut: Error = new DOMException('Timed out', 'TimeoutError');

  // NOTE: what forge's API answers to each `METHOD /path`; anything else is a 404
  function answerWith(answers: Record<string, { status?: number; body: object } | Error>): void {
    api.mockImplementation((url: string, { method }: RequestInit) => {
      const route: string = `${method} ${url.replace('http://forge', '')}`;
      const answer = answers[route] ?? { status: 404, body: { description: `No ${route}` } };

      if (answer instanceof Error) return Promise.reject(answer);

      const { status = 200, body } = answer;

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

  it('should say that an artifact was saved when nobody knows if it was attached', async function () {
    answerWith({
      [`GET /v1/tickets/${ticket.id}`]: { body: ticket },
      'POST /v1/artifacts': { status: 201, body: { id: 'saved' } },
      [`POST /v1/tickets/${ticket.id}/artifacts`]: timedOut,
    });

    await expect(client.addArtifact(ticket.id, {})).rejects.toThrow(
      /'saved' was saved, but Forge did not answer whether it is attached.*Do not save it again/,
    );
  });

  it('should say to ask the user when a start is refused over unfinished tickets', async function () {
    const description: string = 'It waits for others: GM-6 failed';

    answerWith({
      'PATCH /v1/tickets/1': { status: 409, body: { description, unfinished: [{ key: 'GM-6' }] } },
      'PATCH /v1/tickets/2': { status: 409, body: { description } },
    });

    await expect(client.request('PATCH', '/v1/tickets/1', {})).rejects.toEqual(
      new ForgeRefusal(`${description}. ${Mcp.UNFINISHED}`),
    );

    await expect(client.request('PATCH', '/v1/tickets/2', {})).rejects.toEqual(
      new ForgeRefusal(description),
    );
  });

  it('should tell a write that nobody answered from one that failed, and a read from both', async function () {
    answerWith({ 'POST /v1/tickets': timedOut, 'GET /v1/tickets': timedOut });

    await expect(client.request('POST', '/v1/tickets', {})).rejects.toThrow(ForgeUnanswered);
    await expect(client.request('GET', '/v1/tickets')).rejects.toBe(timedOut);
  });

  it('should wait longer for a decision, and not call it failed when no answer comes', async function () {
    const timeout: MockInstance = vi.spyOn(AbortSignal, 'timeout');
    const gate = buildGate({ kind: 'code_review', ticket_id: ticket.id });

    answerWith({
      [`GET /v1/gates/${gate.id}`]: { body: gate },
      [`PATCH /v1/gates/${gate.id}`]: timedOut,
    });

    const deciding: Promise<void> = client.decideGate({
      ticket: ticket.id,
      gate: 'code_review',
      gate_id: gate.id,
      decision: 'approved',
    });

    await expect(deciding).rejects.toThrow(/may be saved.*merged: do not decide again/);

    expect(timeout).toHaveBeenLastCalledWith(Mcp.DECISION_TIMEOUT_MS);
  });

  it.each<{ name: string; pull_requests?: PullRequestKey[]; body: object }>([
    {
      name: 'the chosen pull requests',
      pull_requests: [{ repository: 'grey-mother/forge', number: 7 }],
      body: {
        status: 'approved',
        pull_requests: [{ repository: 'grey-mother/forge', number: 7 }],
      },
    },
    {
      name: 'an empty choice, for forge to refuse',
      pull_requests: [],
      body: { status: 'approved', pull_requests: [] },
    },
    { name: 'no choice when there is none', body: { status: 'approved' } },
  ])('should send $name with a decision', async function ({ pull_requests, body }) {
    const gate: Gate = buildGate({ kind: 'code_review', ticket_id: ticket.id });

    answerWith({
      [`GET /v1/gates/${gate.id}`]: { body: gate },
      [`PATCH /v1/gates/${gate.id}`]: { body: gate },
    });

    await client.decideGate({
      ticket: ticket.id,
      gate: 'code_review',
      gate_id: gate.id,
      decision: 'approved',
      pull_requests,
    });

    const [, { body: sent }]: [string, { body: string }] = api.mock.lastCall as [
      string,
      { body: string },
    ];

    expect(JSON.parse(sent)).toEqual(body);
  });

  it('should take the pictures out of an artifact, and keep the rest of it', async function () {
    const artifact = buildArtifact({ type: 'plan', name: 'The plan', content: 'a ![b](c)' });

    answerWith({ 'GET /v1/artifacts/1': { body: artifact } });

    await expect(client.getArtifact('1')).resolves.toEqual({
      artifact: { ...artifact, content: 'a !\u200b[b](c)' },
    });
  });

  it('should split an image into its type and data, and leave its content out of the rest', async function () {
    const artifact: Artifact = buildArtifact(buildImageInput());

    answerWith({ 'GET /v1/artifacts/1': { body: artifact } });

    await expect(client.getArtifact('1')).resolves.toEqual({
      artifact: buildArtifactSummary(artifact),
      image: { mimeType: 'image/png', data: IMAGE_DATA['image/png'] },
    });
  });

  it('should keep a plan that starts as an image as text', async function () {
    const artifact: Artifact = buildArtifact({ ...buildImageInput(), type: 'plan' });

    answerWith({ 'GET /v1/artifacts/1': { body: artifact } });

    await expect(client.getArtifact('1')).resolves.toEqual({ artifact });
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
