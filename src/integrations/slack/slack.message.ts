import { TicketPullRequest, EndedParts } from '../../servers/tickets/tickets.types';
import { Ticket } from '../../servers/tickets/tickets.types';
import { Slack } from '../../helpers/constants';

export function toMergedMessage(ticket: Ticket, publicUrl: string): string {
  const { id, key, title, risk, pull_requests }: Ticket = ticket;
  const name: string = toTicketLink({ id, key }, publicUrl);
  const pulls: string = pull_requests.map((pull) => toPullLink(pull, pull.repository)).join(', ');
  const lines: string[] = [
    `*${name}* merged: ${escape(toOneLine(title))}`,
    ...(risk ? [`Risk: ${risk.level}`] : []),
    `Pull requests: ${pulls}`,
  ];

  const text: string = lines.join(Slack.NEWLINE);

  return text;
}

// NOTE: an epic has no pull requests of its own; its tasks were posted one by one when they merged
export function toEpicDoneMessage(
  ticket: Ticket,
  { total, done, cancelled }: EndedParts,
  publicUrl: string,
): string {
  const name: string = toTicketLink(ticket, publicUrl);
  const title: string = escape(toOneLine(ticket.title));
  const dropped: string = cancelled ? `, ${cancelled} cancelled` : '';
  const text: string = `*${name}* is done, ${done} of ${total} tasks merged${dropped}: ${title}`;

  return text;
}

// NOTE: Slack's own markup; publicUrl is empty when nobody signs in, and the key is then no link
export function toTicketLink({ id, key }: Pick<Ticket, 'id' | 'key'>, publicUrl: string): string {
  const link: string = publicUrl ? `<${publicUrl}${Slack.TICKETS_PATH}${id}|${key}>` : key;

  return link;
}

// NOTE: name is what people read of the repository
export function toPullLink(
  { url, number }: Pick<TicketPullRequest, 'url' | 'number'>,
  name: string,
): string {
  const link: string = toLink(url, `${name}#${number}`);

  return link;
}

export function toLink(url: string, text: string): string {
  const link: string = `<${escape(url)}|${escape(text)}>`;

  return link;
}

// NOTE: a line break in a title could fake a line of the message, such as its risk
export function toOneLine(text: string): string {
  const line: string = text.replaceAll(/\s+/g, ' ').trim();

  return line;
}

// NOTE: the three characters Slack reads as markup, so a title can neither ping a channel nor fake a link
export function escape(text: string): string {
  const escaped: string = text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

  return escaped;
}
