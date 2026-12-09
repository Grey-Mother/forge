import { stripNul, stripNulFromDocument } from '../../src/helpers/utils';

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
