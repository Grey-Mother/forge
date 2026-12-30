import { buildArtifactSummary, buildArtifact, buildPipeline, buildTicket } from '../utils/builders';
import {
  plain,
  withoutImages,
  toTicketCard,
  toBoardCard,
  drawTicket,
  drawBoard,
} from '../../src/servers/mcp/mcp.drawing';
import {
  BoardCard,
  TicketCard,
  TicketView,
  ShownPage,
  Detail,
} from '../../src/servers/mcp/mcp.types';
import { LinkedTicket, Gate, Ticket } from '../../src/servers/tickets/tickets.types';
import { buildLinkedTicket, buildRunSummary, buildGate } from '../utils/builders';

const NOW: number = Date.parse('2026-12-22T12:00:00.000Z');
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

function view(overrides: Partial<Ticket>, runs: TicketView['runs'] = []): TicketView {
  return {
    ticket: buildTicket(overrides),
    runs,
    pipeline: buildPipeline(),
    maxReviewRounds: 2,
    now: NOW,
  };
}

// NOTE: the states and names of the path alone, in order
function pathOf({ steps }: TicketCard): string[] {
  const path: string[] = steps.map(({ state, label }) => `${state} ${label}`);

  return path;
}

const openPlan: Gate = buildGate({ kind: 'plan_approval', status: 'open', created: at(130) });

const openUi: Gate = buildGate({ kind: 'ui_check', status: 'open', created: at(20) });

describe('drawTicket', function () {
  it('should draw a ticket that waits at its plan gate whole', function () {
    const plan = buildArtifactSummary(
      buildArtifact({ type: 'plan', name: 'Remove\nthe | `flag`', content: '#' }),
    );

    const card: TicketCard = toTicketCard({
      ...view(
        {
          status: 'waiting',
          risk: { level: 'R2' },
          cost_usd: 1.5,
          gate: { id: openPlan.id, kind: 'plan_approval', created: openPlan.created },
          gates: [openPlan],
          artifacts: [plan],
          runs: [
            {
              id: 'a',
              station: 'plan',
              status: 'failed',
              attempt: 1,
              cost_usd: 0.5,
              created: at(150),
            },
            {
              id: 'b',
              station: 'plan',
              status: 'succeeded',
              attempt: 2,
              cost_usd: 1,
              created: at(137),
            },
          ],
        },
        [{ station: 'plan', status: 'succeeded', started: at(136), finished: at(130) }],
      ),
      url: 'https://forge.example.com/tickets/1',
    });

    expect(card.gate).toBe('plan_approval');
    expect(drawTicket(card)).toBe(
      [
        '**GM-123 · Remove the legacy checkout flag**',
        '',
        'waiting · R2 · $1.50',
        '',
        '- ✓ intake',
        String.raw`- ✓ plan · 2 runs · 6m · $1.50 · plan: Remove the \| \`flag\``,
        '- ◆ **Approve plan** · waits for a person 2h 10m',
        '- ○ build',
        '- ○ review',
        '- ○ Check and merge',
        '- ○ deploy',
        '',
        'Next: approve, ask for changes or reject the plan approval',
        '',
        'https://forge.example.com/tickets/1',
      ].join('\n'),
    );
  });

  it.each<{ name: string; ticket: Partial<Ticket>; runs?: TicketView['runs']; path: string[] }>([
    {
      name: 'in the backlog, with no plan gate at R1',
      ticket: { status: 'ready', station: 'intake', risk: { level: 'R1' } },
      path: [
        'ahead intake',
        'ahead plan',
        'ahead build',
        'ahead review',
        'ahead Check and merge',
        'ahead deploy',
      ],
    },
    {
      name: 'with no risk yet, which counts as R3',
      ticket: { status: 'in_progress', station: 'plan' },
      path: [
        'passed intake',
        'working plan',
        'ahead Approve plan',
        'ahead build',
        'ahead review',
        'ahead Check and merge',
        'ahead deploy',
      ],
    },
    {
      name: 'back at build after changes were asked for at its code review',
      ticket: {
        station: 'build',
        risk: { level: 'R1' },
        gates: [buildGate({ kind: 'code_review', status: 'changes_requested' })],
      },
      runs: [{ station: 'review', status: 'succeeded' }],
      path: [
        'passed intake',
        'passed plan',
        'working build',
        'ahead review',
        'ahead Check and merge',
        'ahead deploy',
      ],
    },
    {
      name: 'waiting at Check the UI',
      ticket: {
        status: 'waiting',
        station: 'build',
        risk: { level: 'R1' },
        gate: { id: openUi.id, kind: 'ui_check', created: openUi.created },
        gates: [openUi],
      },
      runs: [{ station: 'build', status: 'succeeded' }],
      path: [
        'passed intake',
        'passed plan',
        'passed build',
        'gate Check the UI',
        'ahead review',
        'ahead Check and merge',
        'ahead deploy',
      ],
    },
    {
      name: 'stuck at review with no gate',
      ticket: { status: 'waiting', station: 'review', risk: { level: 'R1' } },
      runs: [{ station: 'review', status: 'succeeded' }],
      path: [
        'passed intake',
        'passed plan',
        'passed build',
        'stuck review',
        'ahead Check and merge',
        'ahead deploy',
      ],
    },
    {
      name: 'merging once its code review is approved',
      ticket: {
        station: 'review',
        risk: { level: 'R1' },
        gates: [buildGate({ kind: 'code_review', status: 'approved' })],
      },
      runs: [{ station: 'review', status: 'succeeded' }],
      path: [
        'passed intake',
        'passed plan',
        'passed build',
        'passed review',
        'working Check and merge',
        'ahead deploy',
      ],
    },
    {
      name: 'cancelled by a rejected plan',
      ticket: {
        status: 'cancelled',
        risk: { level: 'R2' },
        gates: [buildGate({ kind: 'plan_approval', status: 'rejected' })],
      },
      path: [
        'passed intake',
        'passed plan',
        'ended Approve plan',
        'ahead build',
        'ahead review',
        'ahead Check and merge',
        'ahead deploy',
      ],
    },
    {
      name: 'raised to R2 after its plan, without a plan gate that nobody decided',
      ticket: {
        status: 'waiting',
        station: 'review',
        risk: { level: 'R2' },
        gate: { id: openPlan.id, kind: 'code_review', created: at(1) },
        gates: [buildGate({ kind: 'code_review', status: 'open' })],
      },
      path: [
        'passed intake',
        'passed plan',
        'passed build',
        'passed review',
        'gate Check and merge',
        'ahead deploy',
      ],
    },
    {
      name: 'merging at R0, where no gate follows the review',
      ticket: { station: 'review', risk: { level: 'R0' } },
      runs: [{ station: 'review', status: 'succeeded' }],
      path: ['passed intake', 'passed plan', 'passed build', 'working review', 'ahead deploy'],
    },
    {
      name: 'done at R0, with no gates',
      ticket: { status: 'done', station: 'deploy', risk: { level: 'R0' } },
      path: ['passed intake', 'passed plan', 'passed build', 'passed review', 'passed deploy'],
    },
  ])('should draw a ticket $name', function ({ ticket, runs, path }) {
    const card: TicketCard = toTicketCard(view(ticket, runs));

    expect(pathOf(card)).toEqual(path);
  });
});

describe('a ticket that waits at Check the UI', function () {
  it('should name the gate and what a person can do there', function () {
    const card: TicketCard = toTicketCard(
      view({
        status: 'waiting',
        station: 'build',
        risk: { level: 'R1' },
        gate: { id: openUi.id, kind: 'ui_check', created: openUi.created },
        gates: [openUi],
      }),
    );

    const drawn: string = drawTicket(card);

    expect(card.gate).toBe('ui_check');
    expect(drawn).toContain('- ◆ **Check the UI** · waits for a person 20m');
    expect(drawn).toContain('Next: approve, ask for changes or reject the UI check');
  });

  it('should name the gate on the board', function () {
    const none: ShownPage = { metadata: { total: 0 }, data: [] };
    const waiting: Ticket = buildTicket({
      key: 'GM-7',
      status: 'waiting',
      station: 'build',
      risk: { level: 'R1' },
      gate: { id: openUi.id, kind: 'ui_check', created: openUi.created },
    });

    const card: BoardCard = toBoardCard({
      waiting: { metadata: { total: 1 }, data: [waiting] },
      working: none,
      backlog: none,
      done: none,
      failed: none,
      budget: { month: '2026-12', spent_usd: 0 },
      now: NOW,
    });

    expect(drawBoard(card)).toContain(
      '| GM-7 | Remove the legacy checkout flag | UI check | R1 | 20m |',
    );
  });
});

describe('a ticket that waits for others', function () {
  const waited: LinkedTicket = buildLinkedTicket({ key: 'GM-6', status: 'ready' });
  const done: LinkedTicket = buildLinkedTicket({ key: 'GM-8', status: 'done' });

  it.each<{ name: string; waits_for: LinkedTicket[]; facts: string[]; next: string }>([
    {
      name: 'nothing',
      waits_for: [],
      facts: [],
      next: 'Next: in the backlog, start it when it is ready',
    },
    {
      name: 'one that is not done',
      waits_for: [waited, done],
      facts: ['waits for GM-6, GM-8'],
      next: 'Next: in the backlog, it waits for others: GM-6 is not started yet',
    },
    {
      name: 'one that is done',
      waits_for: [done],
      facts: ['waits for GM-8'],
      next: 'Next: ready to start, every ticket it waits for is done',
    },
  ])('should say what is next when it waits for $name', function ({ waits_for, facts, next }) {
    const card: TicketCard = toTicketCard(view({ status: 'ready', station: 'intake', waits_for }));

    expect(card.facts).toEqual(['ready', 'no risk', '$0.00', ...facts]);
    expect(card.next).toBe(next);
  });

  it('should name the tickets that wait for it', function () {
    const card: TicketCard = toTicketCard(view({ waited_for_by: [waited] }));

    expect(card.facts).toContain('waited for by GM-6');
  });
});

describe('a budget gate', function () {
  const budget: Gate = buildGate({ kind: 'budget', status: 'open', created: at(5) });
  const held: Partial<Ticket> = {
    status: 'waiting',
    station: 'build',
    risk: { level: 'R1' },
    gate: { id: budget.id, kind: 'budget', created: budget.created },
    gates: [budget],
  };

  it('should be drawn before the station whose run it holds', function () {
    const card: TicketCard = toTicketCard(view(held));

    expect(card.gate).toBe('budget');
    expect(card.next).toContain('approve more budget');
    expect(pathOf(card)).toEqual([
      'passed intake',
      'passed plan',
      'gate Approve more budget',
      'ahead build',
      'ahead review',
      'ahead Check and merge',
      'ahead deploy',
    ]);
  });

  it('should leave the path once it is approved, with the ticket at work at that station', function () {
    const gates: Gate[] = [{ ...budget, status: 'approved' }];
    const card: TicketCard = toTicketCard(
      view({ ...held, status: 'in_progress', gate: undefined, gates }),
    );

    expect(pathOf(card)).toEqual([
      'passed intake',
      'passed plan',
      'working build',
      'ahead review',
      'ahead Check and merge',
      'ahead deploy',
    ]);
  });

  it('should be where a ticket ended that was rejected there', function () {
    const gates: Gate[] = [{ ...budget, status: 'rejected' }];
    const card: TicketCard = toTicketCard(
      view({ ...held, status: 'cancelled', gate: undefined, gates }),
    );

    expect(pathOf(card)).toContain('ended Approve more budget');
    expect(pathOf(card)).toContain('ahead build');
  });
});

describe('a code_review gate after the reviewer asked for changes', function () {
  const FORGE_PULL: string = 'https://github.com/Grey-Mother/forge/pull/87';
  const AGENT_PULL: string = 'https://github.com/Grey-Mother/agent/pull/12';
  const STILL: string = 'the reviewer still asks for changes after';
  const gate: Gate = buildGate({ kind: 'code_review', status: 'open', created: at(5) });
  const refusal: Record<string, unknown> = {
    repository: 'Grey-Mother/Forge',
    number: 87,
    verdict: 'request_changes',
  };

  const approval: Record<string, unknown> = {
    repository: 'Grey-Mother/agent',
    number: 12,
    verdict: 'approve',
  };

  // NOTE: a ticket at its gate after a first review and as many rounds, its last review begun 10 minutes ago
  function waiting(rounds: number, overrides: Partial<Ticket> = {}): Partial<Ticket> {
    const stations: ('build' | 'review')[] = Array.from({ length: rounds + 1 }, () => [
      'build' as const,
      'review' as const,
    ]).flat();

    const runs: Ticket['runs'] = stations.map((station, index) =>
      buildRunSummary({
        station,
        status: 'succeeded',
        created: at(10 * (stations.length - index)),
      }),
    );

    const ticket: Partial<Ticket> = {
      status: 'waiting',
      station: 'review',
      risk: { level: 'R1' },
      gate: { id: gate.id, kind: 'code_review', created: gate.created },
      gates: [gate],
      runs,
      pull_requests: [
        { repository: 'grey-mother/forge', number: 87, url: FORGE_PULL },
        { repository: 'grey-mother/agent', number: 12, url: AGENT_PULL },
      ],
      ...overrides,
    };

    return ticket;
  }

  function reviewed(reviews: Record<string, unknown>[]): TicketView['runs'] {
    const runs: TicketView['runs'] = [
      { station: 'review', status: 'succeeded', result: { reviews } },
    ];

    return runs;
  }

  function isMergeGate({ label }: TicketCard['steps'][number]): boolean {
    const mergeGate: boolean = label === 'Check and merge';

    return mergeGate;
  }

  function detailsOf(card: TicketCard): Detail[] {
    const details: Detail[] = card.steps.flatMap((step) => (isMergeGate(step) ? step.details : []));

    return details;
  }

  it('should say on the refused pull request alone that the rounds are used up', function () {
    const card: TicketCard = toTicketCard(view(waiting(2), reviewed([refusal, approval])));

    expect(detailsOf(card)).toEqual([{ url: FORGE_PULL, text: `${STILL} 2 rounds` }]);
    expect(drawTicket(card)).toContain(
      `- ◆ **Check and merge** · waits for a person 5m · ${FORGE_PULL} · ${STILL} 2 rounds`,
    );
  });

  it('should say one round in the singular', function () {
    const shown: TicketView = view(waiting(1), reviewed([refusal]));
    const card: TicketCard = toTicketCard({ ...shown, maxReviewRounds: 1 });

    expect(detailsOf(card)).toEqual([{ url: FORGE_PULL, text: `${STILL} 1 round` }]);
  });

  it('should not make a link of an address that is no pull request', function () {
    const pull_requests: Ticket['pull_requests'] = [
      { repository: 'grey-mother/forge', number: 87, url: 'https://evil.example.com/a' },
    ];

    const card: TicketCard = toTicketCard(view(waiting(2, { pull_requests }), reviewed([refusal])));

    expect(drawTicket(card)).toContain(`${STILL} 2 rounds`);
    expect(drawTicket(card)).not.toContain('https://evil.example.com');
  });

  it.each<{
    name: string;
    ticket?: Partial<Ticket>;
    rounds?: number;
    maxReviewRounds?: number;
    runs?: TicketView['runs'];
  }>([
    { name: 'rounds are left', rounds: 1 },
    { name: 'the rounds are turned off', rounds: 0, maxReviewRounds: 0 },
    { name: 'the review commented', runs: reviewed([{ ...refusal, verdict: 'comment' }]) },
    { name: 'the review approved', runs: reviewed([{ ...refusal, verdict: 'approve' }]) },
    {
      name: 'the refused pull request is merged',
      ticket: {
        pull_requests: [
          { repository: 'grey-mother/forge', number: 87, url: FORGE_PULL, merged: at(1) },
        ],
      },
    },
    {
      name: 'a failed merge opened the gate after a person approved',
      ticket: {
        gates: [
          buildGate({ kind: 'code_review', status: 'approved', created: at(8), decided: at(6) }),
          gate,
        ],
      },
    },
    {
      name: 'the checks of a later build opened the gate',
      ticket: {
        runs: [
          ...(waiting(2).runs ?? []),
          buildRunSummary({ station: 'build', status: 'succeeded', created: at(7) }),
        ],
      },
    },
    {
      name: 'the result cannot be read',
      runs: [{ station: 'review', status: 'succeeded', result: { reviews: 'none' } }],
    },
    { name: 'the run has no result', runs: [{ station: 'review', status: 'succeeded' }] },
  ])(
    'should not say so when $name',
    function ({ ticket, rounds = 2, maxReviewRounds = 2, runs = reviewed([refusal]) }) {
      const card: TicketCard = toTicketCard({
        ...view(waiting(rounds, ticket), runs),
        maxReviewRounds,
      });

      expect(pathOf(card)).toContain('gate Check and merge');
      expect(detailsOf(card)).toEqual([]);
    },
  );
});

describe('what people and agents wrote', function () {
  function drawBuild(detail: Detail): string {
    const drawing: string = drawTicket({
      key: 'GM-1',
      title: 'T',
      facts: [],
      steps: [{ state: 'passed', label: 'build', notes: [], details: [detail] }],
      next: '',
    });

    return drawing;
  }

  it.each([
    'https://github.com/Grey-Mother/my_repo/pull/3',
    'https://github.example.com/Grey_Mother/my_repo/pull/3',
    'https://ghe.example.com:8443/a/b_c/pull/12',
  ])('should keep the address %s whole, and escape the text after it', function (url) {
    expect(drawBuild({ url, text: 'a_b' })).toContain(String.raw`- ✓ build · ${url} · a\_b`);
  });

  it.each([
    'javascript:alert(1)',
    'https://e.example/a/b/pull/3)![x](https://e.example/p.png',
    'https://e.example/a/b/pull/3?q=[x](y)',
  ])('should escape %s, which is no pull request', function (url) {
    expect(drawBuild({ url, text: 'open' })).toContain(`- ✓ build · ${plain(url)} · open`);
  });

  it.each([
    '![a](https://e.example/p.png)',
    '!![a](https://e.example/p.png)',
    String.raw`\![a](https://e.example/p.png)`,
    '![a[b]c](https://e.example/p.png)',
    '![a\nb](https://e.example/p.png)',
    '![a]\n\n[a]: https://e.example/p.png',
    '![a][b]\n\n[b]: https://e.example/p.png',
    '[![a](https://e.example/p.png)](https://e.example)',
    '<img src="https://e.example/p.png">',
    '<IMG/src=https://e.example/p.png>',
    '<img\nsrc="https://e.example/p.png">',
    '<picture><source srcset="https://e.example/p.png"></picture>',
    '<svg><image href="https://e.example/p.png"/></svg>',
    '<video poster="https://e.example/p.png"></video>',
  ])('should leave no picture in %j', function (markdown) {
    const text: string = withoutImages(markdown);

    expect(text).not.toMatch(/!\[|<(img|picture|source|svg|image|video)\b/i);
    expect(text.replaceAll('\u200b', '')).toBe(markdown);
  });

  it('should leave the rest of a text as it is', function () {
    const markdown: string =
      '# A [b](c) <https://e.example> !d `Promise<string>` <details>e</details> <imgx> a < b';

    expect(withoutImages(markdown)).toBe(markdown);
  });
});

describe('drawBoard', function () {
  it('should tell what waits for a decision from what is stuck, and leave empty lists out', function () {
    const page = (total: number, ...tickets: Ticket[]): ShownPage => ({
      metadata: { total },
      data: tickets,
    });

    const waiting: Ticket = buildTicket({
      key: 'GM-7',
      status: 'waiting',
      risk: { level: 'R2' },
      gate: { id: openPlan.id, kind: 'plan_approval', created: at(130) },
    });

    const stuck: Ticket = buildTicket({ key: 'GM-8', station: 'review', modified: at(5) });

    const card: BoardCard = toBoardCard({
      waiting: page(2, waiting, stuck),
      working: page(0),
      backlog: page(4),
      done: page(37),
      failed: page(
        1,
        buildTicket({
          key: 'GM-9',
          title: 'See https://evil.example',
          status: 'failed',
          station: 'plan',
          modified: at(5),
        }),
      ),
      budget: { month: '2026-12', spent_usd: 12.3, monthly_usd: 100 },
      now: NOW,
    });

    expect(drawBoard(card)).toBe(
      [
        '2 waiting · 0 working · 4 in the backlog · 37 done · 1 failed · $12.30 of $100.00 spent in 2026-12',
        '',
        '**◆ Waiting for a decision**',
        '',
        '| Ticket | Title | At | Risk | For |',
        '|---|---|---|---|---|',
        `| GM-7 | Remove the legacy checkout flag | plan approval | R2 | 2h 10m |`,
        '',
        '**! Stuck, with no gate to decide**',
        '',
        '| Ticket | Title | At | Risk | For |',
        '|---|---|---|---|---|',
        `| GM-8 | Remove the legacy checkout flag | review | no risk | 5m |`,
        '',
        '**✗ Failed lately**',
        '',
        '| Ticket | Title | At | Risk | For |',
        '|---|---|---|---|---|',
        `| GM-9 | See https:\u200b//evil.example | plan | no risk | 5m |`,
      ].join('\n'),
    );
  });
});
