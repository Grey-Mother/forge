import { ticketSchema, gateSchema, TICKET_KEY, Ticket, Gate } from '../tickets/tickets.types';
import { NumberedPlan, ReadArtifact, ShownPage, ShownRun, Caller } from './mcp.types';
import { ARTIFACT_TYPES, ImageContent } from '../artifacts/artifacts.types';
import { planCommentSchema, PlanComment } from '../tickets/tickets.types';
import { GateDecisionInput, TicketView, BoardView } from './mcp.types';
import { toImageContent, toLines, isImage } from '../../helpers/utils';
import { ForgeUnanswered, ForgeRefusal } from '../../helpers/errors';
import { withoutImages, drawLines, plain } from './mcp.drawing';
import { Headers, Common, Mcp } from '../../helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { ZodSafeParseResult, z } from 'zod';
import { PlanOfTicket } from './mcp.types';
import { env } from '../../helpers/env';
import * as Shown from './mcp.types';

const identified = z.object({ id: z.string() });
const commentList = z.object({ metadata: z.unknown(), data: z.array(planCommentSchema) });
const readableArtifact = z.looseObject({ content: z.string(), type: z.enum(ARTIFACT_TYPES) });
const listed = z.object({ data: z.array(identified) });
const refusal = z.object({
  description: z.string(),
  unfinished: z.array(z.unknown()).optional(),
});

type BoardAnswers = [ShownPage, ShownPage, ShownPage, ShownPage, ShownPage, unknown];

// NOTE: a start refused over unfinished tickets also says what to ask the user
function toRefusal(answer: unknown, statusText: string): ForgeRefusal {
  const { data }: ZodSafeParseResult<z.infer<typeof refusal>> = refusal.safeParse(answer);
  const description: string = data?.description ?? statusText;
  const message: string = data?.unfinished ? `${description}. ${Mcp.UNFINISHED}` : description;
  const refused: ForgeRefusal = new ForgeRefusal(message);

  return refused;
}

function isNoContent(status: number): boolean {
  const noContent: boolean = status === HttpStatusCodes.NO_CONTENT;

  return noContent;
}

// NOTE: forge's own API over loopback, with the caller's token, so every rule, role and log line of it applies
export class ForgeClient {
  constructor(readonly caller: Caller) {}

  async request(
    method: string,
    path: string,
    body?: object,
    timeout: number = env.HTTP_TIMEOUT,
  ): Promise<unknown> {
    try {
      const { url, headers }: Caller = this.caller;
      const response: Response = await fetch(`${url}${path}`, {
        method,
        headers: { ...headers, [Headers.CONTENT_TYPE]: Common.JSON_TYPE },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeout),
      });

      // NOTE: a 204 has no body to read
      if (isNoContent(response.status)) return undefined;

      const answer: unknown = await response.json();

      if (response.ok) return answer;

      throw toRefusal(answer, response.statusText);
    } catch (err: unknown) {
      if (err instanceof ForgeRefusal || method === 'GET') throw err;

      throw new ForgeUnanswered(Mcp.UNANSWERED, { cause: err });
    }
  }

  // NOTE: people say GM-123, the API's paths take the ID
  async toTicketId(ticket: string): Promise<string> {
    const name: string = ticket.trim();
    const key: string = name.toUpperCase();

    if (z.uuid().safeParse(name).success) return name;

    if (!TICKET_KEY.test(key)) throw new ForgeRefusal(`'${name}' is not a ticket's key or ID`);

    const answer: unknown = await this.request('GET', `/v1/tickets?key=${key}`);
    const [found]: { id: string }[] = listed.parse(answer).data;

    if (!found) throw new ForgeRefusal(`Ticket '${key}' does not exist`);

    return found.id;
  }

  async getTicket(ticket: string): Promise<Ticket> {
    const id: string = await this.toTicketId(ticket);
    const answer: unknown = await this.request('GET', `/v1/tickets/${id}`);
    const found: Ticket = ticketSchema.parse(answer);

    return found;
  }

  async getPlan(name: string): Promise<string> {
    const { key, plan }: PlanOfTicket = await this.findPlan(name);
    const text: string = `**Plan of ${key} · ${plain(plan.name)}**\n\n${withoutImages(plan.content)}`;

    return text;
  }

  // NOTE: its comments are matched to the version that was read, as the plan may change between the two requests
  async getNumberedPlan(name: string): Promise<NumberedPlan> {
    const { id, key, plan }: PlanOfTicket = await this.findPlan(name);
    const answer: unknown = await this.request('GET', `/v1/tickets/${id}/plan-comments`);
    const comments: PlanComment[] = commentList
      .parse(answer)
      .data.filter(
        ({ artifact_id, version }) => artifact_id === plan.id && version === plan.modified,
      );

    const lines: string[] = toLines(plan.content);
    const drawn: string = drawLines(lines, comments);
    const numbered: NumberedPlan = {
      header: [
        `Plan of ${key}`,
        plain(plan.name),
        `artifact_id ${plan.id}`,
        `version ${plan.modified}`,
        `${lines.length} lines`,
      ].join(Mcp.SEPARATOR),
      text: withoutImages(drawn),
    };

    return numbered;
  }

  // NOTE: as in getPlan, a picture would load when a client shows the comment
  async getPlanComments(name: string, unsentOnly?: boolean): Promise<string> {
    const id: string = await this.toTicketId(name);
    const query: string = unsentOnly ? Mcp.UNSENT_QUERY : Common.EMPTY_STRING;
    const answer: unknown = await this.request('GET', `/v1/tickets/${id}/plan-comments${query}`);
    const { metadata, data }: z.infer<typeof commentList> = commentList.parse(answer);
    const shown: PlanComment[] = data.map(({ quote, section, body, ...comment }) => ({
      ...comment,
      quote: withoutImages(quote),
      ...(section && { section: withoutImages(section) }),
      body: withoutImages(body),
    }));

    const list: z.infer<typeof commentList> = { metadata, data: shown };
    const text: string = JSON.stringify(list);

    return text;
  }

  // NOTE: the last one attached, as the build follows that one, whichever was created last
  private async findPlan(name: string): Promise<PlanOfTicket> {
    const { id, key, artifacts }: Ticket = await this.getTicket(name);
    const latest: Ticket['artifacts'][number] | undefined = artifacts.findLast(
      ({ type }) => type === 'plan',
    );

    if (!latest) throw new ForgeRefusal(`Ticket '${key}' has no plan yet`);

    const answer: unknown = await this.request('GET', `/v1/artifacts/${latest.id}`);
    const plan: PlanOfTicket['plan'] = Shown.readablePlanSchema.parse(answer);
    const found: PlanOfTicket = { id, key, plan };

    return found;
  }

  async getArtifact(id: string): Promise<ReadArtifact> {
    const answer: unknown = await this.request('GET', `/v1/artifacts/${id}`);
    const read: z.infer<typeof readableArtifact> = readableArtifact.parse(answer);
    const { content, ...rest }: z.infer<typeof readableArtifact> = read;
    const image: ImageContent | undefined = isImage(rest.type)
      ? toImageContent(content)
      : undefined;

    const artifact: ReadArtifact = image
      ? { artifact: rest, image }
      : { artifact: { ...read, content: withoutImages(content) } };

    return artifact;
  }

  async viewTicket(name: string): Promise<TicketView> {
    const ticket: Ticket = await this.getTicket(name);
    // NOTE: runs are in the order they ran, so the last of each station is the latest
    const latest: string[] = [...new Map(ticket.runs.map((run) => [run.station, run.id])).values()];
    const [pipeline, ...runs]: unknown[] = await Promise.all([
      this.request('GET', '/v1/pipeline'),
      ...latest.map((id) => this.request('GET', `/v1/tickets/${ticket.id}/runs/${id}`)),
    ]);

    const shown: ShownRun[] = runs.map((run) => Shown.shownRunSchema.parse(run));
    const view: TicketView = {
      ticket,
      runs: shown,
      pipeline: Shown.shownPipelineSchema.parse(pipeline),
      maxReviewRounds: env.REVIEW_MAX_ROUNDS,
      ...(env.PUBLIC_URL && { url: `${env.PUBLIC_URL}/tickets/${ticket.id}` }),
      now: Date.now(),
    };

    return view;
  }

  async viewBoard(): Promise<BoardView> {
    const all: number = Common.MAX_PAGE_SIZE;
    const [waiting, working, backlog, done, failed, budget]: BoardAnswers = await Promise.all([
      this.getPage(`status=waiting&sort=modified&limit=${all}`),
      this.getPage(`status=in_progress&sort=-modified&limit=${all}`),
      this.getPage(`status=ready&sort=rank&limit=${Mcp.BOARD_ROWS}`),
      this.getPage(`status=done&sort=-modified&limit=${Mcp.BOARD_ROWS}`),
      this.getPage(`status=failed&sort=-modified&limit=${Mcp.BOARD_ROWS}`),
      this.request('GET', '/v1/budget'),
    ]);

    const view: BoardView = {
      waiting,
      working,
      backlog,
      done,
      failed,
      budget: Shown.shownBudgetSchema.parse(budget),
      now: Date.now(),
    };

    return view;
  }

  // NOTE: checked against the gate itself, so a decision meant for a plan can never merge code
  async decideGate(input: GateDecisionInput): Promise<void> {
    const { gate_id, gate: kind, decision, comment, pull_requests }: GateDecisionInput = input;
    const ticketId: string = await this.toTicketId(input.ticket);
    const answer: unknown = await this.request('GET', `/v1/gates/${gate_id}`);
    const gate: Gate = gateSchema.parse(answer);

    if (gate.kind !== kind || gate.ticket_id !== ticketId)
      throw new ForgeRefusal(`Gate '${gate_id}' is not the ${kind} gate of ${input.ticket}`);

    // NOTE: an empty list too, so forge refuses it: left out it would mean all
    const body: object = {
      status: decision,
      ...(comment && { comment }),
      ...(pull_requests && { pull_requests }),
    };

    try {
      await this.request('PATCH', `/v1/gates/${gate_id}`, body, Mcp.DECISION_TIMEOUT_MS);
    } catch (err: unknown) {
      if (!(err instanceof ForgeUnanswered)) throw err;

      throw new ForgeUnanswered(
        `Forge did not answer in time. The decision may be saved, and its pull requests merged: do not decide again, show_ticket says where ${input.ticket} is now`,
        { cause: err.cause },
      );
    }
  }

  // NOTE: an attach that fails leaves the artifact, so its ID is in the message
  async addArtifact(ticket: string, input: object): Promise<unknown> {
    const ticketId: string = await this.toTicketId(ticket);

    // NOTE: first, so an unknown ticket leaves no artifact behind
    await this.request('GET', `/v1/tickets/${ticketId}`);

    const created: unknown = await this.request('POST', '/v1/artifacts', input);
    const { id }: { id: string } = identified.parse(created);

    try {
      const attached: unknown = await this.request('POST', `/v1/tickets/${ticketId}/artifacts`, {
        id,
      });

      return attached;
    } catch (err: unknown) {
      if (!(err instanceof ForgeRefusal)) throw err;

      if (err instanceof ForgeUnanswered)
        throw new ForgeUnanswered(
          `Artifact '${id}' was saved, but Forge did not answer whether it is attached; get_ticket says. Do not save it again: it can be attached in the UI`,
          { cause: err.cause },
        );

      throw new ForgeRefusal(
        `Artifact '${id}' was saved but not attached: ${err.message}. Do not save it again: it can be attached in the UI`,
      );
    }
  }

  private async getPage(query: string): Promise<ShownPage> {
    const answer: unknown = await this.request('GET', `/v1/tickets?${query}`);
    const page: ShownPage = Shown.shownPageSchema.parse(answer);

    return page;
  }
}
