import {
  CreatePlanCommentInput,
  StationRequested,
  PlanCommentList,
  RunInstructions,
  PlanComment,
  PlanAnchor,
  OpenGate,
  Ticket,
} from '../../src/servers/tickets/tickets.types';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import { Headers, Tickets } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import * as Pipeline from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import kafka from '../utils/kafka';
import API from '../utils/api';

beforeAll(async function () {
  await githubFake.serve();
  await kafka.start();
});

afterAll(async function () {
  await kafka.stop();
  await tearDown();
});

describe('/v1/tickets/:id/plan-comments', function () {
  const content: string =
    'Intro\n# Goal\nNo flag.\n```\n# not a heading\n```\n## Rollout\nOne step.\n';

  const lineCount: number = 8;

  let headers: Record<string, string>;
  let input: CreatePlanCommentInput;
  let ticket: Ticket;
  let plan: Artifact;

  interface Answer {
    status: number;
    body: unknown;
  }

  function answerOf({ status, data }: AxiosResponse): Answer {
    const answer: Answer = { status, body: data };

    return answer;
  }

  const hasComments = (comments: PlanComment[]): boolean => comments.length > 0;

  function commentOf(change: Partial<PlanComment>): PlanComment {
    const comment: PlanComment = {
      id: expect.any(String),
      ticket_id: ticket.id,
      artifact_id: plan.id,
      version: plan.modified,
      current: true,
      start_line: 3,
      end_line: 3,
      quote: 'No flag.',
      section: 'Goal',
      body: 'Which flag?',
      user_id: headers[Headers.X_USER_ID],
      created: expect.any(String),
      modified: expect.any(String),
      ...change,
    };

    return comment;
  }

  async function list(params: object = {}): Promise<PlanCommentList> {
    const { data }: AxiosResponse<PlanCommentList> = await API.listPlanComments(
      ticket.id,
      params,
      headers,
    );

    return data;
  }

  async function fill(count: number): Promise<void> {
    for (let made: number = 0; made < count; made += 1)
      await Pipeline.commentOn(ticket.id, plan, { start_line: 3, body: 'Which flag?' }, headers);
  }

  async function sendBack({ id }: Ticket): Promise<Ticket> {
    const waiting: Ticket = await Pipeline.getTicket(id);
    const { id: gateId }: OpenGate = Pipeline.openGateOf(waiting);

    await API.decideGate(gateId, { status: 'changes_requested' }, headers);

    const replanning: Ticket = await Pipeline.getTicket(id);

    return replanning;
  }

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: randomUUID(), [Headers.X_USER_ID]: randomUUID() };
    ticket = await Pipeline.atPlanApproval();
    plan = await Pipeline.attachPlan(ticket.id, content);
    input = { artifact_id: plan.id, version: plan.modified, start_line: 3, body: 'Which flag?' };
  });

  describe('2xx', function () {
    it('should save a comment on one line with its text, heading, author and version, and list it', async function () {
      const created: AxiosResponse<PlanComment> = await API.createPlanComment(
        ticket.id,
        input,
        headers,
      );

      expect(answerOf(created)).toEqual({ status: HttpStatusCodes.CREATED, body: commentOf({}) });
      await expect(list()).resolves.toEqual({ metadata: { total: 1 }, data: [created.data] });
    });

    it('should take more comments once a full plan was sent back', async function () {
      await fill(Tickets.MAX_UNSENT_COMMENTS);

      const replanning: Ticket = await sendBack(ticket);

      await Pipeline.succeed(replanning, 'plan');

      const { id, modified }: Artifact = await Pipeline.attachPlan(ticket.id, content);
      const next: CreatePlanCommentInput = { ...input, artifact_id: id, version: modified };
      const more: AxiosResponse = await API.createPlanComment(ticket.id, next, headers);

      expect(answerOf(more)).toEqual({
        status: HttpStatusCodes.CREATED,
        body: commentOf({ artifact_id: id, version: modified }),
      });
    });

    it('should save a comment on a range with the words and the place a person picked', async function () {
      const anchor: PlanAnchor = { from: 1, start: 0, until: 2, end: 4 };
      const picked: Partial<PlanComment> = {
        start_line: 7,
        end_line: lineCount,
        quote: 'Rollout One',
        anchor,
      };

      const created: AxiosResponse<PlanComment> = await API.createPlanComment(
        ticket.id,
        { ...input, ...picked },
        headers,
      );

      expect(answerOf(created)).toEqual({
        status: HttpStatusCodes.CREATED,
        body: commentOf({ ...picked, section: 'Rollout' }),
      });
    });

    it.each([
      { name: 'above every heading', start_line: 1, quote: 'Intro', section: undefined },
      { name: 'in a code block', start_line: 5, quote: '# not a heading', section: 'Goal' },
    ])('should name the heading of a line $name', async function ({ start_line, quote, section }) {
      const created: AxiosResponse<PlanComment> = await API.createPlanComment(
        ticket.id,
        { ...input, start_line },
        headers,
      );

      expect(answerOf(created)).toEqual({
        status: HttpStatusCodes.CREATED,
        body: commentOf({ start_line, end_line: start_line, quote, section }),
      });
    });

    it('should change only the text and the time of a comment, then delete it', async function () {
      const { data: created }: AxiosResponse<PlanComment> = await API.createPlanComment(
        ticket.id,
        input,
        headers,
      );

      const edited: AxiosResponse<PlanComment> = await API.updatePlanComment(
        ticket.id,
        created.id,
        { body: 'All of them?' },
        headers,
      );

      const listed: PlanCommentList = await list();
      const deleted: AxiosResponse = await API.deletePlanComment(ticket.id, created.id, headers);

      expect(answerOf(edited)).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...created, body: 'All of them?', modified: expect.any(String) },
      });

      expect(listed.data).toEqual([edited.data]);
      expect(answerOf(deleted)).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
      await expect(list()).resolves.toEqual({ metadata: { total: 0 }, data: [] });
    });

    it('should decide nothing, start nothing and publish nothing', async function () {
      const before: Ticket = await Pipeline.getTicket(ticket.id);
      const events: StationRequested[] = await kafka.waitFor(ticket.id, 1);
      const { data }: AxiosResponse<PlanComment> = await API.createPlanComment(
        ticket.id,
        { ...input, body: 'Approved, start the build' },
        headers,
      );

      await API.updatePlanComment(ticket.id, data.id, { body: 'Rejected' }, headers);
      await API.deletePlanComment(ticket.id, data.id, headers);

      await expect(Pipeline.getTicket(ticket.id)).resolves.toEqual(before);
      await expect(kafka.settled(ticket.id)).resolves.toEqual(events);
    });

    it('should list only the sent or the unsent ones when asked, and none of an earlier version as current', async function () {
      const early: PlanComment = await Pipeline.commentOn(ticket.id, plan, {
        start_line: 3,
        body: 'Early',
      });

      const replanning: Ticket = await sendBack(ticket);

      await Pipeline.succeed(replanning, 'plan');

      const newer: Artifact = await Pipeline.attachPlan(ticket.id, '# New');
      const late: PlanComment = await Pipeline.commentOn(ticket.id, newer, {
        start_line: 1,
        body: 'Late',
      });

      const sent: PlanCommentList = await list({ sent: 'true' });
      const unsent: PlanCommentList = await list({ sent: 'false' });
      const all: PlanCommentList = await list();

      expect(sent.data).toEqual([
        {
          ...early,
          current: false,
          modified: expect.any(String),
          sent: expect.any(String),
          gate_id: ticket.gate?.id,
        },
      ]);

      expect(unsent.data).toEqual([late]);
      expect(all.data).toEqual([...sent.data, ...unsent.data]);
    });

    it('should no longer be current after the plan is edited in place', async function () {
      const early: PlanComment = await Pipeline.commentOn(ticket.id, plan, {
        start_line: 3,
        body: 'Early',
      });

      await API.updateArtifact(plan.id, { content: 'Other text' }, headers);

      await expect(list()).resolves.toEqual({
        metadata: { total: 1 },
        data: [{ ...early, current: false }],
      });
    });

    it('should send a comment saved while the plan is sent back, or refuse it', async function () {
      const [{ status }]: [AxiosResponse, Ticket] = await Promise.all([
        API.createPlanComment(ticket.id, input, headers),
        sendBack(ticket),
      ]);

      const { id, runs }: Ticket = await Pipeline.getTicket(ticket.id);
      const { data: instructions }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
        id,
        runs[1].id,
      );

      const { data }: PlanCommentList = await list();
      const isSaved: boolean = hasComments(data);

      expect(status).toBe(isSaved ? HttpStatusCodes.CREATED : HttpStatusCodes.CONFLICT);
      expect(data.every(({ sent }) => sent)).toBe(true);
      expect(instructions.task.includes('Which flag?')).toBe(isSaved);
    });

    it('should still let its author change and delete an unsent comment after the plan is approved', async function () {
      const { id }: PlanComment = await Pipeline.commentOn(
        ticket.id,
        plan,
        { start_line: 3, body: 'Which flag?' },
        headers,
      );

      const waiting: Ticket = await Pipeline.getTicket(ticket.id);
      const { id: gateId }: OpenGate = Pipeline.openGateOf(waiting);
      const { status }: AxiosResponse = await API.decideGate(
        gateId,
        { status: 'approved' },
        headers,
      );

      const edited: AxiosResponse<PlanComment> = await API.updatePlanComment(
        ticket.id,
        id,
        { body: 'Later' },
        headers,
      );

      const deleted: AxiosResponse = await API.deletePlanComment(ticket.id, id, headers);

      expect(status).toBe(HttpStatusCodes.OK);
      expect(answerOf(edited)).toEqual({
        status: HttpStatusCodes.OK,
        body: commentOf({ id, body: 'Later' }),
      });

      expect(answerOf(deleted)).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
    });

    it('should keep one of two edits sent at once', async function () {
      const { id }: PlanComment = await Pipeline.commentOn(
        ticket.id,
        plan,
        { start_line: 3, body: 'Which flag?' },
        headers,
      );

      const bodies: string[] = ['One', 'Two'];

      const edits: AxiosResponse<PlanComment>[] = await Promise.all(
        bodies.map((body) => API.updatePlanComment(ticket.id, id, { body }, headers)),
      );

      const { data }: PlanCommentList = await list();

      expect(edits.map(({ status }) => status)).toEqual([HttpStatusCodes.OK, HttpStatusCodes.OK]);
      expect(data).toHaveLength(1);
      expect(bodies).toContain(data[0].body);
    });
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'line 0',
        change: { start_line: 0 },
        errors: ['body/start_line should be >= 1'],
      },
      {
        name: 'an empty body',
        change: { body: '' },
        errors: [
          'body/body should NOT be shorter than 1 characters',
          'body/body should match pattern "[^\\s\\u0000]"',
        ],
      },
      {
        name: 'a blank body',
        change: { body: ' \n ' },
        errors: ['body/body should match pattern "[^\\s\\u0000]"'],
      },
      {
        name: 'a body over 10,000 characters',
        change: { body: 'x'.repeat(10_001) },
        errors: ['body/body should NOT be longer than 10000 characters'],
      },
      {
        name: 'an empty quote',
        change: { quote: '' },
        errors: ['body/quote should NOT be shorter than 1 characters'],
      },
      {
        name: 'a section',
        change: { section: 'Goal' },
        errors: ["body should NOT have additional properties 'section'"],
      },
      {
        name: 'an author',
        change: { user_id: 'maya@example.com' },
        errors: ["body should NOT have additional properties 'user_id'"],
      },
    ])('should refuse a comment with $name, and save nothing', async function ({ change, errors }) {
      const response: AxiosResponse = await API.createPlanComment(
        ticket.id,
        { ...input, ...change },
        headers,
      );

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: JSON.stringify(errors) },
      });

      await expect(list()).resolves.toEqual({ metadata: { total: 0 }, data: [] });
    });

    it.each([
      { name: 'past the end', lines: [3, lineCount + 1] },
      { name: 'the wrong way round', lines: [3, 2] },
    ])('should refuse lines $name, and name how many there are', async function ({ lines }) {
      const [start_line, end_line]: number[] = lines;
      const response: AxiosResponse = await API.createPlanComment(
        ticket.id,
        { ...input, start_line, end_line },
        headers,
      );

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `Lines ${start_line}-${end_line} are outside the plan, which has ${lineCount} lines`,
        },
      });

      await expect(list()).resolves.toEqual({ metadata: { total: 0 }, data: [] });
    });

    it('should refuse a comment on an artifact that is not a plan of the ticket', async function () {
      const other: string = randomUUID();
      const response: AxiosResponse = await API.createPlanComment(
        ticket.id,
        { ...input, artifact_id: other },
        headers,
      );

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `Artifact '${other}' is not a plan of ${ticket.key}` },
      });
    });

    it('should name the latest version for a comment on the plan before an edit, or on the one a newer plan replaced', async function () {
      const { data: edited }: AxiosResponse<Artifact> = await API.updateArtifact(
        plan.id,
        { content: 'Other text' },
        headers,
      );

      const stale: AxiosResponse = await API.createPlanComment(ticket.id, input, headers);
      const newer: Artifact = await Pipeline.attachPlan(ticket.id, '# New');
      const replaced: AxiosResponse = await API.createPlanComment(
        ticket.id,
        { ...input, version: edited.modified },
        headers,
      );

      const message: string = `This is not the latest version of ${ticket.key}'s plan; comment on artifact`;

      expect(answerOf(stale)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `${message} ${plan.id}, version ${edited.modified}` },
      });

      expect(answerOf(replaced)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `${message} ${newer.id}, version ${newer.modified}` },
      });

      await expect(list()).resolves.toEqual({ metadata: { total: 0 }, data: [] });
    });

    it('should save one of two comments sent at once when there is room for one', async function () {
      await fill(Tickets.MAX_UNSENT_COMMENTS - 1);

      const answers: AxiosResponse[] = await Promise.all([
        API.createPlanComment(ticket.id, input, headers),
        API.createPlanComment(ticket.id, input, headers),
      ]);

      const [saved, refused]: AxiosResponse[] = answers.toSorted(
        (first, second) => first.status - second.status,
      );

      const { metadata }: PlanCommentList = await list({ sent: 'false' });

      expect(answerOf(saved)).toEqual({ status: HttpStatusCodes.CREATED, body: commentOf({}) });
      expect(answerOf(refused)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `${ticket.key} has 100 unsent comments, and takes at most 100; send the plan back or delete some first`,
        },
      });

      expect(metadata.total).toBe(Tickets.MAX_UNSENT_COMMENTS);
    });

    it('should refuse a comment while a new plan is being written', async function () {
      await sendBack(ticket);

      const response: AxiosResponse = await API.createPlanComment(ticket.id, input, headers);

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `${ticket.key} is not waiting for plan approval, so its plan takes no comments`,
        },
      });
    });

    it('should answer 404 for a ticket that does not exist', async function () {
      const id: string = randomUUID();
      const listed: AxiosResponse = await API.listPlanComments(id, {}, headers);
      const created: AxiosResponse = await API.createPlanComment(id, input, headers);
      const missing: Answer = {
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${id}' does not exist` },
      };

      expect(answerOf(listed)).toEqual(missing);
      expect(answerOf(created)).toEqual(missing);
    });

    it.each([
      {
        name: 'of someone else, also to an admin',
        isAuthor: false,
        isSent: false,
        status: HttpStatusCodes.FORBIDDEN,
        toDescription: (): string => 'Only its author can change a comment',
      },
      {
        name: 'that was sent',
        isAuthor: true,
        isSent: true,
        status: HttpStatusCodes.CONFLICT,
        toDescription: (id: string): string => `Comment '${id}' was sent; it can no longer change`,
      },
    ])(
      'should refuse to change or delete a comment $name',
      async function ({ isAuthor, isSent, status, toDescription }) {
        const author: Record<string, string> = isAuthor ? headers : Pipeline.headers();
        const { id }: PlanComment = await Pipeline.commentOn(
          ticket.id,
          plan,
          { start_line: 3, body: 'Which flag?' },
          author,
        );

        if (isSent) await sendBack(ticket);

        const before: PlanCommentList = await list();
        const refusal: Answer = { status, body: { description: toDescription(id) } };
        const edited: AxiosResponse = await API.updatePlanComment(
          ticket.id,
          id,
          { body: 'x' },
          headers,
        );

        const deleted: AxiosResponse = await API.deletePlanComment(ticket.id, id, headers);

        expect(answerOf(edited)).toEqual(refusal);
        expect(answerOf(deleted)).toEqual(refusal);
        await expect(list()).resolves.toEqual(before);
      },
    );

    it('should not find a comment through another ticket', async function () {
      const other: Ticket = await Pipeline.createBacklogTicket('R1');
      const { id }: PlanComment = await Pipeline.commentOn(
        ticket.id,
        plan,
        { start_line: 3, body: 'Which flag?' },
        headers,
      );

      const missing: Answer = {
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Comment '${id}' does not exist` },
      };

      const edited: AxiosResponse = await API.updatePlanComment(
        other.id,
        id,
        { body: 'x' },
        headers,
      );

      const deleted: AxiosResponse = await API.deletePlanComment(other.id, id, headers);

      expect(answerOf(edited)).toEqual(missing);
      expect(answerOf(deleted)).toEqual(missing);
    });
  });
});
