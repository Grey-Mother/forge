import { toSummary } from '../../src/integrations/github/github.summary';

describe('When a pull request is summarized', function () {
  it.each([
    { name: 'no body', body: null, summary: undefined },
    { name: 'no section', body: 'Adds a gate.', summary: undefined },
    { name: 'an empty section', body: '## Summary\n\n## Changes\nA file.', summary: undefined },
    { name: 'a section at the end', body: '## Summary\n\n', summary: undefined },
    { name: 'only an image', body: '## Summary\n![shot](https://x.io/a.png)', summary: undefined },
    {
      name: 'a paragraph',
      body: '# Title\r\n\r\n## Summary\r\n\r\nAdds a gate.\r\nIt waits.\r\n\r\nMore.\r\n## Changes',
      summary: 'Adds a gate. It waits.',
    },
    {
      name: 'a paragraph right before the next heading',
      body: '## summary\nAdds a gate.\n### Why\nBecause.',
      summary: 'Adds a gate.',
    },
    {
      name: 'three sentences',
      body: '## Summary\nForge 1.13.0 adds it. It waits. It ends.',
      summary: 'Forge 1.13.0 adds it. It waits.',
    },
    {
      name: 'Markdown',
      body: '## Summary\n- **Adds** `ui_check` in _one_ [step](https://x.io)![a](b) <!-- no\n -->now.\n* Works.',
      summary: 'Adds ui_check in one step now. Works.',
    },
    {
      name: 'the section only in a comment',
      body: '<!--\n## Summary\nWrite it here.\n-->\nHello.',
      summary: undefined,
    },
    { name: 'a comment nobody closed', body: '## Summary\nAdds it. <!-- x', summary: 'Adds it.' },
  ])('should answer $summary for $name', function ({ body, summary }) {
    expect(toSummary(body)).toBe(summary);
  });

  it.each([{ part: '![' }, { part: '<!--' }, { part: '_' }, { part: '[a](' }])(
    'should stay fast on a body full of $part',
    function ({ part }) {
      const body: string = `## Summary\n${part.repeat(16_000)}`;
      const started: number = performance.now();

      toSummary(body);

      expect(performance.now() - started).toBeLessThan(5_000);
    },
  );
});
