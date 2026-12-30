import { SlackPermalink, SlackMessage, SlackAnswer, SlackPosted } from './slack.types';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { Headers, Slack } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import { SlackBlock } from './slack.types';
import { env } from '../../helpers/env';

// NOTE: posts to the one channel of SLACK_CHANNEL, as the Slack app of SLACK_BOT_TOKEN
export class SlackClient {
  private readonly http: AxiosInstance;
  private readonly channel: string;

  constructor(token: string, channel: string) {
    this.channel = channel;
    this.http = axios.create({
      baseURL: env.SLACK_API_URL,
      timeout: Slack.TIMEOUT_MS,
      headers: { [Headers.AUTHORIZATION]: `${Slack.AUTH_SCHEME} ${token}` },
    });
  }

  // NOTE: undefined while SLACK_CHANNEL is unset or empty; throws for a channel without a token
  static load(): SlackClient | undefined {
    const channel: string | undefined = env.SLACK_CHANNEL;
    const token: string | undefined = env.SLACK_BOT_TOKEN;

    if (!channel) return undefined;

    if (!token) throw new Error('SLACK_CHANNEL is set, so SLACK_BOT_TOKEN is required');

    const client: SlackClient = new SlackClient(token, channel);

    return client;
  }

  // NOTE: with blocks, Slack shows those and the text only in notifications
  async post(text: string, blocks?: SlackBlock[]): Promise<SlackMessage> {
    const isId: boolean = Slack.CHANNEL_ID.test(this.channel);
    const channel: string = isId ? this.channel : `${Slack.CHANNEL_PREFIX}${this.channel}`;

    const { data }: AxiosResponse<SlackPosted> = await this.http.post<SlackPosted>(
      Slack.POST_PATH,
      { channel, text, unfurl_links: false, ...(blocks && { blocks }) },
    );

    const { channel: channel_id, ts }: SlackPosted = checked(data);

    // NOTE: an ok is a posted message, so it never fails here: a failed post tells people it is not there
    if (!channel_id || !ts) return { channel: this.channel };

    const permalink: string | undefined = await this.findPermalink(channel_id, ts);
    const message: SlackMessage = {
      channel: this.channel,
      channel_id,
      ts,
      ...(permalink && { permalink }),
    };

    return message;
  }

  // NOTE: best effort: the message is posted, so failing here would post it twice
  private async findPermalink(channel: string, message_ts: string): Promise<string | undefined> {
    try {
      const { data }: AxiosResponse<SlackPermalink> = await this.http.get<SlackPermalink>(
        Slack.PERMALINK_PATH,
        { params: { channel, message_ts } },
      );

      const { permalink }: SlackPermalink = checked(data);

      return permalink;
    } catch (err) {
      const error: string = toSlackError(err);

      logger.warn({ error }, 'Failed to get the link of a Slack message');

      return undefined;
    }
  }
}

function checked<T extends SlackAnswer>(answer: T): T {
  if (!answer.ok) throw new Error(`Slack refused it: ${answer.error ?? 'no reason given'}`);

  return answer;
}

// NOTE: the message alone: an axios error also carries the token
export function toSlackError(err: unknown): string {
  if (hasCode(err, Slack.TIMEOUT_CODES)) return Slack.TIMEOUT_ERROR;

  const error: string = err instanceof Error ? err.message : String(err);

  return error;
}

// NOTE: only when nothing was posted for sure, so posting again later cannot post it twice
export function isSlackDown(err: unknown): boolean {
  const status: number | undefined = axios.isAxiosError(err) ? err.response?.status : undefined;
  const isTurnedAway: boolean = Slack.DOWN_STATUSES.some((down) => down === status);
  const isDown: boolean = isTurnedAway || hasCode(err, Slack.DOWN_CODES);

  return isDown;
}

function hasCode(err: unknown, codes: readonly string[]): boolean {
  const code: string | undefined = axios.isAxiosError(err) ? err.code : undefined;
  const has: boolean = code !== undefined && codes.includes(code);

  return has;
}
