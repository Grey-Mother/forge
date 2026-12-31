import { Gate, GateKind, OpenGate, Ticket } from '../../src/servers/tickets/tickets.types';
import { PlanCommentList, RunInstructions } from '../../src/servers/tickets/tickets.types';
import { TicketList, TicketSummary } from '../../src/servers/tickets/tickets.types';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import { GateDecision } from '../../src/servers/tickets/tickets.types';
import { Common, Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import * as Pipeline from '../utils/pipeline';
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
    ticket = await Pipeline.atPlanApproval();
    gate = Pipeline.openGateOf(ticket);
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
    it.each<{
      name: string;
      kind: GateKind;
      decision: GateDecision;
      moved: Pick<Ticket, 'status' | 'station'>;
      lists?: boolean;
      runs: string[];
    }>([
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
        name: 'an approved ui_check requests review',
        kind: 'ui_check',
        decision: 'approved',
        moved: { status: 'in_progress', station: 'review' },
        runs: ['plan:succeeded:1', 'build:succeeded:1', 'review:requested:1'],
      },
      {
        name: 'a ui_check with changes requested requests build again',
        kind: 'ui_check',
        decision: 'changes_requested',
        moved: { status: 'in_progress', station: 'build' },
        runs: ['plan:succeeded:1', 'build:succeeded:1', 'build:requested:2'],
      },
      {
        name: 'a rejected ui_check cancels the ticket',
        kind: 'ui_check',
        decision: 'rejected',
        moved: { status: 'cancelled', station: 'build' },
        runs: ['plan:succeeded:1', 'build:succeeded:1'],
      },
      {
        name: 'an approved code_review merges the pull requests and finishes the ticket at deploy',
        kind: 'code_review',
        decision: 'approved',
        moved: { status: 'done', station: 'deploy' },
        lists: true,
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
    ])('$name', async function ({ kind, decision, moved, lists, runs }) {
      const waiting: Ticket = await Pipeline.atGate(kind);
      const gate: OpenGate = Pipeline.openGateOf(waiting);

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
        ...(lists && { pull_requests: waiting.pull_requests.map(Pipeline.keyOf) }),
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

      const after: Ticket = await Pipeline.getTicket(waiting.id);

      expect(after).not.toHaveProperty('gate');
      expect({ status: after.status, station: after.station }).toEqual(moved);
      expect(after.gates).toEqual([decided]);

      expect(
        after.runs.map(({ station, status, attempt }) => `${station}:${status}:${attempt}`),
      ).toEqual(runs);
    });

    it('should give each plan run requested by changes requested the plan task with the earlier plan and every such decision, oldest first, then the build run the build task with the plan', async function () {
      const waiting: Ticket = await Pipeline.atPlanApproval();
      const gate: OpenGate = Pipeline.openGateOf(waiting);
      const { data: plan }: AxiosResponse<Artifact> = await API.createArtifact(
        { type: 'plan', name: 'Plan', content: '## Goal\nNo flag.' },
        headers,
      );

      await API.attachArtifacts(waiting.id, [plan], headers);

      const first: AxiosResponse<Gate> = await API.decideGate(
        gate.id,
        { status: 'changes_requested', comment },
        headers,
      );

      const replan: Ticket = await Pipeline.getTicket(waiting.id);
      const again: AxiosResponse<RunInstructions> = await API.getRunInstructions(
        replan.id,
        replan.runs[1].id,
      );

      expect({ status: again.status, body: again.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: await Pipeline.getInstructions('plan', replan, [first.data]),
      });

      expect(again.data.task).toBe(
        [
          'Plan this ticket.',
          '',
          `# ${replan.title}`,
          replan.description,
          '',
          '## Done when',
          ...replan.dod.map((item) => `- ${item}`),
          '',
          '## The earlier plan',
          '## Goal',
          'No flag.',
          '',
          '## Changes people asked for on earlier plans',
          `- ${comment} (${first.data.decided})`,
        ].join('\n'),
      );

      // NOTE: the second decision leaves no comment
      const replanned: Ticket = await Pipeline.succeed(replan, 'plan');
      const secondGate: OpenGate = Pipeline.openGateOf(replanned);
      const second: AxiosResponse<Gate> = await API.decideGate(
        secondGate.id,
        { status: 'changes_requested' },
        headers,
      );

      const third: Ticket = await Pipeline.getTicket(waiting.id);
      const twice: AxiosResponse<RunInstructions> = await API.getRunInstructions(
        third.id,
        third.runs[2].id,
      );

      expect({ status: twice.status, body: twice.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: await Pipeline.getInstructions('plan', third, [first.data, second.data]),
      });

      expect(twice.data.task.endsWith(`\n- (no comment) (${second.data.decided})`)).toBe(true);

      const approved: Ticket = await Pipeline.succeed(third, 'plan');
      const thirdGate: OpenGate = Pipeline.openGateOf(approved);

      const last: AxiosResponse<Gate> = await API.decideGate(
        thirdGate.id,
        { status: 'approved' },
        headers,
      );

      const building: Ticket = await Pipeline.getTicket(waiting.id);

      expect(building.gates).toEqual([first.data, second.data, last.data]);

      const build: AxiosResponse<RunInstructions> = await API.getRunInstructions(
        building.id,
        building.runs[3].id,
      );

      expect({ status: build.status, body: build.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: await Pipeline.getInstructions('build', building),
      });

      expect(build.data.task).toContain('## Plan\n## Goal\nNo flag.\n');
    });

    describe('When people commented on lines of the plan', function () {
      const content: string = '# Goal\nNo flag.\n\n## Rollout\nOne step.\nThen another.\n';
      let waiting: Ticket;
      let gate: OpenGate;
      let plan: Artifact;

      // NOTE: what follows the wording of the changes in the task of the ticket's last run
      async function changesOf(ticketId: string): Promise<string> {
        const { id, runs }: Ticket = await Pipeline.getTicket(ticketId);
        const { data }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
          id,
          runs[runs.length - 1].id,
        );

        const [, changes]: string[] = data.task.split(
          '## Changes people asked for on earlier plans\n',
        );

        return changes;
      }

      async function sentOf(ticketId: string): Promise<(string | undefined)[][]> {
        const { data: list }: AxiosResponse<PlanCommentList> = await API.listPlanComments(
          ticketId,
          {},
          headers,
        );

        const sent: (string | undefined)[][] = list.data.map(({ body, gate_id }) => [
          body,
          gate_id,
        ]);

        return sent;
      }

      beforeEach(async function () {
        waiting = await Pipeline.atPlanApproval();
        gate = Pipeline.openGateOf(waiting);
        plan = await Pipeline.attachPlan(waiting.id, content);
      });

      it('should send them with their lines, heading and quote under the decision, and mark them sent', async function () {
        await Pipeline.commentOn(waiting.id, plan, {
          start_line: 5,
          end_line: 6,
          body: 'Do it\nin one',
        });

        await Pipeline.commentOn(waiting.id, plan, {
          start_line: 2,
          quote: 'flag',
          body: 'Which?',
        });

        const { data: decided }: AxiosResponse<Gate> = await API.decideGate(
          gate.id,
          { status: 'changes_requested', comment },
          headers,
        );

        const { data: list }: AxiosResponse<PlanCommentList> = await API.listPlanComments(
          waiting.id,
          { sent: 'true' },
          headers,
        );

        await expect(changesOf(waiting.id)).resolves.toBe(
          [
            `- ${comment} (${decided.decided})`,
            '  - Line 2 · Goal, quoting:',
            '    > flag',
            '    Which?',
            '  - Lines 5-6 · Rollout, quoting:',
            '    > One step.',
            '    > Then another.',
            '    Do it',
            '    in one',
          ].join('\n'),
        );

        expect(list.data).toEqual([
          expect.objectContaining({ gate_id: gate.id, sent: expect.any(String) }),
          expect.objectContaining({ gate_id: gate.id, sent: expect.any(String) }),
        ]);
      });

      it('should send each only once, and mark those of the earlier round as on an earlier version', async function () {
        await Pipeline.commentOn(waiting.id, plan, { start_line: 5, body: 'First' });

        const { data: first }: AxiosResponse<Gate> = await API.decideGate(
          gate.id,
          { status: 'changes_requested' },
          headers,
        );

        const replan: Ticket = await Pipeline.getTicket(waiting.id);
        const again: Ticket = await Pipeline.succeed(replan, 'plan');
        const newer: Artifact = await Pipeline.attachPlan(waiting.id, '# New\nText');
        const { id: secondId }: OpenGate = Pipeline.openGateOf(again);

        await Pipeline.commentOn(waiting.id, newer, { start_line: 2, body: 'Second' });

        const { data: second }: AxiosResponse<Gate> = await API.decideGate(
          secondId,
          { status: 'changes_requested' },
          headers,
        );

        await expect(changesOf(waiting.id)).resolves.toBe(
          [
            `- (no comment) (${first.decided})`,
            '  - Line 5 · Rollout (on an earlier version), quoting:',
            '    > One step.',
            '    First',
            `- (no comment) (${second.decided})`,
            '  - Line 2 · New, quoting:',
            '    > Text',
            '    Second',
          ].join('\n'),
        );

        await expect(sentOf(waiting.id)).resolves.toEqual([
          ['First', gate.id],
          ['Second', secondId],
        ]);
      });

      it('should send one left on the text before an edit too, and say it is on an earlier version', async function () {
        await Pipeline.commentOn(waiting.id, plan, { start_line: 5, body: 'Before' });

        const { data: edited }: AxiosResponse<Artifact> = await API.updateArtifact(
          plan.id,
          { content: 'Other text' },
          headers,
        );

        await Pipeline.commentOn(waiting.id, edited, { start_line: 1, body: 'After' });

        const { data: decided }: AxiosResponse<Gate> = await API.decideGate(
          gate.id,
          { status: 'changes_requested' },
          headers,
        );

        await expect(changesOf(waiting.id)).resolves.toBe(
          [
            `- (no comment) (${decided.decided})`,
            '  - Line 1, quoting:',
            '    > Other text',
            '    After',
            '  - Line 5 · Rollout (on an earlier version), quoting:',
            '    > One step.',
            '    Before',
          ].join('\n'),
        );
      });

      it.each([{ status: 'approved' }, { status: 'rejected' }])(
        'should leave them unsent when the plan is $status',
        async function ({ status }) {
          await Pipeline.commentOn(waiting.id, plan, { start_line: 1, body: 'Too late' });
          await API.decideGate(gate.id, { status }, headers);

          await expect(sentOf(waiting.id)).resolves.toEqual([['Too late', undefined]]);
        },
      );

      it('should send none with a decision that is refused, or with one at code review', async function () {
        await Pipeline.commentOn(waiting.id, plan, { start_line: 1, body: 'Too late' });
        await API.decideGate(gate.id, { status: 'approved' }, headers);

        const { status }: AxiosResponse<Gate> = await API.decideGate(
          gate.id,
          { status: 'changes_requested' },
          headers,
        );

        const pull: Pipeline.PullRequestRef = Pipeline.newPullRequest();
        const building: Ticket = await Pipeline.getTicket(waiting.id);
        const built: Ticket = await Pipeline.succeed(
          building,
          'code',
          Pipeline.codeResultOf([pull]),
        );

        const reviewed: Ticket = await Pipeline.succeed(
          built,
          'review',
          Pipeline.reviewResultOf([pull]),
        );

        await API.decideGate(
          Pipeline.openGateOf(reviewed).id,
          { status: 'changes_requested', comment },
          headers,
        );

        expect(status).toBe(HttpStatusCodes.CONFLICT);
        await expect(sentOf(waiting.id)).resolves.toEqual([['Too late', undefined]]);
      });
    });

    describe('When a code_review asks for changes on an R1 ticket', function () {
      let pull: Pipeline.PullRequestRef;
      let waiting: Ticket;
      let decided: OpenGate;
      let asked: Gate;
      let fixing: Ticket;

      beforeEach(async function () {
        pull = Pipeline.newPullRequest();
        waiting = await Pipeline.atCodeReview([pull]);
        decided = Pipeline.openGateOf(waiting);

        const decision: AxiosResponse<Gate> = await API.decideGate(
          decided.id,
          { status: 'changes_requested', comment },
          headers,
        );

        asked = decision.data;
        fixing = await Pipeline.getTicket(waiting.id);
      });

      it('should give the fix run the build task with the comment, and its review the review task with it, then gate it again', async function () {
        const fix: AxiosResponse<RunInstructions> = await API.getRunInstructions(
          fixing.id,
          fixing.runs[3].id,
        );

        expect({ status: fix.status, body: fix.data }).toEqual({
          status: HttpStatusCodes.OK,
          body: await Pipeline.getInstructions('build', fixing, [asked]),
        });

        expect(fix.data.task).toBe(
          [
            `Implement ticket ${fixing.key}. Follow its plan, when it has one.`,
            '',
            `# ${fixing.title}`,
            fixing.description,
            '',
            '## Plan',
            '(none)',
            '',
            '## Repositories',
            ...fixing.repositories,
            '',
            '## Changes requested at code review',
            `- ${comment} (${asked.decided})`,
            '',
            "Push your fixes to the ticket's existing pull requests. Open no new pull request.",
          ].join('\n'),
        );

        const codeResult: Record<string, unknown> = Pipeline.codeResultOf([pull]);
        const reviewResult: Record<string, unknown> = Pipeline.reviewResultOf([pull]);
        const fixed: Ticket = await Pipeline.succeed(fixing, 'code', codeResult);
        const review: AxiosResponse<RunInstructions> = await API.getRunInstructions(
          fixed.id,
          fixed.runs[4].id,
        );

        expect({ status: review.status, body: review.data }).toEqual({
          status: HttpStatusCodes.OK,
          body: await Pipeline.getInstructions('review', fixed, [asked]),
        });

        const reviewed: Ticket = await Pipeline.succeed(fixed, 'review', reviewResult);
        const gate: OpenGate = Pipeline.openGateOf(reviewed);

        expect(gate.id).not.toBe(decided.id);
        expect(Pipeline.stateOf(reviewed)).toEqual({ status: 'waiting', station: 'review', gate });

        await API.decideGate(gate.id, { status: 'approved' }, headers);

        const done: Ticket = await Pipeline.getTicket(waiting.id);

        expect(Pipeline.stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
        expect(done.pull_requests).toEqual([
          Pipeline.shownPullRequestOf(pull, { merged: expect.any(String) }),
        ]);
      });

      it('should drop an unmerged pull request the fix run replaced, and finish with the new one', async function () {
        const replacement: Pipeline.PullRequestRef = Pipeline.newPullRequest();
        const codeResult: Record<string, unknown> = Pipeline.codeResultOf([replacement]);
        const reviewResult: Record<string, unknown> = Pipeline.reviewResultOf([replacement]);
        const fixed: Ticket = await Pipeline.succeed(fixing, 'code', codeResult);
        const reviewed: Ticket = await Pipeline.succeed(fixed, 'review', reviewResult);
        const gate: OpenGate = Pipeline.openGateOf(reviewed);

        await API.decideGate(gate.id, { status: 'approved' }, headers);

        const done: Ticket = await Pipeline.getTicket(waiting.id);

        expect(fixed.pull_requests).toEqual([Pipeline.shownPullRequestOf(replacement)]);
        expect(Pipeline.stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
      });

      it('should leave the ticket waiting at build when the fix run fails twice', async function () {
        const retried: Ticket = await Pipeline.fail(fixing, 'code');
        const failed: Ticket = await Pipeline.fail(retried, 'code');

        expect(Pipeline.stateOf(failed)).toEqual({ status: 'waiting', station: 'build' });
        expect(
          failed.runs.map(({ station, status, attempt }) => `${station}:${status}:${attempt}`),
        ).toEqual([
          'plan:succeeded:1',
          'build:succeeded:1',
          'review:succeeded:1',
          'build:failed:2',
          'build:failed:3',
        ]);
      });
    });

    describe('When a fix round follows a merge that stopped halfway on an R0 ticket', function () {
      let merged: Pipeline.PullRequestRef;
      let failing: Pipeline.PullRequestRef;
      let reviewing: Ticket;

      beforeEach(async function () {
        merged = Pipeline.newPullRequest();
        failing = Pipeline.newPullRequest();

        const waiting: Ticket = await Pipeline.mergeFailed(merged, failing);
        const gate: OpenGate = Pipeline.openGateOf(waiting);

        await API.decideGate(gate.id, { status: 'changes_requested', comment }, headers);

        const fixing: Ticket = await Pipeline.getTicket(waiting.id);

        // NOTE: a fix run reports only the pull requests it was given, the unmerged ones
        const codeResult: Record<string, unknown> = Pipeline.codeResultOf([failing]);

        reviewing = await Pipeline.succeed(fixing, 'code', codeResult);
      });

      it('should keep the merged pull request on the ticket and refuse to cancel it', async function () {
        const { status }: AxiosResponse<unknown> = await API.updateTicket(
          reviewing.id,
          { status: 'cancelled' },
          headers,
        );

        const after: Ticket = await Pipeline.getTicket(reviewing.id);

        expect(status).toBe(HttpStatusCodes.CONFLICT);
        expect(after).toEqual(reviewing);
        expect(after.pull_requests).toHaveLength(2);
        expect(after.pull_requests).toEqual(
          expect.arrayContaining([
            Pipeline.shownPullRequestOf(merged, { merged: expect.any(String) }),
            Pipeline.shownPullRequestOf(failing),
          ]),
        );
      });

      it('should merge the rest when the review approves only what was fixed', async function () {
        githubFake.setPull(failing.repository, failing.number, { failMerge: undefined });

        const reviewResult: Record<string, unknown> = Pipeline.reviewResultOf([failing]);
        const done: Ticket = await Pipeline.succeed(reviewing, 'review', reviewResult);

        expect(Pipeline.stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
      });
    });

    it('should decide a gate without a comment', async function () {
      const waiting: Ticket = await Pipeline.atPlanApproval();
      const gate: OpenGate = Pipeline.openGateOf(waiting);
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
      const waiting: Ticket = await Pipeline.atPlanApproval();
      const gate: OpenGate = Pipeline.openGateOf(waiting);
      // NOTE: checks the list answers the ticket as GET does, and gives back its gate
      const listed: () => Promise<unknown> = async (): Promise<unknown> => {
        const read: Ticket = await Pipeline.getTicket(waiting.id);
        const summary: TicketSummary = Pipeline.summaryOf(read);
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

      expect(await Pipeline.getTicket(waiting.id)).not.toHaveProperty('gate');
      expect(await listed()).toBeUndefined();
    });

    it.each<{ kind: GateKind; runs: string[] }>([
      { kind: 'plan_approval', runs: ['plan:1', 'build:1'] },
      { kind: 'ui_check', runs: ['plan:1', 'build:1', 'review:1'] },
    ])(
      'should take one of two decisions sent at the same time at $kind: one 200, one 409',
      async function ({ kind, runs }) {
        const waiting: Ticket = await Pipeline.atGate(kind);
        const gate: OpenGate = Pipeline.openGateOf(waiting);

        const responses: AxiosResponse<unknown>[] = await Promise.all([
          API.decideGate(gate.id, { status: 'approved' }, headers),
          API.decideGate(gate.id, { status: 'approved' }, headers),
        ]);

        const answers: { status: number; body: unknown }[] = responses
          .map(({ status, data: body }) => ({ status, body }))
          .toSorted((a, b) => a.status - b.status);

        expect(answers).toEqual([
          {
            status: HttpStatusCodes.OK,
            body: Pipeline.decidedGateOf(waiting, gate, 'approved', userId),
          },
          {
            status: HttpStatusCodes.CONFLICT,
            body: { description: `Gate '${gate.id}' was already decided` },
          },
        ]);

        const after: Ticket = await Pipeline.getTicket(waiting.id);

        expect(after.runs.map(({ station, attempt }) => `${station}:${attempt}`)).toEqual(runs);
      },
    );

    it.each<{ name: string; splits: boolean[] }>([
      { name: 'both split', splits: [true, true] },
      { name: 'one splits and one builds as one', splits: [true, false] },
    ])(
      'should take one of two approvals of a plan with tasks sent at the same time when $name',
      async function ({ splits }) {
        const waiting: Ticket = await Pipeline.atEpicApproval();
        const gate: OpenGate = Pipeline.openGateOf(waiting);
        const responses: AxiosResponse<unknown>[] = await Promise.all(
          splits.map((split) => API.decideGate(gate.id, { status: 'approved', split }, headers)),
        );

        const won: number = responses.findIndex(({ status }) => status === HttpStatusCodes.OK);
        const [lost]: AxiosResponse<unknown>[] = responses.filter((_, index) => index !== won);
        const after: Ticket = await Pipeline.getTicket(waiting.id);
        const { parts = [], runs }: Ticket = after;

        expect({ status: responses[won]?.status, body: responses[won]?.data }).toEqual({
          status: HttpStatusCodes.OK,
          body: Pipeline.decidedGateOf(waiting, gate, 'approved', userId),
        });

        expect({ status: lost.status, body: lost.data }).toEqual({
          status: HttpStatusCodes.CONFLICT,
          body: { description: `Gate '${gate.id}' was already decided` },
        });

        expect({
          tasks: parts.length,
          runs: runs.map(({ station, attempt }) => `${station}:${attempt}`),
        }).toEqual(
          splits[won] ? { tasks: 2, runs: ['plan:1'] } : { tasks: 0, runs: ['plan:1', 'build:1'] },
        );
      },
    );

    it('should build a plan with tasks as one ticket with split false', async function () {
      const waiting: Ticket = await Pipeline.atEpicApproval();
      const gate: OpenGate = Pipeline.openGateOf(waiting);
      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'approved', split: false },
        headers,
      );

      const after: Ticket = await Pipeline.getTicket(waiting.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: Pipeline.decidedGateOf(waiting, gate, 'approved', userId),
      });

      expect(Pipeline.stateOf(after)).toEqual({ status: 'in_progress', station: 'build' });
      expect(after.runs.map(({ station }) => station)).toEqual(['plan', 'build']);
      expect(after).not.toHaveProperty('parts');
    });
  });

  describe('4xx', function () {
    // NOTE: a ticket at its plan gate with an unsent comment, which a refused decision must not send
    async function commented(waits: Promise<Ticket>): Promise<Ticket> {
      const { id }: Ticket = await waits;
      const plan: Artifact = await Pipeline.attachPlan(id, 'Split the ticket');

      await Pipeline.commentOn(id, plan, {
        start_line: 1,
        end_line: 1,
        quote: 'Split the ticket',
        body: 'Which way?',
      });

      const waiting: Ticket = await Pipeline.getTicket(id);

      return waiting;
    }

    async function commentsOf({ id }: Ticket): Promise<unknown> {
      const { data: comments }: AxiosResponse<unknown> = await API.listPlanComments(
        id,
        {},
        headers,
      );

      return comments;
    }

    it.each<{
      name: string;
      wait: () => Promise<Ticket>;
      sent: Record<string, unknown>;
      description: (id: string) => string;
    }>([
      {
        name: 'an approval of a plan with tasks without split',
        wait: () => commented(Pipeline.atEpicApproval()),
        sent: { status: 'approved' },
        description: () =>
          "The plan has tasks: say with 'split' whether to split the ticket or build it as one",
      },
      {
        name: 'a split that is no boolean',
        wait: () => commented(Pipeline.atEpicApproval()),
        sent: { status: 'approved', split: 'yes' },
        description: () => '["body/split should be boolean"]',
      },
      ...[true, false].flatMap((split) => [
        {
          name: `split ${split} for a plan without tasks`,
          wait: (): Promise<Ticket> => commented(Pipeline.atPlanApproval()),
          sent: { status: 'approved', split },
          description: (): string => 'The plan has no tasks; leave split out',
        },
        {
          name: `split ${split} with a rejection`,
          wait: (): Promise<Ticket> => commented(Pipeline.atEpicApproval()),
          sent: { status: 'rejected', split },
          description: (): string => 'Split can only be sent with an approval',
        },
        {
          name: `split ${split} at a code_review gate`,
          wait: (): Promise<Ticket> => Pipeline.atCodeReview(),
          sent: { status: 'approved', split },
          description: (id: string): string =>
            `Gate '${id}' is a code_review gate; split can only be sent at a plan_approval gate`,
        },
      ]),
    ])(
      'should reject $name with 400 and change nothing',
      async function ({ wait, sent, description }) {
        const before: Ticket = await wait();
        const comments: unknown = await commentsOf(before);
        const gate: OpenGate = Pipeline.openGateOf(before);
        const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
          gate.id,
          sent,
          headers,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description: description(gate.id) },
        });

        expect(await Pipeline.getTicket(before.id)).toEqual(before);
        expect(await commentsOf(before)).toEqual(comments);
      },
    );

    it('should return 409 for a gate that was already decided, and change nothing', async function () {
      const waiting: Ticket = await Pipeline.atPlanApproval();
      const gate: OpenGate = Pipeline.openGateOf(waiting);

      await API.decideGate(gate.id, { status: 'approved' }, headers);

      const before: Ticket = await Pipeline.getTicket(waiting.id);
      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'rejected' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `Gate '${gate.id}' was already decided` },
      });

      expect(await Pipeline.getTicket(waiting.id)).toEqual(before);

      const read: AxiosResponse<unknown> = await API.getGateById(gate.id, headers);

      expect({ status: read.status, body: read.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: Pipeline.decidedGateOf(waiting, gate, 'approved', userId),
      });
    });

    it.each<{ name: string; sent: { comment?: string }; description: (id: string) => string }>([
      {
        name: 'no comment',
        sent: {},
        description: (id) => `Gate '${id}' needs a comment that says what to change`,
      },
      {
        name: 'an empty comment',
        sent: { comment: '' },
        description: () => '["body/comment should NOT be shorter than 1 characters"]',
      },
      {
        name: 'a comment of only spaces',
        sent: { comment: ' \n ' },
        description: (id) => `Gate '${id}' needs a comment that says what to change`,
      },
    ])(
      'should reject changes_requested at ui_check with $name with 400 and leave the gate open',
      async function ({ sent, description }) {
        const waiting: Ticket = await Pipeline.atUiCheck();
        const gate: OpenGate = Pipeline.openGateOf(waiting);
        const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
          gate.id,
          { status: 'changes_requested', ...sent },
          headers,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description: description(gate.id) },
        });

        expect(await Pipeline.getTicket(waiting.id)).toEqual(waiting);
      },
    );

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
        const waiting: Ticket = await Pipeline.atPlanApproval();
        const gate: OpenGate = Pipeline.openGateOf(waiting);
        const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
          gate.id,
          sent,
          toSend(headers),
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description },
        });

        expect((await Pipeline.getTicket(waiting.id)).gate).toEqual(gate);
      },
    );
  });
});

describe('The gates table', function () {
  // NOTE: straight to the database: the orchestrator never opens a second gate, so no API can
  it.each<{ kind: GateKind }>([
    { kind: 'plan_approval' },
    { kind: 'ui_check' },
    { kind: 'code_review' },
    { kind: 'budget' },
  ])('should refuse a second open $kind gate on a ticket', async function ({ kind }) {
    const waiting: Ticket = await Pipeline.atGate(kind);

    await expect(DB.insertOpenGate(waiting.id, kind)).rejects.toMatchObject({
      cause: expect.objectContaining({ code: '23505', constraint: 'gates_open_idx' }),
    });
  });
});
