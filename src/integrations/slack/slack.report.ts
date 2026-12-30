import { WorkingTicket, WaitingTicket, MergedTicket } from '../../servers/reports/reports.types';
import { ReportRelease, ReportTicket, DailyReport } from '../../servers/reports/reports.types';
import { toTicketLink, toPullLink, toOneLine, escape, toLink } from './slack.message';
import { Reports, GitHub, Slack, Time } from '../../helpers/constants';
import { ReportPull } from '../../servers/reports/reports.types';
import { isEmpty, isOne } from '../../helpers/utils';
import { SlackBlock } from './slack.types';

// NOTE: the plain text of the message, for notifications; the blocks hold the report
export function toReportHeading({ day }: Pick<DailyReport, 'day'>): string {
  // NOTE: the day is a date without a zone, so it is read and written as UTC
  const format: Intl.DateTimeFormat = new Intl.DateTimeFormat(Reports.LANGUAGE, {
    timeZone: 'UTC',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });

  const date: Date = new Date(day);
  const parts: [string, string][] = format
    .formatToParts(date)
    .map(({ type, value }) => [type, value]);

  const shown: Record<string, string> = Object.fromEntries(parts);
  const heading: string = `${Reports.PRODUCT}: ${shown.weekday}, ${shown.day} ${shown.month}`;

  return heading;
}

export function toReportBlocks(report: DailyReport, publicUrl: string): SlackBlock[] {
  const { releases, merged, working, waiting }: DailyReport = report;
  const texts: string[] = [
    `*${toReportHeading(report)}*`,
    ...toSection('Released', releases, toReleaseItem, publicUrl),
    ...toSection('Merged', merged, toMergedItem, publicUrl),
    ...toSection('Agents are working on', working, toWorkingItem, publicUrl),
    ...toSection('Waiting for a person', waiting, toWaitingItem, publicUrl),
  ];

  const blocks: SlackBlock[] = texts.map((text) => ({
    type: 'section',
    text: { type: 'mrkdwn', text, verbatim: true },
  }));

  return blocks;
}

// NOTE: the texts of a section's blocks, none for an empty one; its title counts every item, also those left out
function toSection<T>(
  title: string,
  items: T[],
  toItem: (item: T, publicUrl: string) => string,
  publicUrl: string,
): string[] {
  if (isEmpty(items)) return [];

  const shown: T[] = items.slice(0, Reports.MAX_ITEMS);
  const left: number = items.length - shown.length;
  const lines: string[] = [
    `*${title} (${items.length})*`,
    ...shown.map((item) => toItem(item, publicUrl)),
    ...(left ? [toMore(left, publicUrl)] : []),
  ];

  const texts: string[] = pack(lines);

  return texts;
}

function toMore(left: number, publicUrl: string): string {
  const text: string = `and ${left} more`;
  const more: string = publicUrl ? toLink(`${publicUrl}${Reports.BOARD_PATH}`, text) : text;

  return more;
}

// NOTE: whole items only, so no link or entity is cut in two
function pack(items: string[]): string[] {
  const texts: string[] = [];

  for (const item of items) {
    const last: string | undefined = texts.at(-1);
    const joined: string = `${last}${Slack.NEWLINE}${item}`;

    if (last !== undefined && isBlockSized(joined)) texts[texts.length - 1] = joined;
    else texts.push(item);
  }

  return texts;
}

function toReleaseItem({ version, url, components }: ReportRelease): string {
  const name: string = toSafe(`${Reports.PRODUCT} ${version}`, Reports.MAX_TITLE);
  const notes: string = toLink(url, 'notes');
  const links: string[] = components.map((component) =>
    toLink(component.url, `${component.name} ${component.version}`),
  );

  const item: string = fit(links, (kept) => {
    const changed: string = isEmpty(kept) ? '' : `: ${kept.join(', ')}`;
    const text: string = `${Reports.BULLET}${name}${changed}  [${notes}]`;

    return text;
  });

  return item;
}

function toMergedItem(ticket: MergedTicket, publicUrl: string): string {
  const { summary, pull_requests }: MergedTicket = ticket;
  const lead: string = toTicketLine(ticket, publicUrl);
  const links: string[] = pull_requests.slice(0, Reports.MAX_PULLS).map(toShortPullLink);
  const details: string[] = summary ? [toSafe(summary, Reports.MAX_SUMMARY)] : [];
  const whole: string = toLines(lead, details, links);

  if (isBlockSized(whole)) return whole;

  const item: string = fit(links, (kept) => toLines(lead, [], kept));

  return item;
}

function toWorkingItem(ticket: WorkingTicket, publicUrl: string): string {
  const item: string = `${toTicketLine(ticket, publicUrl)}: ${escape(ticket.station)}`;

  return item;
}

function toWaitingItem(ticket: WaitingTicket, publicUrl: string): string {
  const words: string = ticket.kind.replaceAll('_', ' ');
  const kind: string = escape(words);
  const item: string = `${toTicketLine(ticket, publicUrl)}: ${kind}, ${toWait(ticket.waited)}`;

  return item;
}

function toTicketLine(ticket: ReportTicket, publicUrl: string): string {
  const title: string = toSafe(ticket.title, Reports.MAX_TITLE);
  const line: string = `${Reports.BULLET}${toTicketLink(ticket, publicUrl)} ${title}`;

  return line;
}

function toLines(lead: string, details: string[], links: string[]): string {
  const pulls: string[] = isEmpty(links) ? [] : [links.join(' ')];
  const indented: string[] = [...details, ...pulls].map((line) => `${Reports.INDENT}${line}`);
  const text: string = [lead, ...indented].join(Slack.NEWLINE);

  return text;
}

// NOTE: drops links from the end until the item fits in a block
function fit(links: string[], write: (kept: string[]) => string): string {
  const text: string = write(links);

  if (isEmpty(links) || isBlockSized(text)) return text;

  const fewer: string[] = links.slice(0, -1);
  const shorter: string = fit(fewer, write);

  return shorter;
}

function isBlockSized(text: string): boolean {
  const fits: boolean = text.length <= Reports.MAX_BLOCK;

  return fits;
}

function toShortPullLink(pull: ReportPull): string {
  const start: number = pull.repository.indexOf(GitHub.REPO_SEPARATOR) + 1;
  const repository: string = pull.repository.slice(start);
  const name: string = toOneLine(repository);
  const link: string = `[${toPullLink(pull, name)}]`;

  return link;
}

// NOTE: the largest whole unit; a gate that just opened waited 1 minute
function toWait(ms: number): string {
  const waited: number = Math.trunc(ms / Time.MINUTE_MS);
  const minutes: number = Math.max(1, waited);
  const hours: number = Math.trunc(minutes / Time.HOUR_MINUTES);
  const days: number = Math.trunc(hours / Time.DAY_HOURS);
  const units: [number, string][] = [
    [days, 'day'],
    [hours, 'hour'],
  ];

  const [count, unit]: [number, string] = units.find(([amount]) => amount) ?? [minutes, 'minute'];
  const wait: string = `${count} ${unit}${isOne(count) ? '' : 's'}`;

  return wait;
}

// NOTE: shortened before it is escaped, so no entity is cut in two
function toSafe(text: string, max: number): string {
  const line: string = toOneLine(text);
  // NOTE: by character, so an emoji is not cut in two either
  const characters: string[] = [...line];
  const end: number = max - 1;
  const start: string = characters.slice(0, end).join('').trimEnd();

  const short: string = characters.length > max ? `${start}${Reports.ELLIPSIS}` : line;
  const safe: string = escape(short);

  return safe;
}
