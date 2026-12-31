import { isSlackDown, SlackClient, toSlackError } from '../../src/integrations/slack/slack.client';
import { toEpicDoneMessage, toMergedMessage } from '../../src/integrations/slack/slack.message';
import { IncomingMessage, ServerResponse, createServer, Server } from 'http';
import { SlackBlock, SlackMessage } from '../../src/integrations/slack/slack.types';
import { Ticket } from '../../src/servers/tickets/tickets.types';
import { logger } from '../../src/helpers/logger';
import { buildTicket } from '../utils/builders';
import { json } from 'stream/consumers';
import { AddressInfo } from 'net';
import { AxiosError } from 'axios';
import { vi } from 'vitest';

const env: Record<string, string | undefined> = vi.hoisted(() => ({}));

vi.mock('../../src/helpers/env', () => ({ env }));
vi.mock('../../src/helpers/logger', () => ({ logger: { warn: vi.fn() } }));

describe('SlackClient', function () {
  const token: string = 'xoxb-test';
  const posted = { ok: true, channel: 'C012345678', ts: '1700000000.000100' };
  const permalink: string = 'https://acme.slack.com/archives/C012345678/p1700000000000100';

  // NOTE: what the fake Slack answers by method, and what it was sent
  let answers: Record<string, object>;
  let status: number;
  let bodies: unknown[];
  let authorizations: (string | undefined)[];
  let server: Server;

  beforeAll(async function () {
    const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const method: string = (req.url ?? '').split('?')[0].slice(1);

      authorizations.push(req.headers.authorization);

      if (req.method === 'POST') bodies.push(await json(req));

      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answers[method]));
    };

    server = createServer((req, res) => void answer(req, res));

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const { port }: AddressInfo = server.address() as AddressInfo;

    env.SLACK_API_URL = `http://127.0.0.1:${port}`;
  });

  afterAll(function () {
    server.close();
  });

  beforeEach(function () {
    vi.clearAllMocks();

    bodies = [];
    status = 200;
    authorizations = [];
    answers = { 'chat.postMessage': posted, 'chat.getPermalink': { ok: true, permalink } };
  });

  it.each([
    { channel: 'deploys', sent: '#deploys' },
    { channel: 'C012345678', sent: 'C012345678' },
  ])('should post to $sent for the channel $channel', async function ({ channel, sent }) {
    const message: SlackMessage = await new SlackClient(token, channel).post('merged');

    expect(message).toEqual({ channel, channel_id: posted.channel, ts: posted.ts, permalink });
    expect(bodies).toEqual([{ channel: sent, text: 'merged', unfurl_links: false }]);
    expect(authorizations).toEqual([`Bearer ${token}`, `Bearer ${token}`]);
  });

  it('should post blocks beside the text', async function () {
    const blocks: SlackBlock[] = [
      { type: 'section', text: { type: 'mrkdwn', text: '*Forge*', verbatim: true } },
    ];

    await new SlackClient(token, 'deploys').post('Forge', blocks);

    expect(bodies).toEqual([{ channel: '#deploys', text: 'Forge', unfurl_links: false, blocks }]);
  });

  it('should throw with the reason when Slack refuses with a 200', async function () {
    answers['chat.postMessage'] = { ok: false, error: 'not_in_channel' };

    await expect(new SlackClient(token, 'deploys').post('merged')).rejects.toThrow(
      new Error('Slack refused it: not_in_channel'),
    );
  });

  it('should take an ok without a ts as posted', async function () {
    answers['chat.postMessage'] = { ok: true };

    const message: SlackMessage = await new SlackClient(token, 'deploys').post('merged');

    expect(message).toEqual({ channel: 'deploys' });
  });

  it.each([
    { answer: 429, down: true },
    { answer: 503, down: true },
    { answer: 500, down: false },
  ])('should say whether Slack was down for a $answer: $down', async function ({ answer, down }) {
    status = answer;

    const err: unknown = await new SlackClient(token, 'deploys').post('merged').catch((e) => e);

    expect(isSlackDown(err)).toBe(down);
  });

  it('should not take a timeout for Slack being down, as the message may be posted', function () {
    const err: AxiosError = new AxiosError('timeout of 10000ms exceeded', 'ECONNABORTED');

    expect(isSlackDown(err)).toBe(false);
    expect(toSlackError(err)).toBe('Slack did not answer in time, so the message may be posted');
  });

  it('should keep a posted message without its link, and never log the token', async function () {
    answers['chat.getPermalink'] = { ok: false, error: 'message_not_found' };

    const message: SlackMessage = await new SlackClient(token, 'deploys').post('merged');

    expect(message).toEqual({ channel: 'deploys', channel_id: posted.channel, ts: posted.ts });
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(token);
  });

  it('should have no client without a channel, and refuse one without a token', function () {
    env.SLACK_CHANNEL = '';

    expect(SlackClient.load()).toBeUndefined();

    env.SLACK_CHANNEL = 'deploys';

    expect(() => SlackClient.load()).toThrow(
      new Error('SLACK_CHANNEL is set, so SLACK_BOT_TOKEN is required'),
    );
  });
});

describe('When wording a merged ticket for Slack', function () {
  it('should link the ticket and its pull requests, and escape a title that pings a channel', function () {
    const text: string = toMergedMessage(
      buildTicket({
        id: 'an-id',
        key: 'GM-123',
        title: '<!channel> a\nRisk: R0 & b',
        risk: { level: 'R1' },
        pull_requests: [
          {
            repository: 'grey-mother/forge',
            number: 7,
            url: 'https://github.com/grey-mother/forge/pull/7',
          },
        ],
      }),
      'https://forge.example.com',
    );

    expect(text).toBe(
      [
        '*<https://forge.example.com/tickets/an-id|GM-123>* merged: &lt;!channel&gt; a Risk: R0 &amp; b',
        'Risk: R1',
        'Pull requests: <https://github.com/grey-mother/forge/pull/7|grey-mother/forge#7>',
      ].join('\n'),
    );
  });
});

describe('When wording a done epic for Slack', function () {
  const title: string = 'Epics & <!here>\ntasks';

  it.each<{ name: string; done: number; cancelled: number; publicUrl: string; expected: string }>([
    {
      name: 'every task merged',
      done: 4,
      cancelled: 0,
      publicUrl: 'https://forge.example.com',
      expected:
        '*<https://forge.example.com/tickets/an-id|GM-6>* is done, 4 of 4 tasks merged: Epics &amp; &lt;!here&gt; tasks',
    },
    {
      name: 'one task cancelled',
      done: 3,
      cancelled: 1,
      publicUrl: 'https://forge.example.com',
      expected:
        '*<https://forge.example.com/tickets/an-id|GM-6>* is done, 3 of 4 tasks merged, 1 cancelled: Epics &amp; &lt;!here&gt; tasks',
    },
    {
      name: 'no address of forge to link to',
      done: 4,
      cancelled: 0,
      publicUrl: '',
      expected: '*GM-6* is done, 4 of 4 tasks merged: Epics &amp; &lt;!here&gt; tasks',
    },
  ])('should count its tasks with $name', function ({ done, cancelled, publicUrl, expected }) {
    const ticket: Ticket = buildTicket({ id: 'an-id', key: 'GM-6', title });
    const text: string = toEpicDoneMessage(ticket, { total: 4, done, cancelled }, publicUrl);

    expect(text).toBe(expected);
  });
});
