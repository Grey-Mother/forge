import { SlackPermalink, SlackMessage, SlackAnswer, SlackPosted } from './slack.types';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { Headers, Slack } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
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

  async post(text: string): Promise<SlackMessage> {
    const isId: boolean = Slack.CHANNEL_ID.test(this.channel);
    const channel: string = isId ? this.channel : `${Slack.CHANNEL_PREFIX}${this.channel}`;

    const { data }: AxiosResponse<SlackPosted> = await this.http.post<SlackPosted>(
      Slack.POST_PATH,
      { channel, text, unfurl_links: false },
    );

    const { channel: channel_id, ts }: SlackPosted = checked(data);

    if (!channel_id || !ts) throw new Error('Slack did not say where it posted the message');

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
  const error: string = err instanceof Error ? err.message : String(err);

  return error;
}
