import { stripNulFromDocument, toImageContent, stripNul } from '../../src/helpers/utils';
import { ArtifactRow } from '../../src/integrations/postgres/postgres.types';
import { ImageContent } from '../../src/servers/artifacts/artifacts.types';
import { toArtifactSummary, toArtifact } from '../../src/helpers/utils';
import { buildImageContent, IMAGE_DATA } from '../utils/builders';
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
