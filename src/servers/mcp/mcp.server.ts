import {
  ClientCapabilities,
  isCallToolResult,
  ToolAnnotations,
  CallToolResult,
  McpServer,
} from '@modelcontextprotocol/server';
import { TicketCard, TicketView, BoardCard, BoardView, Caller } from './mcp.types';
import { toTicketCard, toBoardCard, drawTicket, drawBoard } from './mcp.drawing';
import { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { ticketSummarySchema, Ticket } from '../tickets/tickets.types';
import { ForgeUnanswered, ForgeRefusal } from '../../helpers/errors';
import { isString } from '../../helpers/utils';
import { CARD_PAGE, SKILL } from './mcp.skill';
import { Mcp } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import { ForgeClient } from './mcp.client';
import * as Inputs from './mcp.types';
import { z } from 'zod';

const READS: ToolAnnotations = { readOnlyHint: true };
const CARD = { ui: { resourceUri: Mcp.CARD.URI } };
const WRITES: ToolAnnotations = { readOnlyHint: false, destructiveHint: false };

// NOTE: what tells tickets apart in a list; get_ticket has the rest
const ticketList = z.object({
  metadata: z.unknown(),
  data: z.array(
    ticketSummarySchema
      .pick({
        id: true,
        key: true,
        title: true,
        status: true,
        station: true,
        type: true,
        risk: true,
        priority: true,
        gate: true,
        waits_for: true,
        waited_for_by: true,
        parts_progress: true,
        user_id: true,
        modified: true,
      })
      .strip(),
  ),
});

// NOTE: one per request, as each request has its own caller; there is no session to keep
export function createMcpServer(caller: Caller, skills: SkillCatalog): McpServer {
  const server: McpServer = new McpServer(
    { name: Mcp.NAME, version: Mcp.VERSION },
    { instructions: Mcp.INSTRUCTIONS, extensions: [skills] },
  );

  const forge: ForgeClient = new ForgeClient(caller);

  registerCard(server);
  registerDrawings(server, forge);
  registerReads(server, forge);
  registerOrganizations(server, forge);
  registerRuns(server, forge);
  registerPlan(server, forge);
  registerListPlanComments(server, forge);
  registerAddPlanComment(server, forge);
  registerEditPlanComment(server, forge);
  registerDeletePlanComment(server, forge);
  registerArtifacts(server, forge);
  registerWrites(server, forge);
  registerStart(server, forge);
  registerAddArtifact(server, forge);
  registerGates(server, forge);
  registerPrompts(server);

  return server;
}

function registerReads(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'list_tickets',
    {
      description:
        'List tickets, the newest first unless sorted otherwise. Use status waiting for those that wait for a person to decide a gate.',
      inputSchema: Inputs.listTicketsInput,
      annotations: READS,
    },
    (filters) =>
      answer(forge, async () => {
        const page: unknown = await forge.request('GET', `/v1/tickets?${toQuery(filters)}`);
        const list: unknown = ticketList.parse(page);

        return list;
      }),
  );

  server.registerTool(
    'get_ticket',
    {
      description:
        'Get one ticket with its runs, gates, pull requests, cost and the artifacts attached to it.',
      inputSchema: Inputs.ticketInput,
      annotations: READS,
    },
    ({ ticket }) =>
      answer(forge, async () => {
        const id: string = await forge.toTicketId(ticket);
        const found: unknown = await forge.request('GET', `/v1/tickets/${id}`);

        return found;
      }),
  );
}

function registerOrganizations(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'list_organizations',
    {
      description:
        'List the GitHub organizations forge works with, and which is the default. A ticket belongs to one of them, set when it is created and never changed: look here before create_ticket.',
      inputSchema: Inputs.noInput,
      annotations: READS,
    },
    () => answer(forge, () => forge.request('GET', '/v1/organizations')),
  );
}

function registerRuns(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'get_run',
    {
      description:
        "Get one agent run of a ticket: its status, result, summary, cost, and why it failed when it did. The run's plan itself is an artifact.",
      inputSchema: Inputs.runInput,
      annotations: READS,
    },
    ({ ticket, run_id }) =>
      answer(forge, async () => {
        const id: string = await forge.toTicketId(ticket);
        const run: unknown = await forge.request('GET', `/v1/tickets/${id}/runs/${run_id}`);

        return run;
      }),
  );
}

function registerCard(server: McpServer): void {
  const { URI: uri, MIME_TYPE: mimeType } = Mcp.CARD;

  server.registerResource(
    'card',
    uri,
    { title: 'Forge card', description: 'Draws the board or a ticket', mimeType },
    () => ({ contents: [{ uri, mimeType, text: CARD_PAGE }] }),
  );
}

// NOTE: finished, so what the user sees does not depend on how a model would draw it
function registerDrawings(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'show_board',
    {
      description:
        'Draw the board: what waits for a decision, what is stuck, what agents work on, the backlog, what is done, and the money spent this month. It answers in Markdown: copy it into your reply unchanged, not in a code block.',
      inputSchema: z.object({}),
      annotations: READS,
      _meta: CARD,
    },
    () =>
      answer(forge, async () => {
        const view: BoardView = await forge.viewBoard();
        const card: BoardCard = toBoardCard(view);

        const result: CallToolResult = shown(server, card, drawBoard(card));

        return result;
      }),
  );

  server.registerTool(
    'show_ticket',
    {
      description:
        "Draw where a ticket is in its pipeline: its stations and gates, each one's runs, time and cost, its plan and pull requests, and what is next. It answers in Markdown: copy it into your reply unchanged, not in a code block.",
      inputSchema: Inputs.ticketInput,
      annotations: READS,
      _meta: CARD,
    },
    ({ ticket }) => answer(forge, () => showTicket(server, forge, ticket)),
  );
}

// NOTE: the decision is made by now, and maybe merged, so failing to draw it must not read as a failed decision
async function showDecided(
  server: McpServer,
  forge: ForgeClient,
  { ticket, decision }: Inputs.GateDecisionInput,
): Promise<CallToolResult> {
  try {
    const result: CallToolResult = await showTicket(server, forge, ticket);

    return result;
  } catch (err: unknown) {
    logger.warn(
      { err, context: forge.caller.context },
      'Could not draw a ticket after its decision',
    );

    const text: string = `Decided: ${decision}. Do not decide it again; show_ticket says where ${ticket} is now.`;

    return { content: [{ type: 'text', text }] };
  }
}

async function showTicket(
  server: McpServer,
  forge: ForgeClient,
  name: string,
): Promise<CallToolResult> {
  const view: TicketView = await forge.viewTicket(name);
  const card: TicketCard = toTicketCard(view);
  const { gate }: Ticket = view.ticket;
  // NOTE: for the model alone: what decide_gate needs, which says nothing to a person
  const notes: string[] = gate ? [`For decide_gate: gate ${gate.kind}, gate_id ${gate.id}`] : [];

  const result: CallToolResult = shown(server, card, drawTicket(card), notes);

  return result;
}

function shown(
  server: McpServer,
  card: TicketCard | BoardCard,
  drawing: string,
  notes: string[] = [],
): CallToolResult {
  // NOTE: the per-request context has it too; this accessor is filled from it on every request
  const { extensions = {} }: ClientCapabilities = server.server.getClientCapabilities() ?? {};
  const parts: string[] = [
    drawing,
    ...notes,
    ...(Mcp.CARD.EXTENSION in extensions ? [Mcp.CARD.SHOWN] : []),
  ];

  const result: CallToolResult = {
    content: parts.map((text) => ({ type: 'text', text })),
    _meta: { [Mcp.CARD.DATA]: card },
  };

  return result;
}

function registerPlan(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'get_plan',
    {
      description:
        'Get the latest plan of a ticket, whole, in Markdown. It is what plan_approval decides on. When the user asks to see it, copy it into your reply unchanged, not in a code block. With lines: true it answers the plan with its line numbers, its artifact_id and version, and the comments on it, which is what add_plan_comment needs.',
      inputSchema: Inputs.planInput,
      annotations: READS,
    },
    ({ ticket, lines }) =>
      answer(forge, async () => {
        if (lines) {
          const { header, text }: Inputs.NumberedPlan = await forge.getNumberedPlan(ticket);
          const numbered: CallToolResult = toParts(header, text, Mcp.PLAN_COMMENTS_NOTE);

          return numbered;
        }

        const plan: string = await forge.getPlan(ticket);
        const result: CallToolResult = toParts(plan, Mcp.PLAN_NOTE);

        return result;
      }),
  );
}

function registerListPlanComments(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'list_plan_comments',
    {
      description:
        "List the comments people and agents wrote on lines of a ticket's plan, the oldest first: their lines, quote, author, and when they were sent to the agents. One with current false is on an earlier version, so its lines are not those of the latest plan. Look for unsent ones before approving plan_approval.",
      inputSchema: Inputs.listPlanCommentsInput,
      annotations: READS,
    },
    ({ ticket, unsent_only }) =>
      answer(forge, async () => {
        const text: string = await forge.getPlanComments(ticket, unsent_only);
        const result: CallToolResult = toParts(text, Mcp.COMMENTS_NOTE);

        return result;
      }),
  );
}

function registerAddPlanComment(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'add_plan_comment',
    {
      description:
        "Comment on lines of a ticket's latest plan while it waits at plan_approval, as the user. Take artifact_id, version and the line numbers from get_plan with lines: true. It decides nothing: forge sends it to the agents when a person sends the plan back.",
      inputSchema: Inputs.addPlanCommentInput,
      annotations: WRITES,
    },
    ({ ticket, ...comment }) =>
      answer(forge, async () => {
        const id: string = await forge.toTicketId(ticket);
        const added: unknown = await forge.request(
          'POST',
          `/v1/tickets/${id}/plan-comments`,
          comment,
        );

        return added;
      }),
  );
}

// NOTE: only on the caller's own comments, and only until they are sent, which the API checks
function registerEditPlanComment(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'edit_plan_comment',
    {
      description:
        "Change the text of a comment the user wrote on a plan. Someone else's, or one that was sent, is refused.",
      inputSchema: Inputs.editPlanCommentInput,
      annotations: { ...WRITES, idempotentHint: true },
    },
    ({ ticket, comment_id, body }) =>
      answer(forge, async () => {
        const id: string = await forge.toTicketId(ticket);
        const edited: unknown = await forge.request(
          'PATCH',
          `/v1/tickets/${id}/plan-comments/${comment_id}`,
          { body },
        );

        return edited;
      }),
  );
}

function registerDeletePlanComment(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'delete_plan_comment',
    {
      description:
        "Delete a comment the user wrote on a plan. Someone else's, or one that was sent, is refused.",
      inputSchema: Inputs.deletePlanCommentInput,
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    ({ ticket, comment_id }) =>
      answer(forge, async () => {
        const id: string = await forge.toTicketId(ticket);

        await forge.request('DELETE', `/v1/tickets/${id}/plan-comments/${comment_id}`);

        const text: string = `Comment ${comment_id} is deleted`;

        return text;
      }),
  );
}

// NOTE: the note, always the last, is a part of its own, so nothing in the text can pass for it
function toParts(...parts: string[]): CallToolResult {
  const result: CallToolResult = { content: parts.map((text) => ({ type: 'text', text })) };

  return result;
}

function registerArtifacts(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'list_artifacts',
    {
      description:
        "List artifacts of every ticket, without their content: plans, designs, data, links and images, each with the tickets that have it. A ticket's own are in get_ticket.",
      inputSchema: Inputs.listArtifactsInput,
      annotations: READS,
    },
    (filters) => answer(forge, () => forge.request('GET', `/v1/artifacts?${toQuery(filters)}`)),
  );

  server.registerTool(
    'get_artifact',
    {
      description:
        'Get an artifact with its whole content, such as the plan of a ticket, and the tickets that have it. An image, such as a screenshot of a page before or after the change, is answered as a picture.',
      inputSchema: Inputs.artifactInput,
      annotations: READS,
    },
    ({ artifact_id }) =>
      answer(forge, async () => {
        const { artifact, image }: Inputs.ReadArtifact = await forge.getArtifact(artifact_id);
        const { content }: CallToolResult = toParts(JSON.stringify(artifact), Mcp.ARTIFACT_NOTE);
        const result: CallToolResult = {
          content: [...(image ? [{ type: 'image' as const, ...image }] : []), ...content],
        };

        return result;
      }),
  );
}

function registerAddArtifact(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'add_artifact',
    {
      description:
        "Save a text, such as a design or notes, or a link, and attach it to a ticket, where the ticket's agents read it.",
      inputSchema: Inputs.addArtifactInput,
      annotations: WRITES,
    },
    ({ ticket, ...input }) => answer(forge, () => forge.addArtifact(ticket, input)),
  );
}

function registerGates(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'decide_gate',
    {
      description:
        "Carry out the user's decision at the open gate of a ticket. Approving code_review MERGES all its unmerged pull requests, or only those in pull_requests, and the ticket then waits at a new gate for the rest; approving ui_check starts the review, and changes_requested there runs the build again and needs a comment, best with a `### <screen>, <size>` heading for each screenshot; approving budget lets the ticket spend up to its cap once more, and takes no changes_requested; rejecting cancels the ticket. At plan_approval, changes_requested also sends the plan's unsent line comments, which forge adds itself; the comment may be left out then. Only when the user, having seen the plan, the screenshots, the pull requests or the cost, decided it for this ticket. Needs a token with approve access.",
      inputSchema: Inputs.decideGateInput,
      annotations: { readOnlyHint: false, destructiveHint: true },
      _meta: { ...Mcp.ASK_PERSON, ...CARD },
    },
    (input) =>
      answer(forge, async () => {
        await forge.decideGate(input);

        const result: CallToolResult = await showDecided(server, forge, input);

        return result;
      }),
  );
}

// NOTE: a slash command for the clients that do not read skills from a server yet, with the same text
function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'status',
    {
      title: 'Forge status',
      description: 'The board, or where one ticket is in its pipeline',
      argsSchema: Inputs.statusInput,
    },
    ({ ticket }) => {
      const ask: string = ticket ? `Show me ticket ${ticket}.` : 'Show me the board.';

      return {
        messages: [{ role: 'user', content: { type: 'text', text: `${SKILL}\n\n${ask}` } }],
      };
    },
  );
}

function registerWrites(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'create_ticket',
    {
      description:
        'Save a new ticket to the backlog. No agent works on it until it is started, with start_ticket or in the UI. Its GitHub organization cannot be changed later: see list_organizations.',
      inputSchema: Inputs.createTicketInput,
      annotations: WRITES,
    },
    (input) =>
      answer(forge, () =>
        forge.request('POST', '/v1/tickets', { ...input, origin: 'mcp', status: 'ready' }),
      ),
  );

  server.registerTool(
    'update_ticket',
    {
      description:
        "Change a ticket's fields; those left out stay as they are, and a list replaces the whole list. A run already going may still use the old text.",
      inputSchema: Inputs.updateTicketInput,
      annotations: { ...WRITES, idempotentHint: true },
    },
    ({ ticket, ...changes }) =>
      answer(forge, async () => {
        const id: string = await forge.toTicketId(ticket);
        const updated: unknown = await forge.request('PATCH', `/v1/tickets/${id}`, changes);

        return updated;
      }),
  );
}

function registerStart(server: McpServer, forge: ForgeClient): void {
  server.registerTool(
    'start_ticket',
    {
      description:
        'Start a backlog ticket, or try a stopped one again (failed, or waiting with no open gate): agents begin at once, which costs money, unless a gate opens for a person to decide first. A ticket at risk R0 has no gates: it is also merged with nobody asked. Only when the user asked to start it. It is refused while a ticket it waits for is not done: show the user which, and ask whether to start it anyway or to wait.',
      inputSchema: Inputs.startTicketInput,
      annotations: WRITES,
      _meta: Mcp.ASK_PERSON,
    },
    ({ ticket, ...options }) =>
      answer(forge, async () => {
        const id: string = await forge.toTicketId(ticket);
        const started: unknown = await forge.request('PATCH', `/v1/tickets/${id}`, {
          ...options,
          status: 'in_progress',
        });

        return started;
      }),
  );
}

function toQuery(filters: Record<string, string | number | undefined>): string {
  const sent: [string, string][] = Object.entries(filters)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => [name, String(value)]);

  const query: string = new URLSearchParams(sent).toString();

  return query;
}

// NOTE: forge's own refusals reach the caller, who can act on them; anything else is only logged
async function answer(forge: ForgeClient, run: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const result: unknown = await run();

    if (isCallToolResult(result)) return result;

    const text: string = isString(result) ? result : JSON.stringify(result);

    return { content: [{ type: 'text', text }] };
  } catch (err: unknown) {
    const isRefusal: boolean = err instanceof ForgeRefusal && !(err instanceof ForgeUnanswered);
    const text: string =
      err instanceof ForgeRefusal ? err.message : 'Forge could not do this; its log says why';

    if (!isRefusal) logger.error({ err, context: forge.caller.context }, 'An MCP tool failed');

    return { isError: true, content: [{ type: 'text', text }] };
  }
}
