import { PullSummary, Tickets, Common } from '../../helpers/constants';
import { toLines, isSent } from '../../helpers/utils';

// NOTE: the first sentences under a pull request's `## Summary`, as plain text; undefined without any
export function toSummary(body: string | null): string | undefined {
  const source: string = body ?? Common.EMPTY_STRING;
  const visible: string = withoutComments(source);
  const trimmed: string[] = toLines(visible).map((line) => line.trim());
  const title: number = trimmed.findIndex((line) => PullSummary.TITLE.test(line));

  if (!isFound(title)) return undefined;

  const section: string[] = trimmed.slice(title + 1);
  const paragraph: string[] = firstParagraphOf(section);
  const text: string = toPlainText(paragraph);
  const summary: string = firstSentencesOf(text);
  const found: string | undefined = isSent(summary) ? summary : undefined;

  return found;
}

// NOTE: split, not a pattern: a comment nobody closed would make one slow
function withoutComments(body: string): string {
  const [first, ...rest]: string[] = body.split(PullSummary.COMMENT_START);
  const after: string[] = rest.map((part) =>
    part.split(PullSummary.COMMENT_END).slice(1).join(PullSummary.COMMENT_END),
  );

  const text: string = [first, ...after].join(Common.EMPTY_STRING);

  return text;
}

// NOTE: ends at a blank line or the next heading, so an empty section never takes the text of the next one
function firstParagraphOf(section: string[]): string[] {
  const start: number = section.findIndex(isSent);
  const lines: string[] = isFound(start) ? section.slice(start) : [];
  const end: number = lines.findIndex((line) => !isSent(line) || PullSummary.HEADING.test(line));
  const paragraph: string[] = isFound(end) ? lines.slice(0, end) : lines;

  return paragraph;
}

function toPlainText(lines: string[]): string {
  const text: string = lines
    .map((line) => line.replace(PullSummary.LIST_MARK, Common.EMPTY_STRING))
    .join(' ')
    .slice(0, PullSummary.MAX_SOURCE)
    .replaceAll(PullSummary.IMAGE, Common.EMPTY_STRING)
    .replaceAll(PullSummary.LINK, PullSummary.LINK_TEXT)
    .replaceAll(Tickets.HEADING_MARKS, Common.EMPTY_STRING)
    .trim();

  return text;
}

function firstSentencesOf(text: string): string {
  const segmenter: Intl.Segmenter = new Intl.Segmenter(PullSummary.LANGUAGE, {
    granularity: 'sentence',
  });

  const sentences: string[] = [...segmenter.segment(text)].map(({ segment }) => segment);
  const first: string = sentences.slice(0, PullSummary.SENTENCES).join(Common.EMPTY_STRING).trim();

  return first;
}

// NOTE: findIndex answers -1 for nothing found
function isFound(index: number): boolean {
  const found: boolean = index >= 0;

  return found;
}
