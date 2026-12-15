import { newPullRequest, PullRequestRef, runTask, stateOf, succeed, fail } from '../utils/pipeline';
import { atCodeReview, codeResultOf, reviewResultOf, shownPullRequestOf } from '../utils/pipeline';
import { atGate, atPlanApproval, getTicket, openGateOf, decidedGateOf } from '../utils/pipeline';
import { Gate, GateKind, OpenGate, Ticket } from '../../src/servers/tickets/tickets.types';
import { TicketPullRequest } from '../../src/servers/tickets/tickets.types';
import { RunInstructions } from '../../src/servers/tickets/tickets.types';
import { TicketList } from '../../src/servers/tickets/tickets.types';
import { Common, Headers } from '../../src/helpers/constants';
import { getRunInstructions } from '../utils/pipeline';
import HttpStatusCodes from 'http-status-codes';
import { tearDown } from '../utils/teardown';
import { randomUUID as uuid } from 'crypto';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import DB from '../utils/db';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('GET /v1/gates/:id', function () {
  let headers: Record<string, string>;
  let ticket: Ticket;
  let gate: OpenGate;

  beforeAll(async function () {
    ticket = await atPlanApproval();
    gate = openGateOf(ticket);
  });

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
  });

  describe('2xx', function () {
    // NOTE: reading a gate names no user, like reading a ticket, so X-User-Id is optional
    it.each([
      { name: 'with X-User-Id', sent: (all: Record<string, string>) => all },
      {
        name: 'without X-User-Id',
        sent: (all: Record<string, string>) => ({
          [Headers.X_REQUEST_ID]: all[Headers.X_REQUEST_ID],
        }),
      },
    ])('should return an open gate $name', async function ({ sent }) {
      const { status, data: body }: AxiosResponse<unknown> = await API.getGateById(
        gate.id,
        sent(headers),
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id: gate.id,
          ticket_id: ticket.id,
          kind: 'plan_approval',
          status: 'open',
          created: gate.created,
          modified: gate.created,
        },
      });
    });
  });

  describe('4xx', function () {
    it('should return 404 for a gate that does not exist', async function () {
      const gateId: string = uuid();
      const { status, data: body }: AxiosResponse<unknown> = await API.getGateById(gateId, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Gate '${gateId}' does not exist` },
      });
    });

    it.each([
      {
        name: 'a non-uuid id',
        id: () => '__not_a_uuid__',
        headers: (sent: Record<string, string>) => sent,
        description: '["path/id should match format \\"uuid\\""]',
      },
      {
        name: 'a missing X-Request-Id',
        id: () => gate.id,
        headers: (sent: Record<string, string>) => ({
          [Headers.X_USER_ID]: sent[Headers.X_USER_ID],
        }),
        description: `["headers should have required property 'x-request-id'"]`,
      },
    ])('should reject $name with 400', async function ({ id, headers: toSend, description }) {
      const { status, data: body }: AxiosResponse<unknown> = await API.getGateById(
        id(),
        toSend(headers),
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });
  });
});

describe('PATCH /v1/gates/:id', function () {
  const comment: string = 'Split the migration into two steps';

  let headers: Record<string, string>;
  let userId: string;

  beforeEach(function () {
    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
  });

  describe('2xx', function () {
    it.each([
      {
        name: 'an approved plan_approval requests build',
        kind: 'plan_approval',
        decision: 'approved',
        moved: { status: 'in_progress', station: 'build' },
        runs: ['plan:succeeded:1', 'build:requested:1'],
      },
      {
        name: 'a plan_approval with changes requested requests plan again',
        kind: 'plan_approval',
        decision: 'changes_requested',
        moved: { status: 'in_progress', station: 'plan' },
        runs: ['plan:succeeded:1', 'plan:requested:2'],
      },
      {
        name: 'a rejected plan_approval cancels the ticket',
        kind: 'plan_approval',
        decision: 'rejected',
        moved: { status: 'cancelled', station: 'plan' },
        runs: ['plan:succeeded:1'],
      },
      {
        name: 'an approved code_review merges the pull requests and finishes the ticket at deploy',
        kind: 'code_review',
        decision: 'approved',
        moved: { status: 'done', station: 'deploy' },
        runs: ['plan:succeeded:1', 'build:succeeded:1', 'review:succeeded:1'],
      },
      {
        name: 'a code_review with changes requested requests a fix build',
        kind: 'code_review',
        decision: 'changes_requested',
        moved: { status: 'in_progress', station: 'build' },
        runs: ['plan:succeeded:1', 'build:succeeded:1', 'review:succeeded:1', 'build:requested:2'],
      },
      {
        name: 'a rejected code_review cancels the ticket',
        kind: 'code_review',
        decision: 'rejected',
        moved: { status: 'cancelled', station: 'review' },
        runs: ['plan:succeeded:1', 'build:succeeded:1', 'review:succeeded:1'],
      },
    ] as const)('$name', async function ({ kind, decision, moved, runs }) {
      const waiting: Ticket = await atGate(kind);
      const gate: OpenGate = openGateOf(waiting);

      expect(gate).toEqual({ id: expect.any(String), kind, created: expect.any(String) });

      const { status, data: body }: AxiosResponse<Gate> = await API.decideGate(
        gate.id,
        { status: decision, comment },
        headers,
      );

      const decided: Gate = {
        id: gate.id,
        ticket_id: waiting.id,
        kind,
        status: decision,
        decided_by: userId,
        decided: expect.any(String),
        comment,
        created: gate.created,
        modified: expect.any(String),
      };

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: decided });
      expect(body.modified).toBe(body.decided);

      const read: AxiosResponse<unknown> = await API.getGateById(gate.id, headers);

      expect({ status: read.status, body: read.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: decided,
      });

      const after: Ticket = await getTicket(waiting.id);

      expect(after).not.toHaveProperty('gate');
      expect({ status: after.status, station: after.station }).toEqual(moved);

      expect(
        after.stations.map(({ name, status, attempt }) => `${name}:${status}:${attempt}`),
      ).toEqual(runs);
    });

    it("should give the plan run requested by changes requested the gate's comment", async function () {
      const waiting: Ticket = await atPlanApproval();
      const gate: OpenGate = openGateOf(waiting);

      await API.decideGate(gate.id, { status: 'changes_requested', comment }, headers);

      const replan: Ticket = await getTicket(waiting.id);
      const planStation: RunInstructions = await getRunInstructions('plan');
      const { status, data: body }: AxiosResponse<unknown> = await API.getRunPrompt(
        replan.id,
        replan.stations[1].id,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          task: expect.stringContaining(`## Changes requested on the last plan\n\n${comment}`),
          instructions: planStation,
        },
      });
    });

    describe('When a code_review asks for changes on an R1 ticket', function () {
      let pull: PullRequestRef;
      let waiting: Ticket;
      let fixing: Ticket;

      beforeEach(async function () {
        pull = newPullRequest();
        waiting = await atCodeReview([pull]);

        await API.decideGate(
          openGateOf(waiting).id,
          { status: 'changes_requested', comment },
          headers,
        );

        fixing = await getTicket(waiting.id);
      });

      it('should give the fix run the plan, the comment and result.fix, then review and gate it again', async function () {
        const { repo, url }: TicketPullRequest = shownPullRequestOf(pull);
        const { status, data: body }: AxiosResponse<unknown> = await API.getRunPrompt(
          fixing.id,
          fixing.stations[3].id,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: {
            version: 1,
            run_id: fixing.stations[0].id,
            ticket_id: fixing.id,
            agent_type: 'plan',
            status: 'succeeded',
            task: `${runTask}\n\n## Changes requested at code review\n\n${comment}`,
            result: {
              title: 'Remove the flag',
              repos: [],
              plan_md: '## Goal',
              fix: { branch: 'agent/code-1', pull_requests: [{ repo, url }] },
            },
          },
        });

        const fixed: Ticket = await succeed(fixing, 'code', codeResultOf([pull]));
        const reviewed: Ticket = await succeed(fixed, 'review', reviewResultOf([pull]));
        const gate: OpenGate = openGateOf(reviewed);

        expect(gate.id).not.toBe(openGateOf(waiting).id);
        expect(stateOf(reviewed)).toEqual({ status: 'waiting', station: 'review', gate });

        await API.decideGate(gate.id, { status: 'approved' }, headers);

        const done: Ticket = await getTicket(waiting.id);

        expect(stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
        expect(done.pull_requests).toEqual([
          shownPullRequestOf(pull, { merged: expect.any(String) }),
        ]);
      });

      it('should leave the ticket waiting at build when the fix run fails twice', async function () {
        const retried: Ticket = await fail(fixing, 'code');
        const failed: Ticket = await fail(retried, 'code');

        expect(stateOf(failed)).toEqual({ status: 'waiting', station: 'build' });
        expect(
          failed.stations.map(({ name, status, attempt }) => `${name}:${status}:${attempt}`),
        ).toEqual([
          'plan:succeeded:1',
          'build:succeeded:1',
          'review:succeeded:1',
          'build:failed:2',
          'build:failed:3',
        ]);
      });
    });

    it('should decide a gate without a comment', async function () {
      const waiting: Ticket = await atPlanApproval();
      const gate: OpenGate = openGateOf(waiting);
      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'approved' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...gate,
          ticket_id: waiting.id,
          status: 'approved',
          decided_by: userId,
          decided: expect.any(String),
          modified: expect.any(String),
        },
      });
    });

    it('should show the open gate on the ticket and in the list while it waits, and leave it out after', async function () {
      const waiting: Ticket = await atPlanApproval();
      const gate: OpenGate = openGateOf(waiting);
      // NOTE: checks the list answers the ticket as GET does, and gives back its gate
      const listed: () => Promise<unknown> = async (): Promise<unknown> => {
        const {
          stations: _stations,
          artifacts: _artifacts,
          ...summary
        }: Ticket = await getTicket(waiting.id);
        const { status, data: body }: AxiosResponse<TicketList> = await API.listTickets(
          { user_id: waiting.user_id },
          headers,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: {
            metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 1 },
            data: [summary],
          },
        });

        return summary.gate;
      };

      expect(gate).toEqual({
        id: expect.any(String),
        kind: 'plan_approval',
        created: expect.any(String),
      });

      expect(await listed()).toEqual(gate);

      await API.decideGate(gate.id, { status: 'approved' }, headers);

      expect(await getTicket(waiting.id)).not.toHaveProperty('gate');
      expect(await listed()).toBeUndefined();
    });

    it('should take one of two decisions sent at the same time: one 200, one 409', async function () {
      const waiting: Ticket = await atPlanApproval();
      const gate: OpenGate = openGateOf(waiting);

      const responses: AxiosResponse<unknown>[] = await Promise.all([
        API.decideGate(gate.id, { status: 'approved' }, headers),
        API.decideGate(gate.id, { status: 'approved' }, headers),
      ]);

      const answers: { status: number; body: unknown }[] = responses
        .map(({ status, data: body }) => ({ status, body }))
        .toSorted((a, b) => a.status - b.status);

      expect(answers).toEqual([
        { status: HttpStatusCodes.OK, body: decidedGateOf(waiting, gate, 'approved', userId) },
        {
          status: HttpStatusCodes.CONFLICT,
          body: { description: `Gate '${gate.id}' was already decided` },
        },
      ]);

      const after: Ticket = await getTicket(waiting.id);

      expect(after.stations.map(({ name, attempt }) => `${name}:${attempt}`)).toEqual([
        'plan:1',
        'build:1',
      ]);
    });
  });

  describe('4xx', function () {
    it('should return 409 for a gate that was already decided, and change nothing', async function () {
      const waiting: Ticket = await atPlanApproval();
      const gate: OpenGate = openGateOf(waiting);

      await API.decideGate(gate.id, { status: 'approved' }, headers);

      const before: Ticket = await getTicket(waiting.id);
      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'rejected' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `Gate '${gate.id}' was already decided` },
      });

      expect(await getTicket(waiting.id)).toEqual(before);

      const read: AxiosResponse<unknown> = await API.getGateById(gate.id, headers);

      expect({ status: read.status, body: read.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: decidedGateOf(waiting, gate, 'approved', userId),
      });
    });

    it('should return 404 for a gate that does not exist', async function () {
      const gateId: string = uuid();
      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gateId,
        { status: 'approved' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Gate '${gateId}' does not exist` },
      });
    });

    it.each([
      {
        name: 'a missing X-User-Id',
        headers: (sent: Record<string, string>) => ({
          [Headers.X_REQUEST_ID]: sent[Headers.X_REQUEST_ID],
        }),
        body: { status: 'approved' },
        description: `["headers should have required property 'x-user-id'"]`,
      },
      {
        name: 'an empty X-User-Id',
        headers: (sent: Record<string, string>) => ({ ...sent, [Headers.X_USER_ID]: '' }),
        body: { status: 'approved' },
        description: '["headers/x-user-id should NOT be shorter than 1 characters"]',
      },
      {
        name: 'a missing X-Request-Id',
        headers: (sent: Record<string, string>) => ({
          [Headers.X_USER_ID]: sent[Headers.X_USER_ID],
        }),
        body: { status: 'approved' },
        description: `["headers should have required property 'x-request-id'"]`,
      },
      {
        name: 'the open status',
        headers: (sent: Record<string, string>) => sent,
        body: { status: 'open' },
        description:
          '["body/status should be equal to one of the allowed values [approved,rejected,changes_requested]"]',
      },
      {
        name: 'a missing status',
        headers: (sent: Record<string, string>) => sent,
        body: { comment: 'Looks right' },
        description: `["body should have required property 'status'"]`,
      },
      {
        name: 'a comment over 10,000 characters',
        headers: (sent: Record<string, string>) => sent,
        body: { status: 'approved', comment: 'x'.repeat(10_001) },
        description: '["body/comment should NOT be longer than 10000 characters"]',
      },
      {
        name: 'a field a person cannot set',
        headers: (sent: Record<string, string>) => sent,
        body: { status: 'approved', decided_by: 'someone' },
        description: `["body should NOT have additional properties 'decided_by'"]`,
      },
    ])(
      'should reject $name with 400 and leave the gate open',
      async function ({ headers: toSend, body: sent, description }) {
        const waiting: Ticket = await atPlanApproval();
        const gate: OpenGate = openGateOf(waiting);
        const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
          gate.id,
          sent,
          toSend(headers),
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description },
        });

        expect((await getTicket(waiting.id)).gate).toEqual(gate);
      },
    );
  });
});

describe('The gates table', function () {
  // NOTE: straight to the database: the orchestrator never opens a second gate, so no API can
  it.each<{ kind: GateKind }>([{ kind: 'plan_approval' }, { kind: 'code_review' }])(
    'should refuse a second open $kind gate on a ticket',
    async function ({ kind }) {
      const waiting: Ticket = await atGate(kind);

      await expect(DB.insertOpenGate(waiting.id, kind)).rejects.toMatchObject({
        cause: expect.objectContaining({ code: '23505', constraint: 'gates_open_idx' }),
      });
    },
  );
});
