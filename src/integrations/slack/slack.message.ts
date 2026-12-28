import { TicketPullRequest, Ticket } from '../../servers/tickets/tickets.types';
import { Slack } from '../../helpers/constants';

// NOTE: Slack's own markup; publicUrl is empty when nobody signs in, and the key is then no link
export function toMergedMessage(ticket: Ticket, publicUrl: string): string {
  const { id, key, title, risk, pull_requests }: Ticket = ticket;
  const name: string = publicUrl ? `<${publicUrl}${Slack.TICKETS_PATH}${id}|${key}>` : key;
  const pulls: string = pull_requests.map(toLink).join(', ');
  const lines: string[] = [
    `*${name}* merged: ${escape(toOneLine(title))}`,
    ...(risk ? [`Risk: ${risk.level}`] : []),
    `Pull requests: ${pulls}`,
  ];

  const text: string = lines.join(Slack.NEWLINE);

  return text;
}

function toLink({ url, repository, number }: TicketPullRequest): string {
  const link: string = `<${escape(url)}|${escape(repository)}#${number}>`;

  return link;
}

// NOTE: a line break in a title could fake a line of the message, such as its risk
function toOneLine(text: string): string {
  const line: string = text.replaceAll(/\s+/g, ' ').trim();

  return line;
}

// NOTE: the three characters Slack reads as markup, so a title can neither ping a channel nor fake a link
function escape(text: string): string {
  const escaped: string = text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

  return escaped;
}
