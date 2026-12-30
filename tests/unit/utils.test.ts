import { stripNulFromDocument, toImageContent, stripNul } from '../../src/helpers/utils';
import { CountedGate, CountedRun } from '../../src/servers/tickets/tickets.types';
import { ArtifactRow } from '../../src/integrations/postgres/postgres.types';
import { ImageContent } from '../../src/servers/artifacts/artifacts.types';
import { toArtifactSummary, toArtifact } from '../../src/helpers/utils';
import { buildImageContent, IMAGE_DATA } from '../utils/builders';
import { countReviewRounds } from '../../src/helpers/utils';
import { randomUUID } from 'crypto';

describe('When dropping U+0000 before a value is stored', function () {
  it('should drop it from a string', function () {
    expect(stripNul('a\u0000b\u0000')).toBe('ab');
  });

  it('should drop it from every string of a document, keys included, and keep the rest', function () {
    const document: Record<string, unknown> = {
      'log\u0000': 'line 1\u0000line 2',
      result: { lines: ['ok', 'bad\u0000', 3, true, null], nested: { 'k\u0000ey': '\u0000' } },
      steps: 3,
    };
    const expected: Record<string, unknown> = {
      log: 'line 1line 2',
      result: { lines: ['ok', 'bad', 3, true, null], nested: { key: '' } },
      steps: 3,
    };

    expect(stripNulFromDocument(document)).toEqual(expected);
  });
});

describe('When splitting the data URL of an image', function () {
  it.each([
    { mimeType: 'image/png' as const },
    { mimeType: 'image/jpeg' as const },
    { mimeType: 'image/webp' as const },
  ])('should answer the type and the data of $mimeType', function ({ mimeType }) {
    const expected: ImageContent = { mimeType, data: IMAGE_DATA[mimeType] };
    const image: ImageContent | undefined = toImageContent(buildImageContent(mimeType));

    expect(image).toEqual(expected);
  });

  it.each([
    { name: 'a format forge does not take', content: 'data:image/gif;base64,R0lGODlh' },
    { name: 'a data URL that is not base64', content: 'data:image/png,%89PNG' },
    { name: 'a data URL after other text', content: ` ${buildImageContent()}` },
    { name: 'text', content: '# Plan' },
  ])('should answer nothing for $name', function ({ content }) {
    expect(toImageContent(content)).toBeUndefined();
  });
});

describe('When turning an artifact row into what the API answers', function () {
  const created: number = Date.parse('2026-12-08T10:15:00.000Z');
  let row: ArtifactRow;

  beforeEach(function () {
    row = {
      id: randomUUID(),
      type: 'image',
      name: 'Board, desktop, after',
      content: buildImageContent(),
      user_id: randomUUID(),
      image: { stage: 'after', screen: 'Board', size: 'desktop' },
      created,
      modified: created,
    };
  });

  it('should answer what an image shows, with and without its content', function () {
    const { content, ...summary }: ArtifactRow = row;
    const times: Record<string, string> = {
      created: '2026-12-08T10:15:00.000Z',
      modified: '2026-12-08T10:15:00.000Z',
    };

    expect(toArtifact(row)).toEqual({ ...summary, content, ...times });
    expect(toArtifactSummary(summary)).toEqual({ ...summary, ...times });
  });

  it('should leave image out when the row has none', function () {
    const plan: ArtifactRow = { ...row, type: 'plan', content: '# Plan', image: null };
    const { content: _content, ...summary }: ArtifactRow = plan;

    expect(toArtifact(plan)).not.toHaveProperty('image');
    expect(toArtifactSummary(summary)).not.toHaveProperty('image');
  });
});

describe('When counting the rounds that fix what the reviewer refused', function () {
  const FIRST: CountedRun = { station: 'build', status: 'succeeded', created: 1_000 };
  const REVIEW: CountedRun = { station: 'review', status: 'succeeded', created: 2_000 };
  const FIX: CountedRun = { station: 'build', status: 'succeeded', created: 3_000 };
  const AGAIN: CountedRun = { station: 'review', status: 'succeeded', created: 4_000 };
  const SECOND: CountedRun = { station: 'build', status: 'running', created: 5_000 };
  const ONE: CountedRun[] = [FIRST, REVIEW, FIX];
  const TWO: CountedRun[] = [...ONE, AGAIN, SECOND];

  function gateAt(decided: number, overrides: Partial<CountedGate> = {}): CountedGate {
    const gate: CountedGate = {
      kind: 'code_review',
      status: 'changes_requested',
      decided_by: 'alice@example.com',
      decided: new Date(decided).toISOString(),
      ...overrides,
    };

    return gate;
  }

  it.each<{ name: string; runs: CountedRun[]; gates: CountedGate[]; rounds: number }>([
    { name: 'no runs', runs: [], gates: [], rounds: 0 },
    { name: 'a first build', runs: [FIRST], gates: [], rounds: 0 },
    { name: 'a review with no build after it', runs: [FIRST, REVIEW], gates: [], rounds: 0 },
    { name: 'a build after a refused review', runs: ONE, gates: [], rounds: 1 },
    { name: 'two of them', runs: TWO, gates: [], rounds: 2 },
    {
      name: 'a fix build that ran again',
      runs: [...ONE, { ...FIX, created: 3_500 }],
      gates: [],
      rounds: 1,
    },
    {
      name: 'a build after a review that failed',
      runs: [FIRST, { ...REVIEW, status: 'failed' }, FIX],
      gates: [],
      rounds: 0,
    },
    {
      name: 'a review that ran again, then its fix build',
      runs: [FIRST, { ...REVIEW, status: 'failed', created: 1_500 }, REVIEW, FIX],
      gates: [],
      rounds: 1,
    },
    {
      name: 'a fix build held at a budget gate',
      runs: ONE,
      gates: [gateAt(2_500, { kind: 'budget', status: 'approved' })],
      rounds: 1,
    },
    {
      name: 'a fix build whose screens a person asked to change at ui_check',
      runs: [...ONE, { ...FIX, created: 3_600 }],
      gates: [gateAt(3_500, { kind: 'ui_check' })],
      rounds: 1,
    },
    { name: 'a build a person asked for in forge', runs: ONE, gates: [gateAt(2_500)], rounds: 0 },
    {
      name: 'a build a person asked for on GitHub',
      runs: ONE,
      gates: [gateAt(2_500, { decided_by: 'github:octocat' })],
      rounds: 0,
    },
    {
      name: 'a gate decided in the same millisecond as its build',
      runs: ONE,
      gates: [gateAt(3_000)],
      rounds: 0,
    },
    {
      name: 'a build after a gate forge decided in the same millisecond as the review',
      runs: ONE,
      gates: [gateAt(2_000, { decided_by: 'forge' })],
      rounds: 1,
    },
    {
      name: 'a round, then a build a person asked for',
      runs: TWO,
      gates: [gateAt(4_500)],
      rounds: 0,
    },
    {
      name: 'a build a person asked for, then a round',
      runs: TWO,
      gates: [gateAt(2_500)],
      rounds: 1,
    },
    {
      name: 'a round, then a conflict forge fixes',
      runs: TWO,
      gates: [gateAt(4_500, { decided_by: 'forge' })],
      rounds: 1,
    },
    {
      name: 'a round, then an approval whose merge fails',
      runs: [...ONE, AGAIN],
      gates: [gateAt(4_500, { status: 'approved' })],
      rounds: 1,
    },
    {
      name: 'a round, then an open gate',
      runs: [...ONE, AGAIN],
      gates: [{ kind: 'code_review', status: 'open' }],
      rounds: 1,
    },
  ])('should count $rounds for $name', function ({ runs, gates, rounds }) {
    const summaries: CountedRun[] = runs.map((run) => ({
      ...run,
      created: new Date(run.created).toISOString(),
    }));

    expect(countReviewRounds(runs, gates)).toBe(rounds);
    expect(countReviewRounds(summaries, gates)).toBe(rounds);
  });
});
