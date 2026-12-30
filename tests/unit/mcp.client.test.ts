import { PlanComment, PullRequestKey, Ticket, Gate } from '../../src/servers/tickets/tickets.types';
import { buildArtifactSummary, buildArtifact, buildTicket, buildGate } from '../utils/builders';
import { Artifact, ArtifactSummary } from '../../src/servers/artifacts/artifacts.types';
import { buildPlanComment, buildImageInput, IMAGE_DATA } from '../utils/builders';
import { ForgeClient } from '../../src/servers/mcp/mcp.client';
import { ForgeUnanswered, ForgeRefusal } from '../../src/helpers/errors';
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
    const newer: Artifact = {
      ...buildArtifact({ type: 'plan', name: 'Plan', content: 'newer' }),
      created: '2026-12-02T00:00:00.000Z',
    };

    const older: Artifact = {
      ...buildArtifact({ type: 'plan', name: 'Plan', content: 'older' }),
      created: '2026-12-01T00:00:00.000Z',
    };

    const artifacts: ArtifactSummary[] = [newer, older].map((plan) => buildArtifactSummary(plan));

    answerWith({
      [`GET /v1/tickets/${ticket.id}`]: { body: { ...ticket, artifacts } },
      [`GET /v1/artifacts/${newer.id}`]: { body: newer },
      [`GET /v1/artifacts/${older.id}`]: { body: older },
    });

    await expect(client.getPlan(ticket.id)).resolves.toContain('older');
  });

  it('should number the lines of the plan, with each comment on that version under its last line', async function () {
    const lines: string[] = ['# Goal', '', '![shot](x.png)', 'four', 'five', 'six', 'seven'];
    const content: string = `${[...lines, 'eight', 'nine', 'ten'].join('\n')}\n`;
    const plan: Artifact = buildArtifact({ type: 'plan', name: 'The plan', content });
    const version: string = '2026-01-01T00:00:00.000Z';
    const onPlan: Partial<PlanComment> = { artifact_id: plan.id, version: plan.modified };
    const range: PlanComment = {
      ...buildPlanComment({ ...onPlan, start_line: 4, end_line: 5, quote: 'four\nfive' }),
      body: 'Split this\ninto two\n',
      current: true,
    };

    const sent: PlanComment = {
      ...buildPlanComment({ ...onPlan, start_line: 5, end_line: 5, quote: 'x'.repeat(201) }),
      sent: version,
      gate_id: randomUUID(),
      current: true,
    };

    const earlier: PlanComment = {
      ...buildPlanComment({ artifact_id: plan.id, version, body: 'Gone' }),
      current: false,
    };

    answerWith({
      [`GET /v1/tickets/${ticket.id}`]: {
        body: { ...ticket, artifacts: [buildArtifactSummary(plan)] },
      },
      [`GET /v1/artifacts/${plan.id}`]: { body: plan },
      [`GET /v1/tickets/${ticket.id}/plan-comments`]: {
        body: { metadata: { total: 3 }, data: [earlier, range, sent] },
      },
    });

    await expect(client.getNumberedPlan(ticket.id)).resolves.toEqual({
      header: `Plan of ${ticket.key} · The plan · artifact_id ${plan.id} · version ${plan.modified} · 10 lines`,
      text: [
        ' 1 | # Goal',
        ' 2 | ',
        ' 3 | !\u200b[shot](x.png)',
        ' 4 | four',
        ' 5 | five',
        `      ↳ comment ${range.id} by ana@example.com on lines 4-5: "four five" — Split this`,
        '        into two',
        `      ↳ comment ${sent.id} by ana@example.com on lines 5-5, sent: "${'x'.repeat(200)}" — Say why`,
        ' 6 | six',
        ' 7 | seven',
        ' 8 | eight',
        ' 9 | nine',
        '10 | ten',
      ].join('\n'),
    });
  });

  it.each([
    { name: 'every comment', unsentOnly: undefined, query: '' },
    { name: 'the unsent comments', unsentOnly: true, query: '?sent=false' },
  ])('should list $name with no picture in them', async function ({ unsentOnly, query }) {
    const comment: PlanComment = {
      ...buildPlanComment({
        quote: 'See ![shot](https://e.example/q.png)',
        section: 'Goal ![s](https://e.example/s.png)',
        body: 'Why?\n<img\nsrc="https://e.example/b.png">',
      }),
      current: true,
    };

    const plain: PlanComment = { ...buildPlanComment({}), current: true };

    answerWith({
      [`GET /v1/tickets/${ticket.id}/plan-comments${query}`]: {
        body: { metadata: { total: 2 }, data: [comment, plain] },
      },
    });

    const text: string = await client.getPlanComments(ticket.id, unsentOnly);

    expect(JSON.parse(text)).toEqual({
      metadata: { total: 2 },
      data: [
        {
          ...comment,
          quote: 'See !\u200b[shot](https://e.example/q.png)',
          section: 'Goal !\u200b[s](https://e.example/s.png)',
          body: 'Why?\n<\u200bimg\nsrc="https://e.example/b.png">',
        },
        plain,
      ],
    });
  });

  it('should answer nothing for a 204, which has no body to read', async function () {
    const path: string = `/v1/tickets/${ticket.id}/plan-comments/1`;

    api.mockResolvedValue(new Response(null, { status: 204 }));

    await expect(client.request('DELETE', path)).resolves.toBeUndefined();
    expect(calls()).toEqual([`DELETE ${path}`]);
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

    const [, { body: sent }]: Parameters<Mock> = api.mock.lastCall ?? [];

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
