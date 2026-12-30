import {
  TicketCard,
  TicketView,
  BoardCard,
  BoardView,
  BoardRow,
  ShownRun,
  Detail,
  State,
} from './mcp.types';
import { TicketSummary, PlanComment, GateStatus, GateKind } from '../tickets/tickets.types';
import { GATE_STATIONS, UNSET_RISK, Tickets, Time, Mcp } from '../../helpers/constants';
import { reviewOutputSchema, PullRequestReview } from '../tickets/tickets.types';
import { countReviewRounds, isSucceededReview } from '../../helpers/utils';
import { ChecksStatus } from '../../integrations/github/github.types';
import { LinkedTicket, ReviewOutput } from '../tickets/tickets.types';
import { GATE_KINDS, STATIONS } from '../tickets/tickets.types';
import { Station, Ticket } from '../tickets/tickets.types';
import { toWaitText, isEmpty } from '../../helpers/utils';

// NOTE: a stop on the ticket's way: a station, or the gate after it
interface Step {
  label: string;
  station: Station;
  gate?: GateKind;
}

const MARKS: Record<State, string> = {
  passed: '✓',
  working: '●',
  gate: '◆',
  stuck: '!',
  ended: '✗',
  ahead: '○',
};

const GATE_NAMES: Record<GateKind, string> = {
  plan_approval: 'plan approval',
  code_review: 'code review',
  budget: 'budget',
};

const DECIDED: Record<GateStatus, string> = {
  open: 'waits for a person',
  approved: 'approved',
  rejected: 'rejected',
  changes_requested: 'changes asked',
};

const CHECKS_TEXTS: Record<ChecksStatus, string> = {
  pending: 'checks running',
  passed: 'checks passed',
  failed: 'checks failed',
  none: 'no checks',
};

export function toTicketCard(view: TicketView): TicketCard {
  const { ticket, url }: TicketView = view;
  const steps: Step[] = toSteps(view);
  const current: number = toCurrent(view, steps);

  const card: TicketCard = {
    key: ticket.key,
    title: short(ticket.title),
    facts: [
      ticket.status.replaceAll('_', ' '),
      riskOf(ticket),
      money(ticket.cost_usd),
      ...linkFact('waits for', ticket.waits_for),
      ...linkFact('waited for by', ticket.waited_for_by),
    ],
    steps: steps
      .map((step, index) => ({ step, offset: index - current }))
      .filter(({ step, offset }) => offset >= 0 || wasReached(ticket, step))
      .map(({ step, offset }) => toStep(view, step, offset)),
    ...(ticket.status === 'waiting' && ticket.gate && { gate: ticket.gate.kind }),
    next: toNext(ticket),
    ...(url && { url }),
  };

  return card;
}

export function toBoardCard(view: BoardView): BoardCard {
  const { waiting, working, backlog, done, failed, budget }: BoardView = view;
  const failures: number = failed.metadata.total;
  const atGate: TicketSummary[] = waiting.data.filter(({ gate }) => gate);
  const stuck: TicketSummary[] = waiting.data.filter(({ gate }) => !gate);
  const limit: string = budget.monthly_usd === undefined ? '' : ` of ${money(budget.monthly_usd)}`;
  const groups: BoardCard['groups'] = [
    { title: 'Waiting for a decision', state: 'gate', rows: toRows(view, atGate) },
    { title: 'Stuck, with no gate to decide', state: 'stuck', rows: toRows(view, stuck) },
    { title: 'Failed lately', state: 'ended', rows: toRows(view, failed.data) },
    { title: 'Agents at work', state: 'working', rows: toRows(view, working.data) },
    { title: 'Next in the backlog', state: 'ahead', rows: toRows(view, backlog.data) },
    { title: 'Done lately', state: 'passed', rows: toRows(view, done.data) },
  ];

  const card: BoardCard = {
    facts: [
      `${waiting.metadata.total} waiting`,
      `${working.metadata.total} working`,
      `${backlog.metadata.total} in the backlog`,
      `${done.metadata.total} done`,
      ...(failures ? [`${failures} failed`] : []),
      `${money(budget.spent_usd)}${limit} spent in ${budget.month}`,
    ],
    groups: groups.filter(({ rows }) => !isEmpty(rows)),
  };

  return card;
}

export function drawTicket({ key, title, facts, steps, next, url }: TicketCard): string {
  const path: string[] = steps.map(({ state, label, notes, details }) => {
    const isHere: boolean = state !== 'passed' && state !== 'ahead';
    const name: string = isHere ? `**${plain(label)}**` : plain(label);
    const said: string[] = [...notes.map(plain), ...details.map(drawDetail)];

    return `- ${MARKS[state]} ${[name, ...said].join(Mcp.SEPARATOR)}`;
  });

  // NOTE: the address by itself, as a terminal without links writes it out in the middle of a line
  const drawing: string = [
    `**${key} · ${plain(title)}**`,
    '',
    facts.join(Mcp.SEPARATOR),
    '',
    ...path,
    '',
    next,
    ...(url ? ['', url] : []),
  ].join('\n');

  return drawing;
}

export function drawBoard({ facts, groups }: BoardCard): string {
  const tables: string[] = groups.flatMap(({ title, state, rows }) => [
    '',
    `**${MARKS[state]} ${title}**`,
    '',
    '| Ticket | Title | At | Risk | For |',
    '|---|---|---|---|---|',
    ...rows.map(
      ({ key, title: name, at, risk, age }) =>
        `| ${key} | ${plain(name)} | ${at} | ${risk} | ${age} |`,
    ),
  ]);

  const drawing: string = [facts.join(Mcp.SEPARATOR), ...tables].join('\n');

  return drawing;
}

// NOTE: people and agents write titles and names, so none of it may act as Markdown, or end a table's cell
export function plain(text: string): string {
  const escaped: string = text
    .replaceAll(/[\\`*_[\]<>|~]/g, String.raw`\$&`)
    // NOTE: an address in a title is nobody's link: the space of no width keeps clients from making it one
    .replaceAll('://', ':\u200b//')
    .replaceAll(/www\./gi, (www) => `${www.slice(0, -1)}\u200b.`);

  return escaped;
}

// NOTE: a picture loads from its address when it is shown, which tells whoever wrote the text; a link does not.
// Each kind of Markdown picture starts with ![ and a space of no width there makes it a link, or text
export function withoutImages(markdown: string): string {
  const text: string = markdown
    .replaceAll('![', '!\u200b[')
    .replaceAll(Mcp.LOADING_TAGS, '<\u200b');

  return text;
}

// NOTE: a plan's lines numbered, and each comment under the last line it is on
export function drawLines(lines: readonly string[], comments: readonly PlanComment[]): string {
  const width: number = String(lines.length).length;
  const drawn: string[] = lines.flatMap((line, index) => {
    const number: number = index + 1;
    const ending: PlanComment[] = comments.filter(({ end_line }) => end_line === number);
    const numbered: string = `${String(number).padStart(width)}${Mcp.LINE_MARK}${line}`;

    return [numbered, ...ending.map(drawComment)];
  });

  const text: string = drawn.join(Tickets.NEWLINE);

  return text;
}

function drawComment(comment: PlanComment): string {
  const { id, user_id, start_line, end_line, sent, body }: PlanComment = comment;
  const quote: string = comment.quote.replaceAll(Mcp.SPACES, Mcp.SPACE).slice(0, Mcp.QUOTE_WIDTH);
  const label: string = `comment ${id} by ${user_id} on lines ${start_line}-${end_line}`;
  const said: string = body.trim().replaceAll(Tickets.NEWLINE, `\n${Mcp.COMMENT_INDENT}`);
  const drawn: string = `${Mcp.COMMENT_MARK}${label}${sent ? ', sent' : ''}: "${quote}" — ${said}`;

  return drawn;
}

// NOTE: only what looks like a pull request's address stays whole, as an agent reported it
function drawDetail({ url, text }: Detail): string {
  const address: string = url && !Mcp.PULL_REQUEST.test(url) ? plain(url) : (url ?? '');
  const detail: string = [address, plain(text)].filter(Boolean).join(Mcp.SEPARATOR);

  return detail;
}

function toRows({ now }: BoardView, tickets: readonly TicketSummary[]): BoardRow[] {
  const rows: BoardRow[] = tickets.map((ticket) => {
    const { key, station, gate, modified }: TicketSummary = ticket;

    return {
      key,
      title: short(ticket.title),
      at: gate ? GATE_NAMES[gate.kind] : station,
      risk: riskOf(ticket),
      age: since(gate?.created ?? modified, now),
    };
  });

  return rows;
}

// NOTE: a gate the ticket already had is shown too: a failed merge opens code_review at any risk
function toSteps({ ticket, pipeline }: TicketView): Step[] {
  const { gates: expected }: { gates: string[] } = pipeline.risks[ticket.risk?.level ?? UNSET_RISK];
  const kinds: GateKind[] = GATE_KINDS.filter(
    (kind) => expected.includes(kind) || ticket.gates.some((gate) => gate.kind === kind),
  );

  const steps: Step[] = STATIONS.flatMap((station) => [
    ...(isHeldAt(ticket, station)
      ? [{ label: 'Approve more budget', station, gate: 'budget' as const }]
      : []),
    { label: station, station },
    ...kinds
      .filter((kind) => GATE_STATIONS[kind] === station)
      .map((kind) => ({ label: titleOf(pipeline, kind), station, gate: kind })),
  ]);

  return steps;
}

// NOTE: a budget gate belongs to no station: it holds the run of the one the ticket is at, so it is drawn before that,
// and only while it does; which run an approved one held, forge does not say
function isHeldAt({ gates, station: current }: Ticket, station: Station): boolean {
  const { kind, status }: Partial<Ticket['gates'][number]> = gates.at(-1) ?? {};
  const isUndone: boolean = status === 'open' || status === 'rejected';

  return kind === 'budget' && isUndone && station === current;
}

// NOTE: a gate the risk asks for today was not there if the risk was raised after it; a tick would say a person approved
function wasReached({ gates }: Ticket, { gate }: Step): boolean {
  const reached: boolean = !gate || gates.some(({ kind }) => kind === gate);

  return reached;
}

function titleOf({ gates }: TicketView['pipeline'], kind: GateKind): string {
  const title: string = gates.find(({ name }) => name === kind)?.title ?? kind;

  return title;
}

// NOTE: past the last step once the ticket is done
function toCurrent(view: TicketView, steps: Step[]): number {
  const { ticket }: TicketView = view;

  if (ticket.status === 'done') return steps.length;

  const { status, kind }: Partial<Ticket['gates'][number]> = ticket.gates.at(-1) ?? {};
  const isAtGate: boolean = status === 'open' || status === 'rejected';

  const index: number = steps.findIndex(({ gate, station }) =>
    isAtGate ? gate === kind : station === ticket.station,
  );

  const isAtMerge: boolean = isMerging(view) && Boolean(steps[index + 1]?.gate);

  return isAtMerge ? index + 1 : index;
}

function isMerging({ ticket, runs }: TicketView): boolean {
  const isReviewed: boolean = runs.some(
    ({ station, status }) => station === 'review' && status === 'succeeded',
  );
  const merging: boolean =
    ticket.status === 'in_progress' && ticket.station === 'review' && isReviewed;

  return merging;
}

// NOTE: offset is how far the step is from where the ticket is: 0 is there, more is ahead
function toStep(view: TicketView, step: Step, offset: number): TicketCard['steps'][number] {
  const { label, gate, station }: Step = step;

  if (offset > 0) return { state: 'ahead', label, notes: [], details: [] };

  return {
    state: offset < 0 ? 'passed' : currentState(view.ticket),
    label,
    notes: gate ? gateNotes(view, gate, offset) : stationNotes(view, step, offset),
    details: gate ? gateDetails(view, gate, offset) : detailsOf(view, station),
  };
}

function currentState({ status, gate }: Ticket): State {
  switch (status) {
    case 'ready':
      return 'ahead';
    case 'in_progress':
      return 'working';
    case 'waiting':
      return gate ? 'gate' : 'stuck';
    case 'done':
    case 'failed':
    case 'cancelled':
    case 'rolled_back':
    default:
      return 'ended';
  }
}

function gateNotes(view: TicketView, kind: GateKind, offset: number): string[] {
  const { ticket, now }: TicketView = view;
  const decisions: Ticket['gates'] = ticket.gates.filter((gate) => gate.kind === kind);
  const latest: Ticket['gates'][number] | undefined = decisions.at(-1);

  if (offset === 0 && isMerging(view)) return ['merging'];

  if (!latest) return [];

  const { status, decided_by, created }: Ticket['gates'][number] = latest;
  const asked: number = decisions.filter((gate) => gate.status === 'changes_requested').length;

  return [
    decided_by
      ? `${DECIDED[status]} by ${decided_by}`
      : `${DECIDED[status]} ${since(created, now)}`,
    ...(asked ? [`changes asked ${asked}×`] : []),
  ];
}

// NOTE: with no gate after the review, as at R0, forge merges while the ticket is still there
function stationNotes(view: TicketView, step: Step, offset: number): string[] {
  const isHere: boolean = offset === 0 && isMerging(view);
  const notes: string[] = [...runNotes(view, step), ...(isHere ? ['merging'] : [])];

  return notes;
}

function runNotes({ ticket, runs, now }: TicketView, { station }: Step): string[] {
  const run: ShownRun | undefined = runs.find((ran) => ran.station === station);

  if (!run) return [];

  const attempts: Ticket['runs'] = ticket.runs.filter((ran) => ran.station === station);
  const cost: number = attempts.reduce((sum, { cost_usd = 0 }) => sum + cost_usd, 0);

  return [
    ...(run.status === 'succeeded' ? [] : [run.status]),
    ...(attempts.length > 1 ? [`${attempts.length} runs`] : []),
    ...(run.started ? [since(run.started, run.finished ? Date.parse(run.finished) : now)] : []),
    ...(cost ? [money(cost)] : []),
  ];
}

function detailsOf({ ticket, runs }: TicketView, station: Station): Detail[] {
  const error: string | undefined = runs.find((ran) => ran.station === station)?.error;
  const plan: string | undefined = ticket.artifacts.findLast(({ type }) => type === 'plan')?.name;
  const pulls: Detail[] = ticket.pull_requests.map(({ url, merged, merge_error, checks }) => ({
    url,
    text: [
      merged ? 'merged' : 'open',
      ...(checks && !merged ? [CHECKS_TEXTS[checks.status]] : []),
      ...(merge_error ? [short(merge_error)] : []),
    ].join(Mcp.SEPARATOR),
  }));

  return [
    ...(station === 'plan' && plan ? [{ text: `plan: ${short(plan)}` }] : []),
    ...(station === 'build' ? pulls : []),
    ...(error ? [{ text: short(error) }] : []),
  ];
}

function gateDetails(view: TicketView, kind: GateKind, offset: number): Detail[] {
  const isHere: boolean = offset === 0 && isCodeReview(kind);

  if (!isHere || !isOpenedByReview(view.ticket)) return [];

  const { ticket, runs, maxReviewRounds }: TicketView = view;
  const rounds: number = countReviewRounds(ticket.runs, ticket.gates);

  if (isZero(maxReviewRounds) || rounds < maxReviewRounds) return [];

  const refused: PullRequestReview[] = toRefusals(runs);
  const text: string = `the reviewer still asks for changes after ${rounds} ${isOne(rounds) ? 'round' : 'rounds'}`;
  const details: Detail[] = ticket.pull_requests
    .filter((pull) => !pull.merged && refused.some((review) => isReviewOf(review, pull)))
    .map(({ url }) => ({ url, text }));

  return details;
}

// NOTE: a second code_review gate since the review is not the review's own: a failed merge opened it
function isOpenedByReview({ gate, gates, runs }: Ticket): boolean {
  const last: Ticket['runs'][number] | undefined = runs.at(-1);

  if (!gate || !last || !isSucceededReview(last)) return false;

  const reviewed: number = Date.parse(last.created);
  const since: Ticket['gates'] = gates.filter(
    ({ kind, created }) => isCodeReview(kind) && Date.parse(created) >= reviewed,
  );

  const isOnly: boolean = isOne(since.length) && since[0].id === gate.id;

  return isOnly;
}

function toRefusals(runs: readonly ShownRun[]): PullRequestReview[] {
  const review: ShownRun | undefined = runs.find((run) => isSucceededReview(run));
  const { data }: { data?: ReviewOutput['result'] } = reviewOutputSchema.shape.result.safeParse(
    review?.result,
  );

  const refused: PullRequestReview[] = (data?.reviews ?? []).filter((given) => isRefusal(given));

  return refused;
}

function isReviewOf(review: PullRequestReview, pull: Ticket['pull_requests'][number]): boolean {
  const isSameRepository: boolean =
    review.repository.toLowerCase() === pull.repository.toLowerCase();

  const isOf: boolean = isSameRepository && review.number === pull.number;

  return isOf;
}

function isRefusal({ verdict }: PullRequestReview): boolean {
  const refusal: boolean = verdict === 'request_changes';

  return refusal;
}

function isCodeReview(kind: GateKind): boolean {
  const codeReview: boolean = kind === 'code_review';

  return codeReview;
}

function isZero(count: number): boolean {
  const zero: boolean = count === 0;

  return zero;
}

function isOne(count: number): boolean {
  const one: boolean = count === 1;

  return one;
}

// NOTE: such as "waits for GM-6, GM-8"; none without links
function linkFact(name: string, tickets: LinkedTicket[]): string[] {
  if (isEmpty(tickets)) return [];

  const keys: string = tickets.map(({ key }) => key).join(Tickets.WAIT_SEPARATOR);

  return [`${name} ${keys}`];
}

function isDone({ status }: LinkedTicket): boolean {
  const done: boolean = status === 'done';

  return done;
}

function toStart(waitsFor: LinkedTicket[]): string {
  if (isEmpty(waitsFor)) return 'Next: in the backlog, start it when it is ready';

  const unfinished: LinkedTicket[] = waitsFor.filter((ticket) => !isDone(ticket));

  if (isEmpty(unfinished)) return 'Next: ready to start, every ticket it waits for is done';

  const text: string = toWaitText(unfinished);
  const next: string = `Next: in the backlog, it waits for others: ${text}`;

  return next;
}

function toNext({ status, gate, station, waits_for }: Ticket): string {
  switch (status) {
    case 'ready': {
      const next: string = toStart(waits_for);

      return next;
    }
    case 'in_progress':
      return `Next: nothing to do, forge is working at ${station}`;
    case 'waiting':
      return gate
        ? toDecide(gate.kind)
        : `Next: stuck at ${station} with no gate to decide; the last run says why. Start it to try again`;
    case 'failed':
      return 'Next: it failed; the last run says why. Start it to try again';
    case 'done':
    case 'cancelled':
    case 'rolled_back':
    default:
      return `This ticket is ${status}`;
  }
}

function toDecide(kind: GateKind): string {
  const next: string =
    kind === 'budget'
      ? 'Next: it reached its spending cap; approve more budget, or reject to cancel it'
      : `Next: approve, ask for changes or reject the ${GATE_NAMES[kind]}`;

  return next;
}

function riskOf({ risk }: Pick<TicketSummary, 'risk'>): string {
  const level: string = risk?.level ?? 'no risk';

  return level;
}

function money(usd: number): string {
  const amount: string = `$${usd.toFixed(2)}`;

  return amount;
}

function since(from: string, to: number): string {
  const minutes: number = Math.max(0, Math.floor((to - Date.parse(from)) / Time.MINUTE_MS));
  const hours: number = Math.floor(minutes / Time.HOUR_MINUTES);

  if (hours >= Time.DAY_HOURS) return `${Math.floor(hours / Time.DAY_HOURS)}d`;

  return hours > 0 ? `${hours}h ${minutes % Time.HOUR_MINUTES}m` : `${minutes}m`;
}

// NOTE: on one line, as a line break would end a table's row
function short(text: string): string {
  const line: string = text.replaceAll(/\s+/g, ' ').trim();

  return line.length > Mcp.TEXT_WIDTH ? `${line.slice(0, Mcp.TEXT_WIDTH)}…` : line;
}
