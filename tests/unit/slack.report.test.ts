import { toReportBlocks, toReportHeading } from '../../src/integrations/slack/slack.report';
import { SlackBlock } from '../../src/integrations/slack/slack.types';
import * as Types from '../../src/servers/reports/reports.types';
import { randomUUID } from 'crypto';

describe('When the daily report is written for Slack', function () {
  const publicUrl: string = 'https://forge.example.com';
  const releasesUrl: string = 'https://github.com/Grey-Mother';

  let empty: Types.DailyReport;
  let ticket: Types.MergedTicket;
  let working: Types.WorkingTicket;
  let waiting: Types.WaitingTicket;

  function textOf(report: Types.DailyReport, url: string = publicUrl): string {
    const text: string = toReportBlocks(report, url)
      .map((block) => block.text.text)
      .join('\n');

    return text;
  }

  function fullReport(): Types.DailyReport {
    const report: Types.DailyReport = {
      day: '2026-12-30',
      releases: [
        {
          version: '0.13.0',
          url: `${releasesUrl}/grey-mother/releases/tag/v0.13.0`,
          components: [
            {
              name: 'forge',
              version: '1.13.0',
              url: `${releasesUrl}/forge/releases/tag/v1.13.0`,
            },
            {
              name: 'forge-ui',
              version: '1.10.0',
              url: `${releasesUrl}/forge-ui/releases/tag/v1.10.0`,
            },
          ],
        },
      ],
      merged: [ticket],
      working: [working],
      waiting: [waiting],
    };

    return report;
  }

  function fullTexts(): string[] {
    const texts: string[] = [
      '*Forge: Wednesday, 30 December*',
      [
        '*Released (1)*',
        '• Forge 0.13.0: <https://github.com/Grey-Mother/forge/releases/tag/v1.13.0|forge 1.13.0>, <https://github.com/Grey-Mother/forge-ui/releases/tag/v1.10.0|forge-ui 1.10.0>  [<https://github.com/Grey-Mother/grey-mother/releases/tag/v0.13.0|notes>]',
      ].join('\n'),
      [
        '*Merged (1)*',
        `• <${publicUrl}/tickets/${ticket.id}|GM-39> Approve and merge only some of a ticket's pull requests`,
        '    Code review now shows a checkbox per pull request. The ticket waits for the rest.',
        '    [<https://github.com/Grey-Mother/forge/pull/62|forge#62>] [<https://github.com/Grey-Mother/forge-ui/pull/44|forge-ui#44>]',
      ].join('\n'),
      [
        '*Agents are working on (1)*',
        `• <${publicUrl}/tickets/${working.id}|GM-28> Check the UI: build`,
      ].join('\n'),
      [
        '*Waiting for a person (1)*',
        `• <${publicUrl}/tickets/${waiting.id}|GM-7> Release and deploy a merged ticket: plan approval, 1 day`,
      ].join('\n'),
    ];

    return texts;
  }

  beforeEach(function () {
    empty = { day: '2026-12-30', releases: [], merged: [], working: [], waiting: [] };
    ticket = {
      id: randomUUID(),
      key: 'GM-39',
      title: "Approve and merge only some of a ticket's pull requests",
      summary: 'Code review now shows a checkbox per pull request. The ticket waits for the rest.',
      pull_requests: [
        {
          repository: 'grey-mother/forge',
          number: 62,
          url: 'https://github.com/Grey-Mother/forge/pull/62',
        },
        {
          repository: 'grey-mother/forge-ui',
          number: 44,
          url: 'https://github.com/Grey-Mother/forge-ui/pull/44',
        },
      ],
    };

    working = { id: randomUUID(), key: 'GM-28', title: 'Check the UI', station: 'build' };
    waiting = {
      id: randomUUID(),
      key: 'GM-7',
      title: 'Release and deploy a merged ticket',
      kind: 'plan_approval',
      waited: 86_400_000,
    };
  });

  it('should write every section, as in the example of the ticket', function () {
    const report: Types.DailyReport = fullReport();
    const texts: string[] = fullTexts();
    const blocks: SlackBlock[] = toReportBlocks(report, publicUrl);

    expect(blocks).toEqual(
      texts.map((text) => ({ type: 'section', text: { type: 'mrkdwn', text, verbatim: true } })),
    );

    expect(toReportHeading(report)).toBe('Forge: Wednesday, 30 December');

    // NOTE: what people read, without the addresses of the links
    const shown: string = textOf(report).replaceAll(/<[^|>]*\|/g, '');

    expect(shown).not.toMatch(/grey.?mother/i);
    expect(shown).not.toMatch(/\blive\b/i);
  });

  it('should leave out empty sections', function () {
    expect(
      textOf({ ...empty, merged: [{ ...ticket, summary: undefined, pull_requests: [] }] }),
    ).toBe(
      [
        '*Forge: Wednesday, 30 December*',
        '*Merged (1)*',
        `• <${publicUrl}/tickets/${ticket.id}|GM-39> Approve and merge only some of a ticket's pull requests`,
      ].join('\n'),
    );
  });

  it('should name a release alone when nothing is known of its components', function () {
    const releases: Types.ReportRelease[] = [
      { version: '0.13.0', url: 'https://x.io/notes', components: [] },
    ];

    expect(textOf({ ...empty, releases })).toContain(
      '• Forge 0.13.0  [<https://x.io/notes|notes>]',
    );
  });

  it('should write plain keys and no link to the board without a public URL', function () {
    const merged: Types.MergedTicket[] = Array.from({ length: 21 }, () => ({
      ...ticket,
      pull_requests: [],
    }));

    const text: string = textOf({ ...empty, merged }, '');

    expect(text).toContain('• GM-39 Approve');
    expect(text.endsWith('\nand 1 more')).toBe(true);
    expect(text).not.toContain('<');
  });

  it('should show 20 items, count them all and link the rest to the board', function () {
    const many: Types.WorkingTicket[] = Array.from({ length: 23 }, () => working);

    const text: string = textOf({ ...empty, working: many });

    expect(text).toContain('*Agents are working on (23)*');
    expect(text.match(/• /g)).toHaveLength(20);
    expect(text.endsWith('\n<https://forge.example.com/tickets|and 3 more>')).toBe(true);
  });

  it.each([
    { text: '<!channel> <!here>', safe: '&lt;!channel&gt; &lt;!here&gt;' },
    { text: '<@U1> & <https://x.io|y>', safe: '&lt;@U1&gt; &amp; &lt;https://x.io|y&gt;' },
    { text: 'one\n\n• two', safe: 'one • two' },
  ])('should write $text as text wherever it comes from', function ({ text, safe }) {
    const report: Types.DailyReport = {
      ...empty,
      releases: [{ version: text, url: 'https://x.io', components: [] }],
      merged: [
        {
          ...ticket,
          title: text,
          summary: text,
          pull_requests: [{ repository: `grey-mother/${text}`, number: 1, url: 'https://p.io' }],
        },
      ],
      working: [{ ...working, title: text }],
    };

    const written: string = textOf(report);

    expect(written).toContain(`• Forge ${safe}  [`);
    expect(written).toContain(`GM-39> ${safe}\n    ${safe}\n`);
    expect(written).toContain(`GM-28> ${safe}: build`);
    expect(written).not.toContain(text);
  });

  it.each([
    { ms: 0, wait: '1 minute' },
    { ms: 20 * 60_000, wait: '20 minutes' },
    { ms: 60 * 60_000, wait: '1 hour' },
    { ms: 23.9 * 3_600_000, wait: '23 hours' },
    { ms: 24 * 3_600_000, wait: '1 day' },
    { ms: 75 * 3_600_000, wait: '3 days' },
  ])('should say $wait for a wait of $ms ms', function ({ ms, wait }) {
    const item: Types.WaitingTicket = { ...waiting, title: 'T', kind: 'ui_check', waited: ms };
    const text: string = textOf({ ...empty, waiting: [item] });

    expect(text).toContain(`T: ui check, ${wait}`);
  });

  it('should shorten a long title and summary before it escapes them', function () {
    const merged: Types.MergedTicket[] = [
      { ...ticket, title: '&'.repeat(151), summary: '😀'.repeat(301), pull_requests: [] },
    ];

    const text: string = textOf({ ...empty, merged });

    expect(text).toContain(`GM-39> ${'&amp;'.repeat(149)}…\n    ${'😀'.repeat(299)}…`);
  });

  it('should keep every block within the limit of Slack and every item whole', function () {
    const url: string = `https://github.com/${'o'.repeat(39)}/${'r'.repeat(100)}/pull/1`;
    const pull: Types.ReportPull = { repository: `o/${'r'.repeat(100)}`, number: 1, url };
    const huge: Types.MergedTicket = {
      ...ticket,
      title: '&'.repeat(150),
      summary: 'S'.repeat(300),
      pull_requests: Array.from({ length: 11 }, () => pull),
    };

    const merged: Types.MergedTicket[] = Array.from({ length: 20 }, () => huge);
    const texts: string[] = toReportBlocks({ ...empty, merged }, publicUrl).map(
      (block) => block.text.text,
    );

    expect(texts.length).toBeLessThanOrEqual(50);
    expect(Math.max(...texts.map((text) => text.length))).toBeLessThanOrEqual(3_000);
    expect(texts.join('').match(/• /g)).toHaveLength(20);
    // NOTE: too long as a whole, so it lost its summary first and kept links up to the limit
    expect(texts.join('')).not.toContain('SSS');
    expect(texts[2].match(/\/pull\/1\|/g)?.length).toBeGreaterThan(5);
    expect(texts[2].endsWith('#1>]')).toBe(true);
  });

  it('should show 10 pull requests of a ticket at most', function () {
    const [pull]: Types.ReportPull[] = ticket.pull_requests;
    const merged: Types.MergedTicket[] = [
      { ...ticket, pull_requests: Array.from({ length: 11 }, () => pull) },
    ];

    expect(textOf({ ...empty, merged }).match(/forge#62/g)).toHaveLength(10);
  });
});
